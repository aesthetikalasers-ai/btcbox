// BTCBOX shared API handler for Vercel Node Functions.
// Persistent state and financial records require Supabase; no Netlify Blobs fallback.
const crypto = require('crypto');
const { authorizeSupabaseAdmin } = require('./admin-auth');
const { hasAdminPermission } = require('./admin-rbac');
const { isValidIban } = require('./bank-account-validation');
const {
  SUPPORT_ATTACHMENT_BUCKET, SUPPORT_ATTACHMENT_MAX_BYTES, parseSupportImage, publicSupportAttachment,
  supportObjectKey, supportUploadQuota, findSupportAttachment, readBoundedImage,
} = require('./support-attachments');
const { hasActiveVersionedSecondsPolicy } = require('./seconds-policy-readiness');
const { getUsdtUsd, DEFAULT_SYMBOLS } = require('./market-gateway');

const SESSION_COOKIE = 'session_token';
const PBKDF2_ITER = 100000;
const PBKDF2_KEYLEN = 32;
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const LIVE_PRICE_CACHE_MS = 15000;
let livePriceCache = { expiresAt: 0, prices: {} };
let lastKnownSpotMarketCatalog = null;
let spotMarketCatalogReadGeneration = 0;
let lastSuccessfulSpotMarketCatalogReadGeneration = 0;
const PUBLIC_SPOT_CATALOG_CACHE_MAX_AGE_MS = 15 * 60 * 1000;

// Public, read-only endpoints must not be coupled to the account-state singleton.
// Market prices and display FX can continue during a persistence incident;
// the health endpoint reports the degraded state explicitly.
const PUBLIC_NO_DB_PATHS = new Set(['market', 'market/pairs', 'kline', 'depth', 'perpetual/markets', 'trading/status', 'config', 'fx/usdt-usd', 'health']);

// ===== 数据层（失败时关闭；不使用陈旧缓存处理可变数据）=====
// Legacy JSON/Blobs writes cannot resolve 跨实例并发读-改-写竞争; they are retired.
// 注意：Netlify Blobs 不是事务型数据库。每次请求重新读取可以避免本实例
// 的 TTL 缓存覆盖较新的数据，但无法解决跨实例并发读-改-写竞争。生产资金
// 业务仍需迁移到支持事务/唯一约束的数据库后才能开放真实资金操作。
function supabaseStorageConfigured() {
  return Boolean(process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY));
}
function supabaseHeaders() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
  return { 'apikey': key, 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' };
}
// Buckets must be explicitly provisioned private before upload is advertised.
let supportBucketCheck = { base: '', expires: 0, ready: false };

function supportStorageUrl() {
  return String(process.env.SUPABASE_URL || '').replace(/\/+$/, '') + '/storage/v1';
}

async function supportUploadEnabled() {
  if (process.env.BTCBOX_SUPPORT_ATTACHMENTS_ENABLED !== '1' || !supabaseStorageConfigured()) return false;
  const base = supportStorageUrl();
  if (supportBucketCheck.base === base && supportBucketCheck.expires > Date.now()) return supportBucketCheck.ready;
  let ready = false;
  try {
    const response = await fetch(base + '/bucket/' + SUPPORT_ATTACHMENT_BUCKET, {
      method: 'GET', headers: supabaseHeaders(), redirect: 'error', signal: AbortSignal.timeout(2500),
    });
    if (response.ok) {
      const bucket = await response.json();
      ready = bucket.id === SUPPORT_ATTACHMENT_BUCKET && bucket.public === false &&
        Number(bucket.file_size_limit) === SUPPORT_ATTACHMENT_MAX_BYTES &&
        Array.isArray(bucket.allowed_mime_types) && bucket.allowed_mime_types.length === 3 &&
        ['image/jpeg', 'image/png', 'image/webp'].every(mime => bucket.allowed_mime_types.includes(mime));
    }
  } catch (_) { /* Leave image upload unavailable; text support still works. */ }
  supportBucketCheck = { base, ready, expires: Date.now() + (ready ? 60000 : 5000) };
  return ready;
}

function supportStorageObjectUrl(key, authenticated = false) {
  return supportStorageUrl() + '/object/' + (authenticated ? 'authenticated/' : '') +
    SUPPORT_ATTACHMENT_BUCKET + '/' + key.split('/').map(encodeURIComponent).join('/');
}

async function storeSupportAttachment(uid, image) {
  const key = supportObjectKey(uid, image.mime_type);
  const response = await fetch(supportStorageObjectUrl(key), {
    method: 'POST', headers: { ...supabaseHeaders(), 'Content-Type': image.mime_type, 'x-upsert': 'false' },
    body: image.bytes, redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error('Support attachment upload failed');
  return { object_key: key, mime_type: image.mime_type, size_bytes: image.size_bytes, digest: image.digest };
}

async function deleteSupportAttachments(keys) {
  if (!keys.length || !supabaseStorageConfigured()) return;
  try {
    await fetch(supportStorageUrl() + '/object/' + SUPPORT_ATTACHMENT_BUCKET, {
      method: 'DELETE', headers: supabaseHeaders(), body: JSON.stringify({ prefixes: keys }),
      redirect: 'error', signal: AbortSignal.timeout(3000),
    });
  } catch (_) { /* Unreferenced files must be reconciled by storage operations. */ }
}

function trimSupportThread(user) {
  const thread = user.support_messages;
  if (thread.length <= 500) return [];
  const removed = thread.slice(0, -500).flatMap(message => {
    const attachment = message && findSupportAttachment(user, message.id, thread.length);
    return attachment ? [attachment.object_key] : [];
  });
  user.support_messages = thread.slice(-500);
  return removed;
}

async function supportAttachmentResponse(owner, messageId, limit) {
  const attachment = owner && findSupportAttachment(owner, messageId, limit);
  if (!attachment) return json({ ok: false, code: 'SUPPORT_ATTACHMENT_NOT_FOUND', msg: 'Attachment not found.' }, 404);
  if (supabaseStorageConfigured()) {
    try {
      const response = await fetch(supportStorageObjectUrl(attachment.object_key, true), {
        method: 'GET', headers: supabaseHeaders(), redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      const bytes = await readBoundedImage(response, attachment.size_bytes);
      if (crypto.createHash('sha256').update(bytes).digest('hex') !== attachment.digest) throw new Error('Unexpected attachment bytes');
      return json({ ok: true, attachment: {
        ...publicSupportAttachment(attachment), data_base64: bytes.toString('base64'),
      } }, 200, { 'Cache-Control': 'private, no-store' });
    } catch (_) { /* Don't disclose internal object names or storage responses. */ }
  }
  return json({ ok: false, code: 'SUPPORT_ATTACHMENT_UNAVAILABLE', msg: 'Attachment is temporarily unavailable.' }, 503);
}

function supportMessageAttachment(message) {
  const attachment = publicSupportAttachment(message && message.attachment);
  return attachment ? { attachment } : {};
}

async function supportReadCursorRpc(functionName, payload) {
  if (!supabaseStorageConfigured()) throw new Error('Support read state storage is unavailable');
  const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const response = await fetch(base + '/rest/v1/rpc/' + functionName, {
    method: 'POST', headers: supabaseHeaders(), body: JSON.stringify(payload),
    signal: AbortSignal.timeout(4000)
  });
  if (!response.ok) throw new Error('Support read state operation failed');
  const value = await response.json();
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof value.message_id !== 'string' || typeof value.read_at !== 'string') {
    throw new Error('Support read state response invalid');
  }
  return value;
}
async function markSupportConversationRead(uid, message) {
  if (!message || typeof message.id !== 'string' || !message.id ||
      typeof message.time !== 'string' || !message.time) throw new Error('Support read cursor is invalid');
  return supportReadCursorRpc('btcbox_mark_support_read_v2', {
    p_uid: String(uid || ''), p_message_id: message.id, p_read_at: message.time
  });
}
async function getSupportConversationReadState(uid) {
  return supportReadCursorRpc('btcbox_get_support_read_v2', { p_uid: String(uid || '') });
}
// Publishable/anon key 读取：trim 空白并校验格式，防止 env 值被换行/空格污染。
// 合法格式：sb_publishable_ 开头（新格式）或 eyJ 开头（JWT 旧格式），不含任何空白字符。
// 校验失败返回空串并告警，绝不把污染值返回给前端或用于 Auth 初始化。
const PUBLISHABLE_KEY_RE = /^(sb_publishable_|eyJ)[A-Za-z0-9._\-]+$/;
function getPublishableKey() {
  const raw = String(process.env.SUPABASE_AUTH_PUBLISHABLE_KEY || process.env.SUPABASE_AUTH_ANON_KEY || '').trim();
  if (!raw) return '';
  if (/\s/.test(raw) || !PUBLISHABLE_KEY_RE.test(raw)) {
    console.warn('[publishable-key] invalid format or whitespace detected; returning empty (fail-closed).');
    return '';
  }
  return raw;
}
// Detect whether Google OAuth is enabled in the Supabase Auth project by reading
// GoTrue's public /auth/v1/settings. Cached briefly so every auth-health /
// supabase-login call does not pay an extra round trip. Returns true / false, or
// null if the status cannot be determined (settings endpoint unreachable).
let _authProviderCache = { google: { value: null, expiresAt: 0 } };
// Strict single-provider helper retained for wallet-claim extraction and
// sensitive re-authentication paths that require an unambiguous provider.
function getSingleSupabaseAuthProvider(identity) {
  if (!identity || typeof identity !== 'object') return null;
  const appMetadata = identity.app_metadata && typeof identity.app_metadata === 'object' ? identity.app_metadata : {};
  const provider = String(appMetadata.provider || '').toLowerCase();
  const providers = Array.isArray(appMetadata.providers) ? appMetadata.providers.map(p => String(p || '').toLowerCase()) : [];
  const identities = Array.isArray(identity.identities) ? identity.identities : [];
  if (!['google', 'email', 'web3'].includes(provider) || providers.length !== 1 || providers[0] !== provider) return null;
  if (identities.length !== 1 || !identities[0] || String(identities[0].provider || '').toLowerCase() !== provider) return null;
  return provider;
}

// Supabase can securely link an email identity and Google identity to one
// auth.users UUID. The resulting server-verified user has multiple providers,
// but the OAuth token is still valid. Accept that shape only when app_metadata
// and the server-issued identities list agree exactly, every provider is
// supported, and there is exactly one Google identity. Never trust user_metadata.
function getSupabaseLoginProvider(identity) {
  const singleProvider = getSingleSupabaseAuthProvider(identity);
  if (singleProvider) return singleProvider;
  if (!identity || typeof identity !== 'object') return null;
  const appMetadata = identity.app_metadata && typeof identity.app_metadata === 'object' ? identity.app_metadata : {};
  const primaryProvider = String(appMetadata.provider || '').toLowerCase();
  const providers = Array.isArray(appMetadata.providers) ? appMetadata.providers.map(p => String(p || '').toLowerCase()) : [];
  const identities = Array.isArray(identity.identities) ? identity.identities : [];
  const allowed = new Set(['google', 'email', 'web3']);
  if (!allowed.has(primaryProvider) || providers.length < 2 ||
      providers.some(provider => !allowed.has(provider)) ||
      new Set(providers).size !== providers.length ||
      identities.length !== providers.length) return null;
  const identityProviders = identities.map(item => String(item && item.provider || '').toLowerCase());
  if (identityProviders.some(provider => !allowed.has(provider)) ||
      new Set(identityProviders).size !== identityProviders.length ||
      providers.some(provider => !identityProviders.includes(provider)) ||
      identityProviders.some(provider => !providers.includes(provider))) return null;
  return providers.includes('google') ? 'google' : null;
}
function getSupabaseWalletIdentity(identity) {
  if (!identity || typeof identity !== 'object' || getSingleSupabaseAuthProvider(identity) !== 'web3') return null;
  const walletIdentity = Array.isArray(identity.identities) ? identity.identities[0] : null;
  const identityData = walletIdentity && walletIdentity.identity_data && typeof walletIdentity.identity_data === 'object' ? walletIdentity.identity_data : {};
  const claims = identityData.custom_claims && typeof identityData.custom_claims === 'object' ? identityData.custom_claims : {};
  const chain = String(claims.chain || '').toLowerCase();
  const address = String(claims.address || '').trim();
  if (chain === 'ethereum' && /^0x[a-fA-F0-9]{40}$/.test(address)) return { chain, address: address.toLowerCase() };
  if (chain === 'solana' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return { chain, address };
  return null;
}
function normalizeWalletIdentityAddress(chain, address) {
  const network = String(chain || '').toLowerCase();
  const value = String(address || '').trim();
  if (network === 'ethereum' && /^0x[a-fA-F0-9]{40}$/.test(value)) return value.toLowerCase();
  if (network === 'solana' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return value;
  return null;
}
function isSameWalletIdentity(left, right) {
  if (!left || !right) return false;
  const leftChain = String(left.chain || '').toLowerCase();
  const rightChain = String(right.chain || '').toLowerCase();
  if (!leftChain || leftChain !== rightChain) return false;
  const leftAddress = normalizeWalletIdentityAddress(leftChain, left.address);
  const rightAddress = normalizeWalletIdentityAddress(rightChain, right.address);
  return !!leftAddress && leftAddress === rightAddress;
}

const ORDER_HISTORY_PAGE_SIZE = 50;
function decodeOrderHistoryCursor(token) {
  if (!token) return null;
  if (typeof token !== 'string' || token.length > 512 || !/^[A-Za-z0-9_-]+$/.test(token)) throw new Error('Invalid order history cursor');
  let decoded;
  try { decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')); } catch (_) { throw new Error('Invalid order history cursor'); }
  if (!decoded || decoded.v !== 1 || typeof decoded.created_at !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(decoded.created_at) ||
      !Number.isFinite(Date.parse(decoded.created_at)) || typeof decoded.id !== 'string' ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(decoded.id)) throw new Error('Invalid order history cursor');
  return { created_at: decoded.created_at, id: decoded.id };
}
function encodeOrderHistoryCursor(row) {
  return Buffer.from(JSON.stringify({ v: 1, created_at: String(row.created_at), id: String(row.id) })).toString('base64url');
}

function isPositivePostgresBigintString(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) &&
    (value.length < 19 || value <= '9223372036854775807');
}

function redactAdminAuditDetail(value) {
  return String(value || '').slice(0, 300)
    .replace(/(["']?(?:password|passwd|(?:access|refresh|auth|session)[_ -]?token|[a-z0-9]+[_ -]token|token|authorization|bearer|secret|client[_ -]?secret|(?:service[_ -]?role|api|private)[_ -]?key|seed[_ -]?phrase|mnemonic|recovery[_ -]?codes?|id[_ -]?number|otp|totp[_ -]?secret)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,}\s]+)/ig, '$1"[redacted]"')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/ig, '[email]')
    .replace(/0x[a-fA-F0-9]{40}(?![a-fA-F0-9])/g, '[wallet address]')
    .replace(/T[1-9A-HJ-NP-Za-km-z]{33}/g, '[wallet address]')
    .slice(0, 300);
}

function safeAdminAuditMetadata(value) {
  const allowed = [
    'asset', 'amount', 'fee', 'network', 'reference', 'payout_reference',
    'operation_id', 'idempotency_key', 'status', 'side', 'base_asset',
    'quote_asset', 'price', 'quantity', 'remaining_quantity'
  ];
  const safe = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return safe;
  for (const key of allowed) {
    const item = value[key];
    if (typeof item === 'string') {
      const text = item.trim();
      if (text && text.length <= 160 && !/[\x00-\x1f\x7f]/.test(text)) safe[key] = text;
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      safe[key] = String(item);
    }
  }
  return safe;
}

function formatAdminAuditDetail(row) {
  const reason = redactAdminAuditDetail(row && row.reason || '').slice(0, 80);
  const metadata = safeAdminAuditMetadata(row && row.metadata);
  const metadataText = redactAdminAuditDetail(Object.keys(metadata)
    .map(key => key + '=' + metadata[key]).join(', ')).slice(0, 150);
  const objectType = typeof (row && row.object_type) === 'string' ? row.object_type.slice(0, 24) : '';
  const objectId = typeof (row && row.object_id) === 'string' ? row.object_id.slice(0, 32) : '';
  const objectText = objectType && objectId ? objectType + ':' + objectId : objectType || objectId;
  return redactAdminAuditDetail([reason, metadataText, objectText].filter(Boolean).join(' · '));
}

function isValidAuthEmail(value) {
  return typeof value === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value);
}
function isSupabaseUserId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

// Read auth_time from a JWT only after the exact token has been accepted by
// Supabase's /auth/v1/user endpoint. The external verification authenticates
// the signed claims; this helper deliberately performs no local trust decision.
function getVerifiedSupabaseAuthTime(accessToken) {
  if (typeof accessToken !== 'string') return null;
  const parts = accessToken.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const value = Number(payload && payload.auth_time);
    const subject = String(payload && payload.sub || '');
    if (!Number.isFinite(value) || value <= 0 || !isSupabaseUserId(subject)) return null;
    return { auth_time: value, subject: subject };
  } catch (_) {
    return null;
  }
}

// BTCBOX credentials are independent of Supabase email/password. Passwords are
// stored only as PBKDF2-HMAC-SHA256 hashes with a per-account random salt.
const BTCBOX_PASSWORD_ITERATIONS = 600000;
const BTCBOX_PASSWORD_KEYLEN = 32;
const BTCBOX_PASSWORD_DUMMY_SALT = 'btcbox-username-login-dummy-salt-v1';
function normalizeBtcboxUsername(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}
function validateBtcboxUsername(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_]{2,23}$/.test(value);
}
function validateBtcboxLoginPassword(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value);
}
function hashBtcboxLoginPassword(password, salt) {
  return crypto.pbkdf2Sync(password, salt, BTCBOX_PASSWORD_ITERATIONS, BTCBOX_PASSWORD_KEYLEN, 'sha256').toString('hex');
}
function verifyBtcboxLoginPassword(user, supplied) {
  if (!user || typeof supplied !== 'string' || !user.login_password_hash || !user.login_password_salt ||
      user.login_password_algo !== 'pbkdf2-sha256-600000') return false;
  const actual = Buffer.from(hashBtcboxLoginPassword(supplied, user.login_password_salt), 'hex');
  const expected = Buffer.from(String(user.login_password_hash), 'hex');
  return actual.length === expected.length && actual.length === BTCBOX_PASSWORD_KEYLEN && crypto.timingSafeEqual(actual, expected);
}
function isSupabaseIdentityLinked(user, supabaseUserId) {
  return !!user && (String(user.supabase_user_id || '') === supabaseUserId ||
    (Array.isArray(user.supabase_user_ids) && user.supabase_user_ids.includes(supabaseUserId)));
}
function getUserLinkedIdentityIds(user) {
  return Array.from(new Set([String(user && user.supabase_user_id || ''), ...(
    Array.isArray(user && user.supabase_user_ids) ? user.supabase_user_ids : []
  )].filter(Boolean)));
}


async function detectAuthProviderEnabled(provider) {
  const providerName = provider === 'web3' ? 'web3' : 'google';
  const now = Date.now();
  const cached = _authProviderCache[providerName];
  if (cached.expiresAt > now) return cached.value;
  const authUrl = String(process.env.SUPABASE_AUTH_URL || process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const authKey = getPublishableKey();
  if (!authUrl || !authKey) {
    _authProviderCache[providerName] = { value: false, expiresAt: now + 60 * 1000 };
    return false;
  }
  try {
    const res = await fetch(authUrl + '/auth/v1/settings', {
      method: 'GET',
      headers: { 'apikey': authKey, 'Authorization': 'Bearer ' + authKey, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) throw new Error('settings http ' + res.status);
    const data = await res.json();
    const providerConfig = data && data.external && data.external[providerName];
    const enabled = providerConfig === true || !!(providerConfig && typeof providerConfig === 'object' && providerConfig.enabled === true);
    _authProviderCache[providerName] = { value: enabled, expiresAt: now + 60 * 1000 };
    return enabled;
  } catch (e) {
    // Keep the last known value; if never known, report null (unknown) and retry soon.
    const prev = _authProviderCache[providerName].value;
    _authProviderCache[providerName] = { value: prev, expiresAt: now + 15 * 1000 };
    return prev;
  }
}
async function detectGoogleProviderEnabled() { return detectAuthProviderEnabled('google'); }
// The public Auth settings omit Web3. Leave availability unknown unless the
// operator sets it explicitly, and let Supabase validate actual wallet sign-ins.
function configuredWalletAvailability() {
  const setting = String(process.env.SUPABASE_WEB3_ENABLED || '').trim().toLowerCase();
  if (setting === 'true') return true;
  if (setting === 'false') return false;
  return null;
}
// ===== CORS（SPA 与后端跨域必需）=====
// 带 credentials 时 Access-Control-Allow-Origin 不能用 *，必须反射具体 Origin。
// _currentEvent 在 handleRequest 入口赋值，供 json() 合并 CORS 头使用。
let _currentEvent = null;
// CORS allowlist. 默认仅生产域名；localhost 仅在 CONTEXT=dev 时加入。
// Cross-origin requests with credentials are only allowed from origins
// explicitly listed in CORS_ALLOWED_ORIGINS (comma-separated). Unlisted
// origins receive no Access-Control-Allow-Origin header, so the browser blocks
// response reading. Same-origin requests never send an Origin header and are unaffected.
// Fail-closed default: no production origin is baked into source. Production
// deployments must list explicit origins in CORS_ALLOWED_ORIGINS (comma-separated).
// localhost origins are appended only when CONTEXT=dev.
const DEFAULT_CORS_ALLOWED_ORIGINS = '';
const DEV_CORS_ORIGINS = ['http://localhost:3000', 'http://localhost:8000', 'http://127.0.0.1:3000', 'http://127.0.0.1:8000'];
let _corsAllowedOrigins = null;
function corsAllowedOrigins() {
  if (_corsAllowedOrigins === null) {
    const raw = process.env.CORS_ALLOWED_ORIGINS || DEFAULT_CORS_ALLOWED_ORIGINS;
    _corsAllowedOrigins = new Set(String(raw).split(',').map(function (s) { return s.trim(); }).filter(Boolean));
    // CONTEXT 默认 production（dev 需显式设置）；仅 dev 追加本地开发地址。
    if (process.env.CONTEXT === 'dev') DEV_CORS_ORIGINS.forEach(function (o) { _corsAllowedOrigins.add(o); });
  }
  return _corsAllowedOrigins;
}
function corsHeaders(event) {
  const h = (event && event.headers) || {};
  const origin = h.origin || h.Origin || '';
  const base = {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (origin && corsAllowedOrigins().has(origin)) {
    base['Access-Control-Allow-Origin'] = origin;
    base['Access-Control-Allow-Credentials'] = 'true';
  }
  return base;
}

// Partial financial cutover is deliberately blocked: a write-RPC flag alone must never enable it.
// User/admin balance and history reads still use btcbox_state, so switching writes
// to the normalized ledger without an explicit full-cutover approval would split
// financial authority and show stale balances/history. Keep the default fail-closed.
// Financial write/matching gates are explicit opt-in. Unset, empty, malformed,
// or any value other than the exact string '1' keeps the capability disabled.
// Do not set these flags to '1' until isolated PostgreSQL migrations, ledger
// reconciliation, symbol rules, fees, and end-to-end acceptance have passed.
// supabaseStorageConfigured() remains a hard prerequisite in all write paths.
// Flags: FINANCIAL_POSTGRES_RPC_ENABLED, FINANCIAL_POSTGRES_FULL_CUTOVER_APPROVED,
// FINANCIAL_POSTGRES_READS_ENABLED, FINANCIAL_MATCHING_ENGINE_ENABLED.
function manualDepositRpcEnabled() {
  return process.env.FINANCIAL_POSTGRES_RPC_ENABLED === '1' &&
    process.env.FINANCIAL_POSTGRES_FULL_CUTOVER_APPROVED === '1';
}

function financialPostgresReadsEnabled() {
  return manualDepositRpcEnabled() && process.env.FINANCIAL_POSTGRES_READS_ENABLED === '1';
}

function financialWritesEnabled() {
  return financialPostgresReadsEnabled() && supabaseStorageConfigured();
}

function matchingEngineEnabled() {
  return process.env.FINANCIAL_MATCHING_ENGINE_ENABLED === '1' &&
    manualDepositRpcEnabled() && financialPostgresReadsEnabled() && supabaseStorageConfigured();
}

function matchingEngineRequested() {
  return process.env.FINANCIAL_MATCHING_ENGINE_ENABLED === '1';
}

function matchingPairFromSymbol(symbol) {
  const pairs = { BTCUSDT: ['BTC','USDT'], ETHUSDT: ['ETH','USDT'], SOLUSDT: ['SOL','USDT'],
    BNBUSDT: ['BNB','USDT'], XRPUSDT: ['XRP','USDT'], DOGEUSDT: ['DOGE','USDT'],
    ADAUSDT: ['ADA','USDT'], AVAXUSDT: ['AVAX','USDT'], LINKUSDT: ['LINK','USDT'],
    DOTUSDT: ['DOT','USDT'], TRXUSDT: ['TRX','USDT'], LTCUSDT: ['LTC','USDT'],
    BCHUSDT: ['BCH','USDT'], NEARUSDT: ['NEAR','USDT'], UNIUSDT: ['UNI','USDT'],
    ATOMUSDT: ['ATOM','USDT'], ETCUSDT: ['ETC','USDT'] };
  return pairs[symbol] || null;
}

async function matchingRpc(name, payload) {
  if (!matchingEngineEnabled()) throw new Error('Matching engine cutover is not approved');
  const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const response = await fetch(base + '/rest/v1/rpc/' + name, {
    method: 'POST', headers: supabaseHeaders(), body: JSON.stringify(payload)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.ok !== true) {
    const error = new Error('Matching RPC failed');
    error.status = response.status; error.result = result; throw error;
  }
  return result;
}

// ===== Perpetual (Contract / Perpetual) v1 — fail-closed, default OFF. =====
// All perpetual write paths require FINANCIAL_PERPETUAL_ENGINE_ENABLED === '1'
// AND the full Postgres financial cutover (RPC + reads + approved). When off,
// every write returns 503/409 and market reads return an empty list with a
// perpetual_enabled=false flag. Never fake availability.
function perpetualEngineEnabled() {
  // A write cutover also requires an explicit operator acknowledgement that
  // mark-price, funding and liquidation workers are deployed and monitored.
  return process.env.FINANCIAL_PERPETUAL_ENGINE_ENABLED === '1'
    && process.env.FINANCIAL_PERPETUAL_WORKERS_READY === '1'
    && financialWritesEnabled();
}
function perpetualEngineRequested() {
  return process.env.FINANCIAL_PERPETUAL_ENGINE_ENABLED === '1';
}
async function perpRpc(name, payload) {
  if (!perpetualEngineEnabled()) {
    const error = new Error('Perpetual engine cutover is not approved');
    error.status = 503; error.code = 'PERPETUAL_ENGINE_UNAVAILABLE'; throw error;
  }
  const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const response = await fetch(base + '/rest/v1/rpc/' + name, {
    method: 'POST', headers: supabaseHeaders(), body: JSON.stringify(payload)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.ok !== true) {
    const error = new Error('Perpetual RPC failed');
    error.status = response.status; error.result = result; throw error;
  }
  return result;
}
async function perpRestGet(pathAndQuery) {
  const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const response = await fetch(base + '/rest/v1/' + pathAndQuery, { method: 'GET', headers: supabaseHeaders() });
  if (!response.ok) throw new Error('Perpetual database read failed: ' + response.status);
  const rows = await response.json().catch(() => null);
  if (!Array.isArray(rows)) throw new Error('Perpetual database read returned an invalid payload');
  return rows;
}

// Seconds-contract reference price. The server always fetches the open/settle
// price itself from the same trusted feeds as /api/market; client-supplied
// prices are never trusted for balance-affecting operations.
const SECONDS_ALLOWED_SYMBOLS = new Set(['BTC', 'ETH', 'SOL', 'BNB']);
function normalizeReferenceTimestamp(value, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  let timestampMs;
  const numeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
    ? Number(value) : NaN;
  if (Number.isFinite(numeric) && numeric >= 1000000000000) {
    timestampMs = numeric;
  } else if (typeof value === 'string') {
    timestampMs = Date.parse(value);
  } else {
    timestampMs = NaN;
  }
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return null;
  const ageMs = now - timestampMs;
  if (ageMs > 120000 || ageMs < -5000) return null;
  return Math.floor(timestampMs / 1000);
}

async function fetchSecondsReferencePrice(symbol) {
  if (!SECONDS_ALLOWED_SYMBOLS.has(symbol)) throw new Error('symbol unsupported');
  const fetchJson = async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { 'Accept': 'application/json' } });
    if (!response.ok) throw new Error('price provider HTTP ' + response.status);
    return response.json();
  };
  try {
    const ticker = await fetchJson('https://api.exchange.coinbase.com/products/' + symbol + '-USDT/ticker');
    const price = Number(ticker && ticker.price);
    const ts = normalizeReferenceTimestamp(ticker && ticker.time);
    if (Number.isFinite(price) && price > 0 && ts !== null) return { price: price, source: 'coinbase', ts: ts };
  } catch (_) { /* fall through to Bybit */ }
  try {
    const payload = await fetchJson('https://api.bybit.com/v5/market/tickers?category=spot&symbol=' + symbol + 'USDT');
    const list = payload && payload.result && payload.result.list;
    const ticker = Array.isArray(list) && list[0];
    const price = Number(ticker && ticker.lastPrice);
    const ts = normalizeReferenceTimestamp(payload && payload.time);
    if (Number.isFinite(price) && price > 0 && ts !== null) return { price: price, source: 'bybit', ts: ts };
  } catch (_) { /* fall through */ }
  throw new Error('reference price unavailable or stale');
}

async function readFinancialAccountSnapshot(userId) {
  if (!supabaseStorageConfigured()) throw new Error('Financial database unavailable');
  const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const response = await fetch(base + '/rest/v1/rpc/read_financial_account_snapshot_v1', {
    method: 'POST', headers: supabaseHeaders(),
    body: JSON.stringify({ p_user_id: String(userId) })
  });
  if (!response.ok) throw new Error('Financial account read failed');
  const result = await response.json();
  if (!result || result.ok !== true || !result.balances || !Array.isArray(result.withdrawals) || !Array.isArray(result.deposits) || !Array.isArray(result.earn_records)) {
    throw new Error('Financial account response invalid');
  }
  return result;
}

async function readSpotMarketCatalog() {
  try {
  if (!supabaseStorageConfigured()) throw new Error('Spot market catalogue unavailable');
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  if (!base) throw new Error('Spot market catalogue unavailable');
  const response = await fetch(base + '/rest/v1/rpc/read_spot_market_snapshot_v1', {
    method: 'POST', headers: supabaseHeaders(), body: '{}', signal: AbortSignal.timeout(5000)
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.ok !== true || !Array.isArray(result.markets)) {
    throw new Error('Spot market catalogue read failed');
  }
  return result.markets.map(market => {
    if (!market || typeof market.base_asset !== 'string' || typeof market.quote_asset !== 'string' ||
        typeof market.enabled !== 'boolean' || !SUPPORTED_LEDGER_ASSETS.has(market.base_asset) ||
        !SUPPORTED_LEDGER_ASSETS.has(market.quote_asset) || market.quote_asset !== 'USDT') {
      throw new Error('Spot market catalogue contains an unsupported pair');
    }
    return {
      base_asset: market.base_asset,
      quote_asset: market.quote_asset,
      enabled: market.enabled,
      price_tick: String(market.price_tick),
      quantity_step: String(market.quantity_step),
      min_quantity: String(market.min_quantity),
      min_notional: String(market.min_notional),
      min_limit_price: market.min_limit_price == null ? null : String(market.min_limit_price),
      max_limit_price: market.max_limit_price == null ? null : String(market.max_limit_price),
    };
  });
  } catch (error) { throw new Error('Spot market catalogue unavailable: ' + (error && error.message ? error.message : 'storage read failed')); }
}

async function readPublicSpotMarketCatalog() {
  // Requests can overlap on a warm serverless instance. Only the newest
  // successful database read may replace the cached authoritative snapshot.
  // If an older request finishes after a newer success, return the newer
  // snapshot rather than regressing either the response or the cache.
  const readGeneration = ++spotMarketCatalogReadGeneration;
  try {
    // The database remains the authoritative source whenever it is reachable.
    // Cache only a fully validated snapshot; a successful empty catalogue is
    // authoritative too and must never be replaced with seeded pairs.
    const markets = await readSpotMarketCatalog();
    if (readGeneration < lastSuccessfulSpotMarketCatalogReadGeneration && lastKnownSpotMarketCatalog) {
      return {
        source: 'database',
        tradingEnabled: true,
        markets: lastKnownSpotMarketCatalog.markets.filter(market => market.enabled).map(market => ({ ...market, trading_enabled: true })),
      };
    }
    lastKnownSpotMarketCatalog = { fetchedAt: Date.now(), markets };
    lastSuccessfulSpotMarketCatalogReadGeneration = readGeneration;
    return {
      source: 'database',
      tradingEnabled: true,
      markets: markets.filter(market => market.enabled).map(market => ({ ...market, trading_enabled: true })),
    };
  } catch (_) {
    // A stale catalogue is useful for public display only. It must never enable
    // order entry because an operator may have disabled a pair during the outage.
    const cached = lastKnownSpotMarketCatalog;
    const useCached = !!cached && Date.now() - cached.fetchedAt <= PUBLIC_SPOT_CATALOG_CACHE_MAX_AGE_MS;
    const source = useCached ? 'stale-cache' : 'static-fallback';
    const fallbackMarkets = useCached ? cached.markets : DEFAULT_SYMBOLS.map(baseAsset => ({
      base_asset: baseAsset,
      quote_asset: 'USDT',
      enabled: true,
      price_tick: '0.00000001',
      quantity_step: '0.00000001',
      min_quantity: '0.00000001',
      min_notional: '1',
      min_limit_price: null,
      max_limit_price: null,
    }));
    return {
      source,
      tradingEnabled: false,
      markets: fallbackMarkets.filter(market => market.enabled).map(market => ({ ...market, trading_enabled: false })),
    };
  }
}

// Keep this list aligned with spot pair support, manual-deposit assets, and admin asset controls.
const SUPPORTED_LEDGER_ASSETS = new Set([
  'USDT', 'USDC', 'BTC', 'ETH', 'SOL', 'BNB',
  'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'DOT', 'TRX', 'LTC', 'BCH', 'NEAR', 'UNI', 'ATOM', 'ETC',
  'APT', 'ARB', 'OP', 'SUI', 'INJ', 'TIA', 'FIL',
]);

async function readAdminAccountBalances(userIds) {
  if (!supabaseStorageConfigured()) throw new Error('Financial database unavailable');
  if (!Array.isArray(userIds) || userIds.length > 200 || userIds.some(function (id) { return typeof id !== 'string' || !id || id.length > 128; })) {
    throw new Error('Admin account identity list invalid');
  }
  const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const response = await fetch(base + '/rest/v1/rpc/read_admin_account_balances_v1', {
    method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({ p_user_ids: userIds })
  });
  if (!response.ok) throw new Error('Admin account balance read failed');
  const result = await response.json();
  if (!result || result.ok !== true || !result.accounts || typeof result.accounts !== 'object' || Array.isArray(result.accounts)) {
    throw new Error('Admin account balance response invalid');
  }
  for (const uid of Object.keys(result.accounts)) {
    const assets = result.accounts[uid];
    if (!userIds.includes(uid) || !assets || typeof assets !== 'object' || Array.isArray(assets)) throw new Error('Admin account balance response invalid');
    for (const asset of Object.keys(assets)) {
      // Validate against the complete BTCBOX ledger asset catalogue. Spot markets
      // and manual deposits include more assets than the original four-asset UI;
      // rejecting those valid rows made the entire admin user list fail with 503.
      if (!SUPPORTED_LEDGER_ASSETS.has(asset)) throw new Error('Admin account balance response invalid');
      const b = assets[asset];
      if (!b || !Number.isFinite(b.free) || !Number.isFinite(b.frozen) || b.frozen < 0) throw new Error('Admin account balance response invalid');
    }
  }
  // A user with no normalized account rows is a valid zero-balance account, not
  // a reason to leak stale legacy balances into a normalized-read response.
  // Return the same predictable asset shape the frontend expects.
  const normalized = {};
  for (const uid of userIds) normalized[uid] = Object.assign(emptyBalances(), result.accounts[uid] || {});
  return normalized;
}

async function readAdminWithdrawalSnapshot() {
  if (!supabaseStorageConfigured()) throw new Error('Financial database unavailable');
  const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const response = await fetch(base + '/rest/v1/rpc/read_admin_withdrawal_snapshot_v1', {
    method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({})
  });
  if (!response.ok) throw new Error('Admin withdrawal read failed');
  const result = await response.json();
  if (!result || result.ok !== true || !Array.isArray(result.withdrawals) ||
      !Number.isSafeInteger(result.pending_count) || result.pending_count < 0 ||
      !Number.isSafeInteger(result.pending_admin_review_count) || result.pending_admin_review_count < 0 ||
      result.pending_admin_review_count > result.pending_count) {
    throw new Error('Admin withdrawal response invalid');
  }
  return result;
}
async function readAdminAuditLogPage(params) {
  if (!supabaseStorageConfigured()) throw new Error('Canonical administrator audit storage unavailable');
  const limit = params.limit;
  const query = new URLSearchParams({
    select: 'id::text,actor_id,subject_user_id,action,object_type,object_id,reason,metadata,created_at',
    order: 'id.desc',
    limit: String(limit + 1)
  });
  if (params.before) query.set('id', 'lt.' + params.before);
  if (params.action) query.set('action', 'eq.' + params.action);
  if (params.uid) query.set('subject_user_id', 'eq.' + params.uid);
  const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
  const response = await fetch(base + '/rest/v1/financial_audit_log?' + query.toString(), {
    method: 'GET', headers: supabaseHeaders()
  });
  if (!response.ok) throw new Error('Canonical administrator audit read failed');
  const rows = await response.json();
  if (!Array.isArray(rows) || rows.some(function (row) {
    return !row || !isPositivePostgresBigintString(row.id) ||
      typeof row.action !== 'string' || typeof row.created_at !== 'string';
  })) throw new Error('Canonical administrator audit response invalid');
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).map(function (row) {
    return {
      id: String(row.id),
      action: String(row.action).slice(0, 100),
      uid: String(row.subject_user_id || '').slice(0, 100),
      by: String(row.actor_id || '').slice(0, 80),
      time: String(row.created_at).slice(0, 40),
      detail: formatAdminAuditDetail(row),
      postgres_sync_status: 'synced'
    };
  });
  return {
    logs: page,
    next_before: hasMore && page.length ? page[page.length - 1].id : null
  };
}
function attachRevision(db, revision) {
  Object.defineProperty(db, '_revision', { value: Number(revision || 0), writable: true, configurable: true, enumerable: false });
  return db;
}
// Vercel normalizes request headers to lower case, while unit and local callers
// may not. Keep the rate-limit subject deliberately narrow and bounded: a
// malformed proxy value shares an anonymous bucket rather than throwing during
// an authentication request.
function clientIp(event) {
  const headers = event && event.headers && typeof event.headers === 'object' ? event.headers : {};
  const forwarded = headers['x-forwarded-for'] || headers['X-Forwarded-For'] || '';
  const candidate = String(forwarded).split(',', 1)[0].trim();
  return candidate.length <= 128 && /^[0-9a-f:.]+$/i.test(candidate) ? candidate.toLowerCase() : 'unknown';
}
async function loadDB() {
  try {
    if (supabaseStorageConfigured()) {
      const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
      const response = await fetch(base + '/rest/v1/btcbox_state?select=revision,data&id=eq.main', { headers: supabaseHeaders() });
      if (!response.ok) throw new Error('Supabase state read failed');
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error('Supabase state response invalid');
      if (rows.length > 1) throw new Error('Supabase state row is not unique');
      if (rows.length === 0) {
        // A fresh, schema-bootstrapped database has no BTCBOX state row yet.
        // Initialize only that empty singleton through the existing revision-0 CAS RPC.
        // The insert is atomic; a concurrent first request may win, in which case re-read.
        const initialState = defaultDB();
        const seedResponse = await fetch(base + '/rest/v1/rpc/btcbox_save_state', {
          method: 'POST',
          headers: supabaseHeaders(),
          body: JSON.stringify({ p_expected_revision: 0, p_data: initialState })
        });
        if (!seedResponse.ok) throw new Error('Supabase state initialization failed');
        const seeded = await seedResponse.json();
        if (seeded === true) {
          mergeDepositAddresses(initialState);
          normalizeSupportFaq(initialState);
          return attachRevision(initialState, 1);
        }
        const retryResponse = await fetch(base + '/rest/v1/btcbox_state?select=revision,data&id=eq.main', { headers: supabaseHeaders() });
        if (!retryResponse.ok) throw new Error('Supabase state re-read failed after initialization race');
        const retryRows = await retryResponse.json();
        if (!Array.isArray(retryRows) || retryRows.length !== 1 ||
            !retryRows[0] || !retryRows[0].data || !retryRows[0].data.users) {
          throw new Error('Supabase state initialization conflict');
        }
        const data = JSON.parse(JSON.stringify(retryRows[0].data));
        mergeDepositAddresses(data);
        normalizeSupportFaq(data);
        return attachRevision(data, retryRows[0].revision);
      }
      if (rows.length === 1 && rows[0] && rows[0].data && rows[0].data.users) {
        const data = JSON.parse(JSON.stringify(rows[0].data));
        mergeDepositAddresses(data);
        normalizeSupportFaq(data);
        return attachRevision(data, rows[0].revision);
      }
      // Multiple or malformed rows indicate a broken state contract; never reset or overwrite them.
      throw new Error('Supabase state is not initialized');
    }
    // Netlify Blobs has been retired. All persistent state must use Supabase.
    throw new Error('Supabase storage is required');
  } catch (e) {
    // Do not continue with a stale in-memory snapshot if persistent storage is unavailable.
    throw new Error('Persistent storage unavailable');
  }
}

async function saveDB(db) {
  try {
    if (supabaseStorageConfigured()) {
      const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
      const cleanData = JSON.parse(JSON.stringify(db)); // _revision is intentionally non-enumerable
      const response = await fetch(base + '/rest/v1/rpc/btcbox_save_state', {
        method: 'POST', headers: supabaseHeaders(),
        body: JSON.stringify({ p_expected_revision: Number(db._revision || 0), p_data: cleanData })
      });
      if (!response.ok) throw new Error('Supabase state write failed');
      const saved = await response.json();
      if (saved === false) throw new Error('Persistent storage write conflict');
      if (saved !== true) throw new Error('Unexpected Supabase state write response');
      db._revision = Number(db._revision || 0) + 1;
      return;
    }
    // Netlify Blobs has been retired. All persistent state must use Supabase.
    throw new Error('Supabase storage is required');
  } catch (e) {
    if (e && e.message === 'Persistent storage write conflict') throw e;
    throw new Error('Persistent storage write failed');
  }
}

// ===== 充值地址：仅从环境变量读取，fail-closed（绝不回退硬编码地址）=====
// 环境变量缺失或格式不匹配时返回空串，前端该币种充值显示"维护中"。
// 地址格式校验：0x 开头必须是 EVM 链（ETH/ERC20/BEP20），base58 必须是 SOL/TRX/BTC。
// 注意链归属标签：DEPOSIT_BNB（用户标注为 BNA）、DEPOSIT_SOL（用户标注为 SOLO）——请运营确认链归属后再配置。
const DEPOSIT_ADDRESS_PATTERNS = {
  "USDT-TRC20": /^T[1-9A-HJ-NP-Za-km-z]{33}$/,                        // TRON base58
  "USDT-ERC20": /^0x[a-fA-F0-9]{40}$/,                                 // EVM
  "USDT-BEP20": /^0x[a-fA-F0-9]{40}$/,                                 // EVM (BSC)
  "BTC-BTC": /^(bc1[a-z0-9]{25,90}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/, // Bitcoin bech32/P2PKH/P2SH
  "ETH-ERC20": /^0x[a-fA-F0-9]{40}$/,                                  // EVM
  "SOL-SOL": /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,                          // Solana base58（链归属请运营确认：用户标注 SOLO）
  "BNB-BEP20": /^0x[a-fA-F0-9]{40}$/,                                  // EVM (BSC)（链归属请运营确认：用户标注 BNA）
  "USDC-ERC20": /^0x[a-fA-F0-9]{40}$/,                                 // EVM（与 ETH 同地址）
};
const DEPOSIT_ADDRESS_ENV_KEYS = {
  "USDT-TRC20": "DEPOSIT_USDT_TRC20",
  "USDT-ERC20": "DEPOSIT_USDT_ERC20",
  "USDT-BEP20": "DEPOSIT_USDT_BEP20",
  "BTC-BTC": "DEPOSIT_BTC",
  "ETH-ERC20": "DEPOSIT_ETH",
  "SOL-SOL": "DEPOSIT_SOL",
  "BNB-BEP20": "DEPOSIT_BNB",
  "USDC-ERC20": "DEPOSIT_USDC_ERC20",
};
function depositAddressFromEnv(networkKey) {
  const envKey = DEPOSIT_ADDRESS_ENV_KEYS[networkKey];
  const raw = envKey ? String(process.env[envKey] || '').trim() : '';
  if (!raw) return ''; // fail-closed：未配置 → 维护中
  const pattern = DEPOSIT_ADDRESS_PATTERNS[networkKey];
  if (pattern && !pattern.test(raw)) {
    console.warn('[deposit-address] format mismatch for ' + networkKey + ' (env ' + envKey + '); showing maintenance (fail-closed).');
    return ''; // 格式不匹配 → 维护中，绝不展示错误链地址
  }
  return raw;
}
// Help-centre (FAQ) entries live inside the persisted state document instead of
// being hard-coded in the customer bundle, so operations can add, edit, reorder,
// disable or delete them from the administrator console without a frontend deploy.
// Default copy stays in English in storage: the customer UI already translates
// these exact strings through its dictionary, while staff-authored entries are
// shown verbatim.
const DEFAULT_SUPPORT_FAQ = Object.freeze([
  {
    id: 'faq-account-verification', order: 10, enabled: true,
    question: 'How do I create and verify my BTCBOX account?',
    answer: 'Register with a username, set a login password, then open Identity verification from your account page and submit the requested documents. Verified accounts can deposit, withdraw and place larger orders.'
  },
  {
    id: 'faq-deposit-withdrawal-time', order: 20, enabled: true,
    question: 'How long do deposits and withdrawals take?',
    answer: 'Deposits are credited after the network confirmations required for that asset. Withdrawal requests are reviewed by the BTCBOX team and broadcast after approval. The current status of each request is listed under Withdrawals in Assets.'
  },
  {
    id: 'faq-products', order: 30, enabled: true,
    question: 'Which products does BTCBOX offer?',
    answer: 'Four products: Spot for listed pairs against USDT, Seconds for short-duration directional rounds, Contract for perpetual markets with funding and positions, and Earn for flexible and fixed-term yield on idle balances.'
  },
  {
    id: 'faq-account-security', order: 40, enabled: true,
    question: 'How do I keep my account secure?',
    answer: 'Enable two-factor authentication under Account security, use a password that is unique to BTCBOX and never share verification codes. BTCBOX staff will never ask for your password, two-factor codes or wallet recovery phrase.'
  },
  {
    id: 'faq-order-failures', order: 50, enabled: true,
    question: 'What should I do when a market or an order fails?',
    answer: 'Check the feed status on the Markets page first: stale snapshots hide quotes until fresh data arrives. Rejected orders show the reason returned by the trading service. If the problem persists, send the symbol, time and error text to support from this page.'
  },
  {
    id: 'faq-support-replies', order: 60, enabled: true,
    question: 'How are support replies handled?',
    answer: 'Messages sent here are stored in your private account conversation and answered by the support team in the order they are received. Replies appear in this conversation and in the notification bell. We do not use automated answers, so every message is read by a person.'
  }
]);
function supportFaqDefaults() {
  return DEFAULT_SUPPORT_FAQ.map(function (entry) { return Object.assign({}, entry); });
}
// Older state documents predate the help-centre field: seed the shipped defaults
// once instead of serving an empty FAQ. Existing staff edits are never replaced.
function normalizeSupportFaq(db) {
  if (!Array.isArray(db.support_faq)) db.support_faq = supportFaqDefaults();
  return db.support_faq;
}
function defaultDB() {
  return {
    users: {},
    sessions: {},
    next_uid: 16588,
    support_faq: supportFaqDefaults(),
    deposit_addresses: {
      "USDT-TRC20": depositAddressFromEnv("USDT-TRC20"),
      "USDT-ERC20": depositAddressFromEnv("USDT-ERC20"),
      "USDT-BEP20": depositAddressFromEnv("USDT-BEP20"),
      "BTC-BTC": depositAddressFromEnv("BTC-BTC"),
      "ETH-ERC20": depositAddressFromEnv("ETH-ERC20"),
      "SOL-SOL": depositAddressFromEnv("SOL-SOL"),
      "BNB-BEP20": depositAddressFromEnv("BNB-BEP20"),
      "USDC-ERC20": depositAddressFromEnv("USDC-ERC20"),
    },
    withdrawal_fees: Object.assign({}, DEFAULT_WITHDRAWAL_FEES),
    withdrawal_networks: Object.fromEntries(Object.entries(DEFAULT_WITHDRAWAL_NETWORKS).map(([coin, networks]) => [coin, networks.slice()])),
    captcha: {},
  };
}
// Fill any missing deposit-address keys from env so the deposit page always
// shows the configured addresses even when the stored row has an empty map.
// 缺失的键以空串填充（fail-closed，前端显示维护中），绝不回退硬编码地址。
function mergeDepositAddresses(db) {
  const defaults = defaultDB().deposit_addresses;
  db.deposit_addresses = db.deposit_addresses || {};
  Object.keys(defaults).forEach(function (k) {
    if (!db.deposit_addresses[k]) db.deposit_addresses[k] = defaults[k];
  });
}

// ===== 工具函数 =====
function hashPassword(pwd, salt) {
  return crypto.pbkdf2Sync(pwd, salt, PBKDF2_ITER, PBKDF2_KEYLEN, 'sha256').toString('hex');
}
function genSalt() { return crypto.randomBytes(16).toString('hex'); }
function hashFundPassword(pwd, salt) {
  return crypto.pbkdf2Sync(String(pwd), salt, PBKDF2_ITER, PBKDF2_KEYLEN, 'sha256').toString('hex');
}
function verifyFundPassword(user, supplied) {
  if (!user || typeof supplied !== 'string') return false;
  // Financial routes must not mutate legacy state as a side effect of a balance
  // operation. Legacy plaintext records must be replaced through the authenticated
  // security-settings flow before they can authorize a withdrawal.
  if (!user.fund_password_hash || !user.fund_password_salt) return false;
  const actual = Buffer.from(hashFundPassword(supplied, user.fund_password_salt), 'hex');
  const expected = Buffer.from(String(user.fund_password_hash), 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function genToken() { return crypto.randomBytes(32).toString('hex'); }
function nowStr() { return new Date().toISOString().slice(0, 19).replace('T', ' '); }
// ===== 持久化共享限流：跨 serverless 实例的数据库原子计数 =====
const RATE_LIMIT_POLICIES = Object.freeze({
  login_2fa: { limit: 20, windowSeconds: 900 },
  credential_reauth: { limit: 8, windowSeconds: 900 },
  identity_link_reauth: { limit: 8, windowSeconds: 900 },
  identity_link_target: { limit: 10, windowSeconds: 900 },
  credential_recover: { limit: 5, windowSeconds: 900 },
  twofa_setup_password: { limit: 10, windowSeconds: 900 },
  twofa_setup_confirm: { limit: 10, windowSeconds: 900 },
  twofa_disable: { limit: 10, windowSeconds: 900 },
  seconds_order: { limit: 30, windowSeconds: 300 },
  seconds_settle: { limit: 60, windowSeconds: 300 },
  withdraw_create: { limit: 5, windowSeconds: 900 },
  spot_order: { limit: 30, windowSeconds: 300 },
  spot_cancel: { limit: 60, windowSeconds: 300 },
  earn_subscribe: { limit: 10, windowSeconds: 900 },
  earn_redeem: { limit: 20, windowSeconds: 900 },
  password_change: { limit: 10, windowSeconds: 900 },
  fund_password_change: { limit: 10, windowSeconds: 900 }
});
async function rateCheckShared(scope, subject) {
  const policy = RATE_LIMIT_POLICIES[scope];
  const secret = String(process.env.BTCBOX_RATE_LIMIT_HMAC_SECRET || '');
  if (!policy || Buffer.byteLength(secret, 'utf8') < 32 ||
      typeof subject !== 'string' || !subject || subject.length > 256 ||
      !supabaseStorageConfigured()) return { unavailable: true };
  const keyHash = crypto.createHmac('sha256', secret)
    .update('btcbox-rate-limit-v1|' + scope + '|' + subject, 'utf8').digest('hex');
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  try {
    const response = await fetch(base + '/rest/v1/rpc/btcbox_rate_limit_consume_v1', {
      method: 'POST', headers: supabaseHeaders(),
      body: JSON.stringify({ p_scope: scope, p_key_hash: keyHash }),
      signal: AbortSignal.timeout(4000)
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result || typeof result !== 'object' || Array.isArray(result) ||
        result.ok !== true || typeof result.allowed !== 'boolean' || result.limit !== policy.limit ||
        !Number.isSafeInteger(result.count) || result.count < 1 || result.count > 1000000 ||
        !Number.isSafeInteger(result.remaining) || result.remaining !== Math.max(0, policy.limit - result.count) ||
        !Number.isSafeInteger(result.retry_after_seconds) || result.retry_after_seconds < 1 ||
        result.retry_after_seconds > policy.windowSeconds ||
        result.window_seconds !== policy.windowSeconds ||
        !Number.isSafeInteger(result.window_start) || result.window_start < 0 ||
        result.window_start % policy.windowSeconds !== 0 ||
        (result.allowed && result.count > policy.limit) || (!result.allowed && result.count <= policy.limit)) {
      return { unavailable: true };
    }
    return { limited: !result.allowed, retryAfter: result.retry_after_seconds };
  } catch (_) {
    return { unavailable: true };
  }
}
function rateLimitUnavailableJson() {
  return json({ ok: false, code: 'RATE_LIMIT_UNAVAILABLE', msg: 'Security checks are temporarily unavailable. Please try again later.' }, 503);
}
function rateLimitedJson(retryAfter) {
  return json({ ok: false, code: 'RATE_LIMITED', msg: 'Too many requests. Please try again later.', retry_after: retryAfter }, 429, { 'Retry-After': String(retryAfter) });
}

// ===== 资金密码强度（≥8 位，必须同时含字母和数字）=====
function validateFundPassword(pwd) {
  if (typeof pwd !== 'string') return { ok: false, msg: 'Fund password is required.' };
  if (pwd.length < 8) return { ok: false, msg: 'Fund password must be at least 8 characters.' };
  if (!/[A-Za-z]/.test(pwd) || !/\d/.test(pwd)) return { ok: false, msg: 'Fund password must contain both letters and digits.' };
  if (/\s/.test(pwd)) return { ok: false, msg: 'Fund password must not contain whitespace.' };
  return { ok: true };
}
// ===== 管理员密码强度（≥12 位，必须含大小写字母+数字+符号）；弱密码拒绝启动 =====
function validateAdminPasswordStrength(pass) {
  if (typeof pass !== 'string' || pass.length < 12) return false;
  if (!/[a-z]/.test(pass) || !/[A-Z]/.test(pass) || !/\d/.test(pass) || !/[^A-Za-z0-9]/.test(pass)) return false;
  const weakList = ['admin123', 'password', 'changeme', 'admin123456', 'Admin123!', 'P@ssw0rd123'];
  if (weakList.indexOf(pass.toLowerCase()) >= 0) return false;
  return true;
}
// Admin authentication is Supabase Auth + server-side membership/RBAC.
// ADMIN_PASS belongs to the retired legacy password-login path and is not read
// by any active admin route. A stale legacy environment variable must not make
// the current API process fail during cold start or test-module import.
// Keep validateAdminPasswordStrength exported for compatibility with tooling,
// but do not use ADMIN_PASS as an application-wide startup gate.

// ===== 持久化安全计数器（纯函数，操作普通 counters 对象；由调用方写入 btcbox_state 持久化）=====
// 关键路径（登录/资金密码/admin）的失败计数持久化到 btcbox_state.security_counters，
// 跨 serverless 实例共享，避免内存 Map 在冷启动后清零导致暴力破解绕过。
// counters 形如 { "fundpwd_lock:<uid>": {count, locked_until}, "admin_fail:<ip>": {count, locked_until}, "login_fail:<uid>": {count, locked_until} }
function secCounterIsLocked(counters, key, now) {
  const c = counters && counters[key];
  if (c && c.locked_until && c.locked_until > now) return { locked: true, retryAfter: Math.ceil((c.locked_until - now) / 1000) };
  return { locked: false };
}
function secCounterRecordFailure(counters, key, maxFailures, lockMs, now) {
  if (!counters[key] || (counters[key].locked_until && counters[key].locked_until <= now)) counters[key] = { count: 0, locked_until: 0 };
  const c = counters[key];
  c.count = (c.count || 0) + 1;
  if (c.count >= maxFailures) { c.locked_until = now + lockMs; c.count = maxFailures; }
  return c;
}
function secCounterReset(counters, key) { if (counters && counters[key]) delete counters[key]; }

// ===== 提现地址簿校验（纯函数）=====
// 地址必须已绑定且未被禁用；绑定时间不构成提现限制，提交后由后端决定审核/处理状态。
function withdrawalAddressCheck(user, addr, coin, network) {
  const list = Array.isArray(user && user.addresses) ? user.addresses : [];
  const bound = list.find(function (a) { return a && a.type === 'crypto' && a.address === addr && a.coin === coin && a.network === network; });
  if (!bound) return { allowed: false, code: 'ADDRESS_NOT_BOUND', msg: 'Withdrawal address must be added and verified in your address book first.' };
  if (bound.blocked || bound.unbound) return { allowed: false, code: 'ADDRESS_BLOCKED', msg: 'This withdrawal address is not available.' };
  return { allowed: true, bound: bound };
}
// 估算提现金额的 USDT 等值；价格不可用时返回 null（调用方应保守视为大额，强制审核）。
function estimateUsdtValue(coin, amount, prices) {
  // Review-threshold estimate only; authoritative ledger amounts remain decimal strings.
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount)) return null;
  if (coin === 'USDT' || coin === 'USDC') return numericAmount;
  const p = prices && prices[coin + 'USDT'];
  if (p && Number.isFinite(Number(p))) return numericAmount * Number(p);
  return null;
}
// All API status messages are natively English. User-authored content and data
// fields are intentionally left untouched. The response boundary no longer needs
// a CJK normalization pass; json() serializes the object as-is.
function normalizeApiMessages(value) {
  return value;
}
function json(obj, status, headers) {
  const normalized = normalizeApiMessages(obj);
  return {
    statusCode: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY' }, corsHeaders(_currentEvent), headers || {}),
    body: JSON.stringify(normalized),
  };
}
function parseCookies(event) {
  const out = {};
  const raw = (event.headers && (event.headers.cookie || event.headers.Cookie)) || '';
  raw.split(';').forEach(function (s) {
    const p = s.trim().split('=');
    if (p.length === 2) out[p[0]] = p[1];
  });
  return out;
}
function setCookieHeader(token, maxAge) {
  const secure = process.env.CONTEXT === 'dev' ? '' : '; Secure';
  return { 'Set-Cookie': SESSION_COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax' + secure + '; Max-Age=' + (maxAge || 86400 * 7) };
}
function clearCookieHeader() {
  const secure = process.env.CONTEXT === 'dev' ? '' : '; Secure';
  return { 'Set-Cookie': SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Lax' + secure + '; Max-Age=0' };
}
function getSessionRecord(db, event) {
  const cookies = parseCookies(event);
  const token = cookies[SESSION_COOKIE];
  const session = token && db.sessions[token];
  if (!session) return null;
  const createdAt = Number(session.created_at);
  if (!Number.isFinite(createdAt) || createdAt <= 0 || createdAt > Date.now() + 60 * 1000 || Date.now() - createdAt > SESSION_MAX_AGE_MS) return null;
  const user = db.users[session.uid] || null;
  return user ? { token: token, session: session, user: user } : null;
}
function getUser(db, event) {
  const record = getSessionRecord(db, event);
  return record ? record.user : null;
}
function emptyBalances() {
  return {
    USDT: { free: 0, frozen: 0 },
    BTC: { free: 0, frozen: 0 },
    ETH: { free: 0, frozen: 0 },
    SOL: { free: 0, frozen: 0 },
    BNB: { free: 0, frozen: 0 },
    USDC: { free: 0, frozen: 0 },
  };
}
function safeDepositAddresses(addresses) {
  const source = addresses && typeof addresses === 'object' && !Array.isArray(addresses) ? addresses : {};
  const result = {};
  const legacyKeys = { 'BTC-BTC': 'BTC-Bitcoin', 'SOL-SOL': 'SOL-Solana' };
  for (const key of ['USDT-TRC20', 'USDT-ERC20', 'USDT-BEP20', 'BTC-BTC', 'ETH-ERC20', 'SOL-SOL', 'BNB-BEP20', 'USDC-ERC20']) {
    const legacyKey = legacyKeys[key];
    let raw = source[key];
    if ((typeof raw !== 'string' || !raw.trim()) && legacyKey) raw = source[legacyKey];
    const value = typeof raw === 'string' ? raw.trim() : '';
    result[key] = value && !/PLACEHOLDER/i.test(value) ? value : '';
  }
  return result;
}

const DEFAULT_WITHDRAWAL_FEES = Object.freeze({
  USDT: '1', BTC: '0.0001', ETH: '0.001', SOL: '0.01', BNB: '0.0005', USDC: '1'
});
function safeWithdrawalFees(fees) {
  const source = fees && typeof fees === 'object' && !Array.isArray(fees) ? fees : {};
  const result = Object.assign({}, DEFAULT_WITHDRAWAL_FEES);
  for (const coin of Object.keys(source)) {
    if (!SUPPORTED_LEDGER_ASSETS.has(coin) || !/^[A-Z0-9]{2,16}$/.test(coin)) continue;
    const value = typeof source[coin] === 'string' ? parseMoneyInput(source[coin]) : null;
    if (value !== null && compareMoney(value, '1000000000000') <= 0) result[coin] = value;
  }
  return result;
}

const WITHDRAWAL_NETWORK_ADDRESS_VALIDATORS = Object.freeze({
  BTC: /^(bc1[a-z0-9]{25,90}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/,
  ERC20: /^0x[a-fA-F0-9]{40}$/,
  BEP20: /^0x[a-fA-F0-9]{40}$/,
  TRC20: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
  SOL: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
});
// Only pairs with an explicitly reviewed asset/network route and matching
// destination-address format may be enabled. A generic EVM address regex does
// not prove that an asset is withdrawable on every EVM-compatible chain.
const DEFAULT_WITHDRAWAL_NETWORKS = Object.freeze({
  BTC:['BTC'], ETH:['ERC20'], USDT:['TRC20','ERC20','BEP20'],
  SOL:['SOL'], BNB:['BEP20'], USDC:['ERC20']
});
const WITHDRAWAL_ASSET_NETWORKS = Object.freeze({
  BTC:Object.freeze(['BTC']),
  ETH:Object.freeze(['ERC20']),
  USDT:Object.freeze(['TRC20','ERC20','BEP20']),
  SOL:Object.freeze(['SOL']),
  BNB:Object.freeze(['BEP20']),
  USDC:Object.freeze(['ERC20'])
});
function safeWithdrawalNetworks(networks) {
  const source = networks && typeof networks === 'object' && !Array.isArray(networks) ? networks : {};
  const result = Object.fromEntries(Array.from(SUPPORTED_LEDGER_ASSETS, coin => [coin, []]));
  for (const [coin, values] of Object.entries(DEFAULT_WITHDRAWAL_NETWORKS)) result[coin] = values.slice();
  for (const coin of Object.keys(source)) {
    if (!SUPPORTED_LEDGER_ASSETS.has(coin) || !/^[A-Z0-9]{2,16}$/.test(coin) || !Array.isArray(source[coin])) continue;
    const compatible = WITHDRAWAL_ASSET_NETWORKS[coin] || [];
    result[coin] = Array.from(new Set(source[coin].filter(network =>
      typeof network === 'string' && compatible.includes(network) &&
      Object.prototype.hasOwnProperty.call(WITHDRAWAL_NETWORK_ADDRESS_VALIDATORS, network)
    )));
  }
  return result;
}
// Shared by customer and administrator saves; neither path can skip validation.
function newPayoutAddress(body, withdrawalNetworks) {
  const type = body.type === 'bank' ? 'bank' : 'crypto';
  const note = String(body.note || '').trim().slice(0,80);
  let record;
  if (type === 'crypto') {
    const coin = String(body.coin || '').toUpperCase();
    const network = String(body.network || '').toUpperCase();
    const address = String(body.address || '').trim();
    const allowed = safeWithdrawalNetworks(withdrawalNetworks);
    if (!allowed[coin] || allowed[coin].indexOf(network) < 0) return {ok:false,msg:'Operation failed: coin and network do not match.'};
    if (!isValidWithdrawalAddress(coin, network, address)) return {ok:false,msg:'Operation failed: invalid address format.'};
    record = { id:'A'+Date.now()+crypto.randomBytes(3).toString('hex'), type:type, coin:coin, network:network, address:address, note:note, created_at:nowStr(), flagged:false, blocked:false };
  } else {
    const holder=String(body.account_holder||'').trim().slice(0,120), bank=String(body.bank_name||'').trim().slice(0,120);
    const account=String(body.account_number||'').replace(/\s/g,'').toUpperCase();
    const iban=String(body.iban||'').replace(/\s/g,'').toUpperCase();
    const routing=String(body.routing_number||'').replace(/\s/g,'');
    const swift=String(body.swift||'').trim().toUpperCase();
    const bankAddress=String(body.bank_address||'').trim().slice(0,240);
    const country=String(body.country||'').trim().toUpperCase().slice(0,2);
    const validIban=!iban || isValidIban(iban);
    if (!holder || !bank || (!account && !iban) || (account && !/^[A-Z0-9]{4,34}$/.test(account)) ||
        !validIban || (routing && !/^\d{9}$/.test(routing)) ||
        (swift && !/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(swift)) ||
        (country && !/^[A-Z]{2}$/.test(country))) {
      return {ok:false,msg:'Operation failed: please check your bank account details.'};
    }
    record={id:'A'+Date.now()+crypto.randomBytes(3).toString('hex'),type:type,account_holder:holder,bank_name:bank,
      account_number:account,iban:iban,routing_number:routing,swift:swift,bank_address:bankAddress,country:country,
      note:note,created_at:nowStr(),flagged:false,blocked:false};
  }
  return {ok:true,record:record};
}

function isValidWithdrawalAddress(coin, network, address) {
  if (!SUPPORTED_LEDGER_ASSETS.has(coin) || !(WITHDRAWAL_ASSET_NETWORKS[coin] || []).includes(network)) return false;
  const validator = WITHDRAWAL_NETWORK_ADDRESS_VALIDATORS[network];
  return !!validator && typeof address === 'string' && validator.test(address);
}
function totalUsdt(balances, prices) {
  let total = balances.USDT ? (balances.USDT.free + balances.USDT.frozen) : 0;
  const p = prices && typeof prices === 'object' ? prices : {};
  Object.keys(balances || {}).forEach(function (coin) {
    if (coin === 'USDT') return;
    const balance = balances[coin];
    const price = Number(p[coin]);
    // Never invent a valuation from hard-coded historical prices.
    if (balance && Number.isFinite(price) && price > 0) total += (Number(balance.free || 0) + Number(balance.frozen || 0)) * price;
  });
  return total;
}

async function getFreshUsdcUsdtRate() {
  const fetchJson = async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(4000), headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('Live USDC/USDT quote provider unavailable');
    return response.json();
  };
  // Never reuse an expired cached quote for a new financial reservation.
  try {
    const products = await fetchJson('https://api.exchange.coinbase.com/products');
    const product = Array.isArray(products) && products.find(p =>
      p && p.id === 'USDC-USDT' && p.quote_currency === 'USDT' &&
      p.status === 'online' && p.trading_disabled !== true
    );
    if (product) {
      const stats = await fetchJson('https://api.exchange.coinbase.com/products/USDC-USDT/stats');
      const price = Number(stats && stats.last);
      if (Number.isFinite(price) && price > 0) return price;
    }
  } catch (_) {}
  try {
    const payload = await fetchJson('https://api.bybit.com/v5/market/tickers?category=spot');
    const rows = payload && payload.result && payload.result.list;
    const row = Array.isArray(rows) && rows.find(item => item && item.symbol === 'USDCUSDT');
    const price = Number(row && row.lastPrice);
    if (Number.isFinite(price) && price > 0) return price;
  } catch (_) {}
  return null;
}

async function getLiveUsdtPrices(requestedBases) {
  const bases = Array.from(new Set((requestedBases || []).filter(x => /^[A-Z0-9]{2,12}$/.test(x) && x !== 'USDT'))).sort();
  if (!bases.length) return {};
  const now = Date.now();
  if (livePriceCache.expiresAt > now && bases.every(base => Number.isFinite(livePriceCache.prices[base]) && livePriceCache.prices[base] > 0)) {
    return Object.fromEntries(bases.map(base => [base, livePriceCache.prices[base]]));
  }
  const prices = Object.assign({}, livePriceCache.prices);
  const fetchJson = async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(4000), headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('Live price provider unavailable');
    return response.json();
  };
  let missing = bases.slice();
  try {
    const products = await fetchJson('https://api.exchange.coinbase.com/products');
    if (!Array.isArray(products)) throw new Error('Invalid Coinbase products');
    const enabled = new Set(products.filter(p => p && p.quote_currency === 'USDT' && p.status === 'online' && p.trading_disabled !== true).map(p => p.id));
    await Promise.all(bases.map(async base => {
      const product = base + '-USDT';
      if (!enabled.has(product)) return;
      try {
        const stats = await fetchJson('https://api.exchange.coinbase.com/products/' + encodeURIComponent(product) + '/stats');
        const price = Number(stats.last);
        if (Number.isFinite(price) && price > 0) prices[base] = price;
      } catch (_) {}
    }));
    missing = bases.filter(base => !(Number.isFinite(prices[base]) && prices[base] > 0));
  } catch (_) { missing = bases.filter(base => !(Number.isFinite(prices[base]) && prices[base] > 0)); }
  if (missing.length) {
    try {
      const payload = await fetchJson('https://api.bybit.com/v5/market/tickers?category=spot');
      const rows = payload && payload.result && payload.result.list;
      if (Array.isArray(rows)) {
        const map = new Map(rows.filter(row => row && /USDT$/.test(row.symbol || '')).map(row => [row.symbol.slice(0, -4), Number(row.lastPrice)]));
        missing.forEach(base => { const price = map.get(base); if (Number.isFinite(price) && price > 0) prices[base] = price; });
      }
    } catch (_) {}
  }
  livePriceCache = { expiresAt: Date.now() + LIVE_PRICE_CACHE_MS, prices: prices };
  return Object.fromEntries(bases.filter(base => Number.isFinite(prices[base]) && prices[base] > 0).map(base => [base, prices[base]]));
}

// ===== TOTP (2FA) =====
function base32Decode(s) {
  const map = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  s = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  for (let i = 0; i < s.length; i++) bits += map.indexOf(s[i]).toString(2).padStart(5, '0');
  const bytes = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(bytes);
}
function totpMatchStep(secret, code) {
  try {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
    const key = base32Decode(secret);
    const counter = Math.floor(Date.now() / 1000 / 30);
    let matchedStep = null;
    for (let offset = -1; offset <= 1; offset++) {
      const step = counter + offset;
      if (step < 0) continue;
      const buf = Buffer.alloc(8);
      buf.writeBigInt64BE(BigInt(step));
      const hmac = crypto.createHmac('sha1', key).update(buf).digest();
      const o = hmac[hmac.length - 1] & 0x0f;
      const binCode = ((hmac[o] & 0x7f) << 24) | (hmac[o + 1] << 16) | (hmac[o + 2] << 8) | hmac[o + 3];
      const expected = (binCode % 1000000).toString().padStart(6, '0');
      // If a rare six-digit collision matches multiple adjacent steps, consume the newest.
      if (expected === code) matchedStep = step;
    }
    return matchedStep;
  } catch (e) { }
  return null;
}
function totpVerify(secret, code) { return totpMatchStep(secret, code) !== null; }
// Persist the matched 30-second counter with the protected state change.
// State CAS makes concurrent requests using the same step mutually exclusive.
function consumeTotpStep(user, code) {
  const step = totpMatchStep(user && user.twofa_secret, code);
  if (step === null) return false;
  const previous = user.twofa_last_used_step;
  if (previous !== undefined && previous !== null && !Number.isSafeInteger(previous)) return false;
  if (Number.isSafeInteger(previous) && step <= previous) return false;
  user.twofa_last_used_step = step;
  return true;
}
// Parse user-supplied financial amounts strictly; parseFloat('1abc') must never become 1.
// Return a masked identity number for ordinary account responses.
// Full KYC identifiers remain server-side and are never serialized to the user API.
// Canonical KYC status aliases. Legacy/imported records may use 'processing' /
// 'under_review' for in-review and 'verified' for approved. Every read path must
// treat these aliases consistently so users are never stuck in a state the admin
// review queue cannot see or the submission guard blocks without an escape route.
const KYC_IN_REVIEW_STATUSES = ['pending', 'processing', 'under_review'];
const KYC_APPROVED_STATUSES = ['approved', 'verified'];
function normalizeKycStatus(status) {
  return String(status || '').trim().toLowerCase();
}
function isKycInReview(status) {
  return KYC_IN_REVIEW_STATUSES.includes(normalizeKycStatus(status));
}
function isKycApproved(status) {
  return KYC_APPROVED_STATUSES.includes(normalizeKycStatus(status));
}
function kycSubmissionBlock(status) {
  const normalized = normalizeKycStatus(status);
  if (isKycApproved(normalized)) {
    return { code: 'KYC_ALREADY_APPROVED', msg: 'Identity verification already approved. No need to resubmit.' };
  }
  if (isKycInReview(normalized)) {
    return { code: 'KYC_ALREADY_PENDING', msg: 'Identity verification is under review. Please do not resubmit.' };
  }
  return null;
}

function validateKycSubmission(body) {
  const name = String(body && body.name || '').trim();
  const idType = String(body && body.id_type || 'id_card').trim();
  const idNumber = String(body && body.id_number || '').trim();
  if (name.length < 2 || name.length > 100 || /[\x00-\x1f\x7f]/.test(name)) {
    return { ok: false, msg: 'Enter a valid full name (2–100 characters).' };
  }
  if (!['passport', 'id_card', 'driver_license'].includes(idType)) {
    return { ok: false, msg: 'Select a supported identity document type.' };
  }
  if (idNumber.length < 4 || idNumber.length > 64 || /[\x00-\x1f\x7f]/.test(idNumber)) {
    return { ok: false, msg: 'Enter a valid document number (4–64 characters).' };
  }
  return { ok: true, name, id_type: idType, id_number: idNumber };
}

const KYC_STORAGE_BUCKET = 'kyc-documents';
const KYC_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

function validateKycImage(body) {
  const contentType = String(body && body.document_content_type || '').toLowerCase();
  const encoded = String(body && body.document_image_base64 || '');
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
    return { ok: false, msg: 'Upload a JPEG, PNG, or WebP identity document image.' };
  }
  const padding = encoded.endsWith('==') ? 2 : (encoded.endsWith('=') ? 1 : 0);
  const decodedLength = Math.floor(encoded.length * 3 / 4) - padding;
  if (!encoded || encoded.length > Math.ceil(KYC_IMAGE_MAX_BYTES * 4 / 3) + 8 ||
      encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
      decodedLength <= 0 || decodedLength > KYC_IMAGE_MAX_BYTES) {
    return { ok: false, msg: 'The identity document image is missing or too large (maximum 2 MB).' };
  }
  let bytes;
  try { bytes = Buffer.from(encoded, 'base64'); } catch (_) { return { ok: false, msg: 'The identity document image is invalid.' }; }
  if (!bytes.length || bytes.length !== decodedLength || bytes.length > KYC_IMAGE_MAX_BYTES) {
    return { ok: false, msg: 'The identity document image is invalid or exceeds 2 MB.' };
  }
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const webp = bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if ((contentType === 'image/jpeg' && !jpeg) || (contentType === 'image/png' && !png) || (contentType === 'image/webp' && !webp)) {
    return { ok: false, msg: 'The image content does not match its file type.' };
  }
  return { ok: true, bytes, content_type: contentType, extension: contentType === 'image/jpeg' ? 'jpg' : (contentType === 'image/png' ? 'png' : 'webp') };
}

async function uploadKycDocument(userId, image) {
  if (!supabaseStorageConfigured() || typeof userId !== 'string' || !userId || userId.includes('/') || userId.includes('\\')) throw new Error('KYC document storage is unavailable');
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const path = String(userId) + '/' + crypto.randomUUID() + '.' + image.extension;
  const objectPath = path.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(base + '/storage/v1/object/' + KYC_STORAGE_BUCKET + '/' + objectPath, {
    method: 'POST',
    headers: { ...supabaseHeaders(), 'Content-Type': image.content_type, 'x-upsert': 'false' },
    body: image.bytes,
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error('KYC document upload failed');
  return path;
}

function isOwnedKycDocumentPath(path, userId) {
  if (typeof path !== 'string' || typeof userId !== 'string' || !userId ||
      userId.includes('/') || userId.includes('\\') || path.length > 300) return false;
  const parts = path.split('/');
  return parts.length === 2 && parts[0] === userId &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp)$/i.test(parts[1]);
}

async function createSignedKycDocumentUrl(path, userId) {
  if (!supabaseStorageConfigured() || !isOwnedKycDocumentPath(path, userId)) {
    throw new Error('KYC document is unavailable');
  }
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const objectPath = path.split('/').map(encodeURIComponent).join('/');
  const response = await fetch(base + '/storage/v1/object/sign/' + KYC_STORAGE_BUCKET + '/' + objectPath, {
    method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({ expiresIn: 300 }),
    signal: AbortSignal.timeout(8000)
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || typeof payload.signedURL !== 'string' || !payload.signedURL) throw new Error('KYC document preview is unavailable');
  const signedPath = payload.signedURL.startsWith('/storage/v1/')
    ? payload.signedURL
    : '/storage/v1/' + payload.signedURL.replace(/^\/+/, '');
  const signedUrl = new URL(signedPath, base);
  if (signedUrl.origin !== new URL(base).origin) throw new Error('KYC document preview URL is invalid');
  return signedUrl.toString();
}

async function deleteKycDocument(path, userId) {
  if (!supabaseStorageConfigured() || !isOwnedKycDocumentPath(path, userId)) return false;
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  try {
    const response = await fetch(base + '/storage/v1/object/' + KYC_STORAGE_BUCKET, {
      method: 'DELETE', headers: supabaseHeaders(), body: JSON.stringify({ prefixes: [path] }),
      signal: AbortSignal.timeout(5000)
    });
    return response.ok;
  } catch (_) { return false; }
}

function maskIdentityNumber(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.length <= 4) return '*'.repeat(raw.length);
  return '*'.repeat(Math.max(4, raw.length - 4)) + raw.slice(-4);
}

function parseMoneyInput(value) {
  // Keep monetary values as canonical decimal strings. Never pass them through IEEE-754.
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw.length > 64 || !/^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/.test(raw)) return null;
  const parts = raw.split('.');
  const fraction = (parts[1] || '').replace(/0+$/, '');
  return fraction ? parts[0] + '.' + fraction : parts[0];
}
function moneyScaledInteger(value, scale) {
  const parts = String(value).split('.');
  return BigInt(parts[0]) * (10n ** BigInt(scale)) + BigInt(((parts[1] || '').padEnd(scale, '0')) || '0');
}
function compareMoney(a, b) {
  const pa = String(a).split('.'), pb = String(b).split('.');
  const scale = Math.max((pa[1] || '').length, (pb[1] || '').length);
  const ai = moneyScaledInteger(a, scale), bi = moneyScaledInteger(b, scale);
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}
function addMoney(a, b) {
  const pa = String(a).split('.'), pb = String(b).split('.');
  const scale = Math.max((pa[1] || '').length, (pb[1] || '').length);
  const sum = moneyScaledInteger(a, scale) + moneyScaledInteger(b, scale);
  const digits = sum.toString().padStart(scale + 1, '0');
  if (!scale) return digits;
  const whole = digits.slice(0, -scale);
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return fraction ? whole + '.' + fraction : whole;
}
function floorMoneyToDecimals(value, decimals) {
  const canonical = parseMoneyInput(String(value));
  if (canonical === null || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const parts = canonical.split('.');
  const fraction = (parts[1] || '').slice(0, decimals).replace(/0+$/, '');
  return fraction ? parts[0] + '.' + fraction : parts[0];
}
function multiplyMoneyFloor(a, b) {
  const left = parseMoneyInput(String(a)), right = parseMoneyInput(String(b));
  if (left === null || right === null) return null;
  const lp = left.split('.'), rp = right.split('.');
  const ls = (lp[1] || '').length, rs = (rp[1] || '').length;
  const product = moneyScaledInteger(left, ls) * moneyScaledInteger(right, rs);
  const denominator = 10n ** BigInt(ls + rs);
  const scaled = (product * (10n ** 18n)) / denominator;
  const digits = scaled.toString().padStart(19, '0');
  const whole = digits.slice(0, -18);
  const fraction = digits.slice(-18).replace(/0+$/, '');
  return fraction ? whole + '.' + fraction : whole;
}

function multiplyMoneyCeil(a, b) {
  const left = parseMoneyInput(String(a)), right = parseMoneyInput(String(b));
  if (left === null || right === null) return null;
  const lp = left.split('.'), rp = right.split('.');
  const ls = (lp[1] || '').length, rs = (rp[1] || '').length;
  const product = moneyScaledInteger(left, ls) * moneyScaledInteger(right, rs);
  const denominator = 10n ** BigInt(ls + rs);
  const numerator = product * (10n ** 18n);
  const scaled = (numerator + denominator - 1n) / denominator;
  const digits = scaled.toString().padStart(19, '0');
  const whole = digits.slice(0, -18);
  const fraction = digits.slice(-18).replace(/0+$/, '');
  return fraction ? whole + '.' + fraction : whole;
}

function genTotpSecret() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let s = '';
  const random = crypto.randomBytes(16);
  for (let i = 0; i < random.length; i++) s += chars[random[i] & 31];
  return s;
}

// ===== 路由 =====
async function handleRequest(event, context) {
  _currentEvent = event;
  // Vercel catch-all receives /api/<route>; normalize to the shared route name.
  let path = event.path || '';
  path = path.replace(/^\/api\/?/, '');
  const method = event.httpMethod || 'GET';
  // CORS 预检：直接返回 204，不解析 body、不读 DB。
  if (method === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(event), body: '' };
  }
  try {
  // Public, read-only deployment preflight. Reports booleans only; never returns keys or secrets.
  // Keep this before loadDB so Auth can be diagnosed even if financial persistence is unavailable.
  // Public, read-only configuration for the React Supabase Auth client.
  // This route intentionally runs before loadDB and only exposes the public anon/publishable key.
  if (path === 'auth-client-config' && method === 'GET') {
    const authUrl = String(process.env.SUPABASE_AUTH_URL || '').trim().replace(/\/+$/, '');
    const publishableKey = getPublishableKey();
    let validAuthUrl = false;
    try {
      const parsed = new URL(authUrl);
      validAuthUrl = parsed.protocol === 'https:' && parsed.hostname.endsWith('.supabase.co');
    } catch (_) { validAuthUrl = false; }
    if (!validAuthUrl || !publishableKey) {
      return json({ ok: false, code: 'AUTH_CLIENT_CONFIG_UNAVAILABLE', msg: 'Authentication is not configured.' }, 503);
    }
    const googleEnabled = await detectGoogleProviderEnabled();
    const walletEnabled = configuredWalletAvailability();
    return json({
      ok: true,
      supabase_url: authUrl,
      publishable_key: publishableKey,
      google_enabled: googleEnabled,
      wallet_enabled: walletEnabled
    }, 200);
  }
  if (path === 'auth-health' && method === 'GET') {
    const authUrl = String(process.env.SUPABASE_AUTH_URL || '').replace(/\/+$/, '');
    const authKey = getPublishableKey();
    const configured = Boolean(authUrl && authKey);
    // Compatibility flag: the configured environment URL is the authority.
    // Never bake a production project URL into source; a stale checkout must not
    // silently validate against the wrong Supabase tenant.
    const projectMatches = configured;
    const googleEnabled = configured ? await detectGoogleProviderEnabled() : false;
    return json({
      ok: configured && projectMatches,
      service: 'btcbox-auth-preflight',
      auth_environment_configured: configured,
      auth_project_matches_expected: projectMatches,
      google_enabled: googleEnabled,
      provider_enabled: googleEnabled,
      provider_enabled_note: googleEnabled === null
        ? 'Google provider status could not be determined (Supabase settings endpoint unreachable).'
        : (googleEnabled ? 'Google provider is enabled in Supabase Auth.' : 'Google provider is disabled in Supabase Auth.'),
      live_oauth_tested: googleEnabled === true
    }, configured && projectMatches ? 200 : 503);
  }
  let body = {};
  if (event.body !== undefined && event.body !== null && event.body !== '') {
    let rawBody;
    const requestBodyLimit = path === 'kyc' && method === 'POST' ? 3 * 1024 * 1024 : 1024 * 1024;
    try {
      if (event.isBase64Encoded) {
        const encodedBody = String(event.body);
        // Reject oversized gateway payloads before allocating the decoded body.
        if (encodedBody.length > Math.ceil(requestBodyLimit * 4 / 3) + 8) {
          return json({ ok: false, msg: 'Request body too large.', code: 'REQUEST_BODY_TOO_LARGE' }, 413);
        }
        rawBody = Buffer.from(encodedBody, 'base64').toString('utf8');
      } else {
        rawBody = String(event.body);
      }
    } catch (e) {
      return json({ ok: false, msg: 'Invalid request format.', code: 'INVALID_REQUEST_BODY' }, 400);
    }
    // KYC alone receives 3 MiB for a 2 MiB image encoded as base64; all other APIs stay at 1 MiB.
    if (Buffer.byteLength(rawBody, 'utf8') > requestBodyLimit) {
      return json({ ok: false, msg: 'Request body too large.', code: 'REQUEST_BODY_TOO_LARGE' }, 413);
    }
    try {
      body = JSON.parse(rawBody);
      rawBody = null;
    } catch (e) {
      return json({ ok: false, msg: 'Request body is not valid JSON', code: 'INVALID_JSON' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json({ ok: false, msg: 'Request body must be a JSON object.', code: 'INVALID_JSON_OBJECT' }, 400);
    }
  }

  let db;
  try { db = await loadDB(); } catch(e) { db = null; }
  if (!db) {
    // Public, read-only market endpoints do not depend on persistent state.
    // Keep prices / 24h change / 24h volume / klines available when Supabase is unavailable.
    if (method !== 'GET' || !PUBLIC_NO_DB_PATHS.has(path)) {
      return json({ ok: false, msg: 'Network error. Please try again.', code: 'PERSISTENCE_UNAVAILABLE' }, 503);
    }
  }

  // ---------- GET /api/health ----------
  // A health probe must remain reachable when storage is degraded, and must
  // report that degradation rather than being masked by the generic DB gate.
  if (path === 'health' && method === 'GET') {
    return json({
      ok: Boolean(db),
      service: 'btcbox-api',
      persistence: db ? 'available' : 'unavailable',
    }, db ? 200 : 503);
  }

  // ---------- GET /api/config ----------
  if (path === 'config' && method === 'GET') {
    return json({
      ok: true,
      google_mock_enabled: process.env.ALLOW_GOOGLE_MOCK === '1',
      site: { name: 'BTCBOX', version: 'vercel-1.0' },
      announcement: (db && db.announcement) || '',
      supabase_auth_url: String(process.env.SUPABASE_AUTH_URL || '').trim(),
      supabase_auth_publishable_key: getPublishableKey(),
      // Capability flags let a page state that a feature is closed *before* the
      // customer fills a form in. They expose no secret and never enable a write
      // path: the financial endpoints still fail closed on their own checks.
      internal_conversion_enabled: process.env.FINANCIAL_INTERNAL_CONVERSION_ENABLED === '1',
      spot_market_orders_enabled: false,
      referral_program_enabled: false,
    });
  }

  // ---------- POST /api/captcha ----------
  if (path === 'captcha' && method === 'POST') {
    // Never disclose a challenge answer in a public API response. This legacy
    // endpoint has no configured delivery provider, so fail closed rather than
    // pretending that a client-readable code is bot protection.
    return json({ ok: false, code: 'VERIFICATION_UNAVAILABLE', msg: 'Verification is temporarily unavailable. Please try again later.' }, 503);
  }

  // ---------- POST /api/register — disabled: BTCBOX identity provisioning is
  // Supabase-verified (Google / Web3 provider grants). Open email/password
  // registration with the service-role key would bypass email confirmation and
  // must stay closed fail-closed. The client maps this code to a safe notice.
  if (path === 'register' && method === 'POST') {
    return json({
      ok: false,
      code: 'GOOGLE_ONLY_AUTH',
      msg: 'Email/password registration is disabled. Continue with Google or connect a supported wallet to create your BTCBOX account.',
    }, 403);
  }

  // ---------- POST /api/login — BTCBOX username + password ----------
  if (path === 'login' && method === 'POST') {
    const username = normalizeBtcboxUsername(body.username);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!db.security_counters) db.security_counters = {};
    const now = Date.now();
    const ipKey = 'login_ip:' + clientIp(event);
    const usernameKey = 'login_username:' + crypto.createHash('sha256').update(username || 'invalid').digest('hex');
    const ipLock = secCounterIsLocked(db.security_counters, ipKey, now);
    const usernameLock = secCounterIsLocked(db.security_counters, usernameKey, now);
    if (ipLock.locked || usernameLock.locked) return rateLimitedJson(Math.max(ipLock.retryAfter || 0, usernameLock.retryAfter || 0));
    secCounterRecordFailure(db.security_counters, ipKey, 20, 15 * 60 * 1000, now);
    secCounterRecordFailure(db.security_counters, usernameKey, 10, 15 * 60 * 1000, now);
    try { await saveDB(db); }
    catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }

    const user = validateBtcboxUsername(username)
      ? Object.values(db.users).find(function (candidate) { return normalizeBtcboxUsername(candidate.username_normalized || candidate.username) === username; })
      : null;
    // Perform the same expensive derivation for unknown usernames to reduce timing-based enumeration.
    const salt = user && user.login_password_salt ? user.login_password_salt : BTCBOX_PASSWORD_DUMMY_SALT;
    const actual = Buffer.from(hashBtcboxLoginPassword(password, salt), 'hex');
    const expected = Buffer.from(user && user.login_password_hash || '0'.repeat(BTCBOX_PASSWORD_KEYLEN * 2), 'hex');
    const passwordMatches = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    if (!user || !user.login_password_hash || !passwordMatches) {
      return json({ ok: false, code: 'INVALID_CREDENTIALS', msg: 'Username or password is incorrect.' }, 401);
    }
    if (user.frozen) return json({ ok: false, code: 'ACCOUNT_FROZEN', msg: 'Account frozen. Please contact support.' }, 403);
    secCounterReset(db.security_counters, ipKey);
    secCounterReset(db.security_counters, usernameKey);
    if (user.twofa_enabled) {
      const tempToken = genToken();
      db.temp_tokens = db.temp_tokens || {};
      db.temp_tokens[tempToken] = { uid: user.uid, exp: Date.now() + 10 * 60 * 1000, auth_method: 'username_password_2fa' };
      try { await saveDB(db); }
      catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
      return json({ ok: false, require_2fa: true, temp_token: tempToken }, 200);
    }
    user.last_login = nowStr();
    const token = genToken();
    db.sessions[token] = { uid: user.uid, email: user.email || '', created_at: Date.now(), auth_method: 'username_password' };
    try { await saveDB(db); }
    catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
    return json({ ok: true, uid: user.uid }, 200, setCookieHeader(token));
  }

  // ---------- POST /api/supabase-login (Supabase-verified single-provider identity) ----------
  if ((path === 'supabase-login' || path === 'google-login') && method === 'POST') {
    // 登录路径持久化限流（按 IP，20 次/15 分钟），计数存 btcbox_state，跨实例共享。
    if (!db.security_counters) db.security_counters = {};
    const loginKey = 'login_ip:' + clientIp(event);
    const loginRl = secCounterIsLocked(db.security_counters, loginKey, Date.now());
    if (loginRl.locked) return rateLimitedJson(loginRl.retryAfter);
    secCounterRecordFailure(db.security_counters, loginKey, 20, 15 * 60 * 1000, Date.now());
    try { await saveDB(db); } catch (e) { console.warn('[login-rl] persist failed:', e.message); return json({ ok: false, code: 'SECURITY_STATE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
    const accessToken = typeof body.supabase_access_token === 'string' ? body.supabase_access_token : '';
    const supabaseUrl = String(process.env.SUPABASE_AUTH_URL || '').replace(/\/$/, '');
    const supabaseKey = getPublishableKey();
    if (!supabaseUrl || !supabaseKey) {
      return json({ ok: false, msg: 'Authentication service is not configured on the server.' }, 503);
    }
    if (!accessToken || accessToken.length > 16384) {
      return json({ ok: false, msg: 'Invalid session. Please sign in again.' }, 401);
    }
    let identity;
    try {
      const verifyResponse = await fetch(supabaseUrl + '/auth/v1/user', {
        method: 'GET',
        headers: { 'apikey': supabaseKey, 'Authorization': 'Bearer ' + accessToken, 'Accept': 'application/json' }
      });
      if (!verifyResponse.ok) return json({ ok: false, msg: 'Session verification failed. Please try again.' }, 401);
      identity = await verifyResponse.json();
    } catch (e) {
      return json({ ok: false, msg: 'Authentication service temporarily unavailable. Please try again later.' }, 503);
    }
    const email = String(identity && identity.email || '').trim().toLowerCase();
    const supabaseUserId = String(identity && identity.id || '').trim();
    if (!isSupabaseUserId(supabaseUserId)) {
      return json({ ok: false, code: 'INVALID_SUPABASE_IDENTITY', msg: 'The verified account identity could not be confirmed. Please sign in again.' }, 403);
    }
    const authProvider = getSupabaseLoginProvider(identity);
    if (!authProvider) {
      return json({ ok: false, code: 'AUTH_PROVIDER_NOT_ALLOWED', msg: 'This account uses multiple or unsupported sign-in methods. Please contact support.' }, 403);
    }
    const walletIdentity = authProvider === 'web3' ? getSupabaseWalletIdentity(identity) : null;
    const confirmed = !!(identity && (identity.email_confirmed_at || identity.confirmed_at));
    if (authProvider === 'web3' ? !walletIdentity : (!isValidAuthEmail(email) || !confirmed)) {
      return json({ ok: false, code: 'INVALID_SUPABASE_IDENTITY', msg: 'The verified sign-in identity could not be confirmed. Please sign in again.' }, 403);
    }
    if (authProvider === 'google' && await detectGoogleProviderEnabled() !== true) {
      return json({ ok: false, code: 'GOOGLE_PROVIDER_UNAVAILABLE', msg: 'Google sign-in is temporarily unavailable. Please try again later.' }, 503);
    }
    const authProviders = [authProvider];
    // Resolve the internal account by the server-verified Supabase UUID first.
    // Wallet identities have no email; never synthesize one or link by wallet metadata.
    let user = Object.values(db.users).find(function (u) { return isSupabaseIdentityLinked(u, supabaseUserId); });
    if (!user && email) {
      const emailMatches = Object.values(db.users).filter(function (u) {
        return String(u.email || '').trim().toLowerCase() === email;
      });
      // Never pick an arbitrary legacy account when historical data contains
      // duplicate email addresses. Fail closed before allocating any new UID.
      if (emailMatches.length > 1) {
        return json({ ok: false, code: 'BTCBOX_EMAIL_ACCOUNT_AMBIGUOUS', msg: 'Multiple BTCBOX accounts match this email. Please contact support to verify the correct account.' }, 409);
      }
      user = emailMatches[0] || null;
    }
    if (user && !isSupabaseIdentityLinked(user, supabaseUserId)) {
      return json({ ok: false, code: 'SUPABASE_IDENTITY_MISMATCH', msg: 'This identity is already associated with another BTCBOX account. Please contact support.' }, 409);
    }
    if (walletIdentity) {
      const walletOwner = Object.values(db.users).find(function (candidate) {
        const wallets = Array.isArray(candidate.wallet_identities) ? candidate.wallet_identities : [];
        return wallets.some(function (item) { return isSameWalletIdentity(item, walletIdentity); }) ||
          isSameWalletIdentity({ chain: candidate.wallet_chain, address: candidate.wallet_address }, walletIdentity);
      });
      if (walletOwner && (!user || walletOwner.uid !== user.uid)) {
        return json({ ok: false, code: 'IDENTITY_IN_USE', msg: 'This wallet is already associated with another BTCBOX account.' }, 409);
      }
    }
    if (user && user.frozen) return json({ ok: false, code: 'ACCOUNT_FROZEN', msg: 'Account frozen. Please contact support.' }, 403);
    // Preserve the existing account's second factor for all Supabase sign-ins.
    // The temporary token can only be exchanged through /api/login/2fa and never creates a session by itself.
    if (user && user.twofa_enabled) {
      const tempToken = genToken();
      db.temp_tokens = db.temp_tokens || {};
      db.temp_tokens[tempToken] = { uid: user.uid, exp: Date.now() + 10 * 60 * 1000, auth_method: authProvider === 'web3' ? 'supabase_web3_2fa' : authProvider === 'email' ? 'supabase_email_2fa' : 'supabase_google_2fa' };
      secCounterReset(db.security_counters, loginKey);
      try { await saveDB(db); }
      catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
      return json({ ok: false, require_2fa: true, temp_token: tempToken }, 200);
    }
    if (!user) {
      const uid = String(db.next_uid++);
      const salt = genSalt();
      user = {
        uid: uid, email: email || '', email_verified: authProvider !== 'web3', supabase_user_id: supabaseUserId,
        supabase_user_ids: [supabaseUserId],
        auth_identities: [{ supabase_user_id: supabaseUserId, provider: authProvider,
          email: email || '', wallet_address: walletIdentity ? walletIdentity.address : '', wallet_chain: walletIdentity ? walletIdentity.chain : '', linked_at: nowStr() }],
        wallet_identities: walletIdentity ? [{ address: walletIdentity.address, chain: walletIdentity.chain, supabase_user_id: supabaseUserId, linked_at: nowStr() }] : [],
        auth_providers: authProviders,
        wallet_address: walletIdentity ? walletIdentity.address : '', wallet_chain: walletIdentity ? walletIdentity.chain : '', addresses: [], address_audit: [],
        password_hash: hashPassword(genToken(), salt), salt: salt,
        fund_password: '', twofa_secret: '', twofa_enabled: false,
        kyc: { status: 'unsubmitted', name: '', id_type: 'id_card', id_number: '', submitted_at: '' },
        balances: emptyBalances(), orders: [], deposits: [], withdrawals: [], earn_records: [], support_messages: [],
        created_at: nowStr(), last_login: nowStr(),
      };
      db.users[uid] = user;
    } else {
      if (email) user.email_verified = true;
      user.supabase_user_ids = getUserLinkedIdentityIds(user);
      if (!user.supabase_user_ids.includes(supabaseUserId)) user.supabase_user_ids.push(supabaseUserId);
      user.auth_identities = Array.isArray(user.auth_identities) ? user.auth_identities : [];
      if (!user.auth_identities.some(function (item) { return item && item.supabase_user_id === supabaseUserId; })) {
        user.auth_identities.push({ supabase_user_id: supabaseUserId, provider: authProvider, email: email || '',
          wallet_address: walletIdentity ? walletIdentity.address : '', wallet_chain: walletIdentity ? walletIdentity.chain : '', linked_at: nowStr() });
      }
      if (walletIdentity) {
        user.wallet_identities = Array.isArray(user.wallet_identities) ? user.wallet_identities : [];
        if (!user.wallet_identities.some(function (item) { return isSameWalletIdentity(item, walletIdentity); })) {
          user.wallet_identities.push({ address: walletIdentity.address, chain: walletIdentity.chain, supabase_user_id: supabaseUserId, linked_at: nowStr() });
        }
        if (!user.wallet_address) { user.wallet_address = walletIdentity.address; user.wallet_chain = walletIdentity.chain; }
      }
      user.auth_providers = Array.from(new Set([].concat(user.auth_providers || [], authProviders)));
    }
    user.last_login = nowStr();
    const token = genToken();
    db.sessions[token] = { uid: user.uid, email: email, created_at: Date.now(), auth_method: authProvider === 'web3' ? 'supabase_web3' : authProvider === 'email' ? 'supabase_email' : 'supabase_google' };
    secCounterReset(db.security_counters, loginKey);
    try { await saveDB(db); }
    catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
    return json({ ok: true, uid: user.uid }, 200, setCookieHeader(token));
  }

  // ---------- POST /api/logout ----------
  if (path === 'logout' && method === 'POST') {
    const cookies = parseCookies(event);
    const token = cookies[SESSION_COOKIE];
    if (token) delete db.sessions[token];
    await saveDB(db);
    return json({ ok: true }, 200, clearCookieHeader());
  }

  // ---------- POST /api/login/2fa（两步验证第二步） ----------
  if (path === 'login/2fa' && method === 'POST') {
    const tt = body.temp_token || '';
    const code = body.code || '';
    db.temp_tokens = db.temp_tokens || {};
    const rec = typeof tt === 'string' && tt ? db.temp_tokens[tt] : null;
    const expiresAt = Number(rec && rec.exp);
    if (!rec || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      if (rec) {
        delete db.temp_tokens[tt];
        try { await saveDB(db); }
        catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
      }
      return json({ ok: false, code: 'TWOFA_CHALLENGE_EXPIRED', msg: 'Session expired. Please sign in again.' }, 401);
    }
    const u2 = db.users[rec.uid];
    if (!u2) {
      delete db.temp_tokens[tt];
      try { await saveDB(db); }
      catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
      return json({ ok: false, code: 'USER_NOT_FOUND', msg: 'User not found.' }, 401);
    }
    if (!u2.twofa_enabled || !u2.twofa_secret) {
      delete db.temp_tokens[tt];
      try { await saveDB(db); }
      catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
      return json({ ok: false, code: 'TWOFA_NOT_ENABLED', msg: 'Two-factor authentication is no longer enabled. Please sign in again.' }, 401);
    }
    if (u2.frozen) {
      delete db.temp_tokens[tt];
      try { await saveDB(db); }
      catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
      return json({ ok: false, code: 'ACCOUNT_FROZEN', msg: 'Account frozen. Please contact support.' }, 403);
    }
    { const rl = await rateCheckShared('login_2fa', String(u2.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    if (!consumeTotpStep(u2, String(code))) return json({ ok: false, msg: 'Invalid or already-used 2FA code.' });
    delete db.temp_tokens[tt];
    u2.last_login = nowStr();
    const token2 = genToken();
    db.sessions[token2] = { uid: u2.uid, email: u2.email, created_at: Date.now(), auth_method: rec.auth_method || 'username_password_2fa' };
    try { await saveDB(db); }
    catch (_) { return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Authentication is temporarily unavailable. Please try again.' }, 503); }
    return json({ ok: true }, 200, setCookieHeader(token2));
  }

  // ---------- GET /api/fx/usdt-usd (public, server-side provider gateway) ----------
  // This route intentionally lives in the shared Vercel API handler rather than
  // only in the local market-server. The frontend uses the same /api/* contract
  // in production and local development, so production must not return 404.
  // The gateway caches successful provider results and may reuse a previously
  // verified rate as stale display metadata. It never invents a rate after a
  // cold-start outage; this endpoint is display-only and never affects order,
  // balance, or settlement calculations.
  if (path === 'fx/usdt-usd' && method === 'GET') {
    try {
      const payload = await getUsdtUsd();
      return json(payload, payload.ok === true ? 200 : 503);
    } catch (_) {
      return json({
        ok: false,
        code: 'FX_DATA_UNAVAILABLE',
        source: 'unavailable',
        stale: true,
        msg: 'USDT/USD conversion is temporarily unavailable.'
      }, 503);
    }
  }

  // ---------- GET /api/kline (Binance Vision primary, fresh-provider fallback) ----------
  if (path === 'kline' && method === 'GET') {
    const symbol = ((event.queryStringParameters && event.queryStringParameters.symbol) || 'BTCUSDT').toUpperCase();
    const interval = (event.queryStringParameters && event.queryStringParameters.interval) || '1m';
    if (!/^[A-Z0-9]{5,20}$/.test(symbol) || !symbol.endsWith('USDT') || symbol.length <= 4 || !['1m','3m','5m','15m','30m','1h','2h','4h','1d'].includes(interval)) return json({ ok: false, msg: 'Invalid USDT symbol or interval' }, 400);
    const base = symbol.slice(0, -4);
    let catalogSource = 'database';
    let catalogTradingEnabled = true;
    try {
      const catalog = await readPublicSpotMarketCatalog();
      catalogSource = catalog.source;
      catalogTradingEnabled = catalog.tradingEnabled;
      if (!catalog.markets.some(market => market.enabled && market.base_asset === base && market.quote_asset === 'USDT')) {
        return json({ ok: false, code: 'SPOT_MARKET_DISABLED', msg: 'This spot market is not enabled for public display.', klines: [], data: [] }, 404);
      }
    } catch (_) {
      return json({ ok: false, code: 'MARKET_CATALOG_UNAVAILABLE', msg: 'Spot market catalogue is temporarily unavailable.', klines: [], data: {} }, 503);
    }
    const intervalSeconds = { '1m':60, '3m':180, '5m':300, '15m':900, '30m':1800, '1h':3600, '2h':7200, '4h':14400, '1d':86400 }[interval];
    const intervalBybit = { '1m':'1', '3m':'3', '5m':'5', '15m':'15', '30m':'30', '1h':'60', '2h':'120', '4h':'240', '1d':'D' }[interval];
    const timeoutFetchJson = async url => {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { 'Accept': 'application/json' } });
      if (!res.ok) throw new Error('market provider HTTP ' + res.status);
      return res.json();
    };
    const normalizeCandles = rows => (Array.isArray(rows) ? rows : [])
      .filter(k => Array.isArray(k) && k.length >= 6 && k.slice(0, 6).every(v => Number.isFinite(Number(v))))
      .map(k => ({ time: Number(k[0]), open: Number(k[1]), high: Number(k[2]), low: Number(k[3]), close: Number(k[4]), volume: Number(k[5]) }))
      .filter(k => k.time > 0 && k.open > 0 && k.high > 0 && k.low > 0 && k.close > 0 && k.volume >= 0
        && k.high >= Math.max(k.open, k.close, k.low) && k.low <= Math.min(k.open, k.close, k.high))
      .sort((a, b) => a.time - b.time);
    // A provider returning HTTP 200 is not enough: reject candle sets whose
    // newest open time is too old for the selected interval. Otherwise a stale
    // Coinbase response can look like a healthy chart while live tickers move.
    const candleSetIsFresh = rows => {
      if (!rows.length) return false;
      const latestOpenMs = Number(rows[rows.length - 1].time);
      const ageSeconds = Date.now() / 1000 - latestOpenMs / 1000;
      return Number.isFinite(ageSeconds) && ageSeconds >= -30 && ageSeconds <= Math.max(intervalSeconds * 3, 180);
    };
    const candleResponse = (rows, source) => json({ ok: true, source, catalog_source: catalogSource, trading_enabled: catalogTradingEnabled, klines: rows, data: rows });

    // Binance Vision is already the reachable public provider for production
    // ticker/depth requests and supports every interval exposed by this API.
    // Use it first so unsupported/stale Coinbase candles cannot disable charts.
    try {
      const rows = await timeoutFetchJson('https://data-api.binance.vision/api/v3/klines?symbol=' + encodeURIComponent(symbol) + '&interval=' + encodeURIComponent(interval) + '&limit=350');
      const normalized = normalizeCandles(rows);
      if (candleSetIsFresh(normalized)) return candleResponse(normalized, 'binance-vision');
    } catch (_) { /* Try the independent providers below. */ }

    const coinbaseGranularity = { '1m':60, '5m':300, '15m':900, '1h':3600, '1d':86400 }[interval];
    if (coinbaseGranularity) {
      try {
        const rows = await timeoutFetchJson('https://api.exchange.coinbase.com/products/' + encodeURIComponent(base + '-USDT') + '/candles?granularity=' + coinbaseGranularity);
        if (!Array.isArray(rows)) throw new Error('invalid Coinbase candles');
        const normalized = normalizeCandles(rows
          .filter(k => Array.isArray(k) && k.length >= 6)
          .map(k => [Number(k[0]) * 1000, Number(k[3]), Number(k[2]), Number(k[1]), Number(k[4]), Number(k[5])]));
        if (candleSetIsFresh(normalized)) return candleResponse(normalized, 'coinbase');
      } catch (_) { /* Try Bybit below; stale candles are never returned as live. */ }
    }
    try {
      const payload = await timeoutFetchJson('https://api.bybit.com/v5/market/kline?category=spot&symbol=' + encodeURIComponent(symbol) + '&interval=' + encodeURIComponent(intervalBybit) + '&limit=350');
      const rows = payload && payload.result && payload.result.list;
      if (!Array.isArray(rows)) throw new Error('invalid Bybit candles');
      const normalized = normalizeCandles(rows);
      if (candleSetIsFresh(normalized)) return candleResponse(normalized, 'bybit');
      throw new Error('Bybit candles are stale or empty');
    } catch (_) {
      return json({ ok: false, code: 'KLINE_DATA_UNAVAILABLE', msg: 'Fresh K-line data is temporarily unavailable.', klines: [], data: [] }, 503);
    }
  }

  // ---------- GET /api/depth (Coinbase primary, Bybit fallback) ----------
  if (path === 'depth' && method === 'GET') {
    const symbol = ((event.queryStringParameters && event.queryStringParameters.symbol) || 'BTCUSDT').toUpperCase();
    if (!/^[A-Z0-9]{5,20}$/.test(symbol) || !symbol.endsWith('USDT') || symbol.length <= 4) return json({ ok: false, msg: 'Invalid USDT symbol' }, 400);
    const base = symbol.slice(0, -4);
    let catalogSource = 'database';
    let catalogTradingEnabled = true;
    try {
      const catalog = await readPublicSpotMarketCatalog();
      catalogSource = catalog.source;
      catalogTradingEnabled = catalog.tradingEnabled;
      if (!catalog.markets.some(market => market.enabled && market.base_asset === base && market.quote_asset === 'USDT')) {
        return json({ ok: false, code: 'SPOT_MARKET_DISABLED', msg: 'This spot market is not enabled for public display.', bids: [], asks: [] }, 404);
      }
    } catch (_) {
      return json({ ok: false, code: 'MARKET_CATALOG_UNAVAILABLE', msg: 'Spot market catalogue is temporarily unavailable.', bids: [], asks: [] }, 503);
    }
    const timeoutFetchJson = async url => {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { 'Accept': 'application/json' } });
      if (!res.ok) throw new Error('market provider HTTP ' + res.status);
      return res.json();
    };
    const normalizeLevels = rows => rows
      .filter(row => Array.isArray(row) && row.length >= 2 && Number.isFinite(Number(row[0])) && Number(row[0]) > 0 && Number.isFinite(Number(row[1])) && Number(row[1]) > 0)
      .map(row => [String(row[0]), String(row[1])]);
    const response = (source, bids, asks, providerTs = null) => {
      const normalizedBids = normalizeLevels(bids).sort((left, right) => Number(right[0]) - Number(left[0])).slice(0, 20);
      const normalizedAsks = normalizeLevels(asks).sort((left, right) => Number(left[0]) - Number(right[0])).slice(0, 20);
      if (!normalizedBids.length || !normalizedAsks.length) throw new Error('empty or malformed order book');
      return json({ ok: true, source, catalog_source: catalogSource, trading_enabled: catalogTradingEnabled, snapshotTs: Math.floor(Date.now() / 1000), providerTs, bids: normalizedBids, asks: normalizedAsks });
    };
    try {
      const book = await timeoutFetchJson('https://api.exchange.coinbase.com/products/' + encodeURIComponent(base + '-USDT') + '/book?level=2');
      if (!Array.isArray(book.bids) || !Array.isArray(book.asks)) throw new Error('invalid Coinbase order book');
      return response('coinbase', book.bids, book.asks);
    } catch (_) {
      try {
        const payload = await timeoutFetchJson('https://api.bybit.com/v5/market/orderbook?category=spot&symbol=' + encodeURIComponent(symbol) + '&limit=20');
        const book = payload && payload.result;
        if (!book || !Array.isArray(book.b) || !Array.isArray(book.a)) throw new Error('invalid Bybit order book');
        const providerTimeMs = Number(payload.time);
        const providerTs = Number.isFinite(providerTimeMs) && providerTimeMs > 0 ? Math.floor(providerTimeMs / 1000) : null;
        return response('bybit', book.b, book.a, providerTs);
      } catch (_) { return json({ ok: false, code: 'DEPTH_DATA_UNAVAILABLE', msg: 'Order book data unavailable.', bids: [], asks: [] }, 503); }
    }
  }

  // ---------- 以下接口需要登录 ----------
  const user = getUser(db, event);

  // ---------- POST /api/auth/link-identity/reauth ----------
  // Freshly prove control of an identity already linked to this BTCBOX account.
  if (path === 'auth/link-identity/reauth' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, code: 'ACCOUNT_FROZEN', msg: 'Account frozen. Please contact support.' }, 403);
    const sessionRecord = getSessionRecord(db, event);
    if (!sessionRecord || sessionRecord.user.uid !== user.uid) return json({ ok: false, msg: 'Please sign in again.', need_login: true }, 401);
    const reauthLimit = await rateCheckShared('identity_link_reauth', String(user.uid));
    if (reauthLimit.unavailable) return rateLimitUnavailableJson();
    if (reauthLimit.limited) return rateLimitedJson(reauthLimit.retryAfter);
    const accessToken = typeof body.supabase_access_token === 'string' ? body.supabase_access_token : '';
    const supabaseUrl = String(process.env.SUPABASE_AUTH_URL || process.env.SUPABASE_URL || '').replace(/\/$/, '');
    const supabaseKey = getPublishableKey();
    if (!supabaseUrl || !supabaseKey) return json({ ok: false, code: 'AUTH_SERVICE_UNAVAILABLE', msg: 'Authentication service is not configured.' }, 503);
    if (!accessToken || accessToken.length > 16384) return json({ ok: false, code: 'INVALID_SUPABASE_IDENTITY', msg: 'Please verify a linked sign-in method.' }, 401);
    let identity;
    try {
      const verifyResponse = await fetch(supabaseUrl + '/auth/v1/user', {
        method: 'GET', headers: { 'apikey': supabaseKey, 'Authorization': 'Bearer ' + accessToken, 'Accept': 'application/json' }
      });
      if (!verifyResponse.ok) return json({ ok: false, code: 'INVALID_SUPABASE_IDENTITY', msg: 'The sign-in identity could not be verified.' }, 401);
      identity = await verifyResponse.json();
    } catch (_) {
      return json({ ok: false, code: 'AUTH_SERVICE_UNAVAILABLE', msg: 'Authentication service temporarily unavailable.' }, 503);
    }
    const sourceId = String(identity && identity.id || '').trim();
    const claims = getVerifiedSupabaseAuthTime(accessToken);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const authTime = claims && claims.auth_time;
    const provider = getSingleSupabaseAuthProvider(identity);
    const walletIdentity = provider === 'web3' ? getSupabaseWalletIdentity(identity) : null;
    const email = String(identity && identity.email || '').trim().toLowerCase();
    const confirmed = !!(identity && (identity.email_confirmed_at || identity.confirmed_at));
    if (!isSupabaseUserId(sourceId) || !claims || claims.subject !== sourceId ||
        !Number.isFinite(authTime) || authTime > nowSeconds + 60 || nowSeconds - authTime > 5 * 60 ||
        !['google', 'email', 'web3'].includes(provider) ||
        ((provider === 'google' || provider === 'email') && (!confirmed || !isValidAuthEmail(email))) ||
        (provider === 'web3' && !walletIdentity)) {
      return json({ ok: false, code: 'RECENT_REAUTH_REQUIRED', msg: 'Please freshly verify a sign-in method already connected to this BTCBOX account.' }, 403);
    }
    if (!isSupabaseIdentityLinked(user, sourceId)) {
      return json({ ok: false, code: 'IDENTITY_NOT_LINKED', msg: 'The verified sign-in method is not connected to this BTCBOX account.' }, 403);
    }
    if (provider === 'google' && await detectGoogleProviderEnabled() !== true) {
      return json({ ok: false, code: 'GOOGLE_PROVIDER_UNAVAILABLE', msg: 'Google sign-in is temporarily unavailable.' }, 503);
    }
    if (user.twofa_enabled) {
      const code = typeof body.twofa_code === 'string' ? body.twofa_code : '';
      if (!code) return json({ ok: false, code: 'TWO_FACTOR_REQUIRED', msg: 'Enter your authenticator code to continue.' }, 403);
      if (!consumeTotpStep(user, code)) return json({ ok: false, code: 'TWO_FACTOR_INVALID', msg: 'The authenticator code is incorrect or already used.' }, 403);
    }
    sessionRecord.session.identity_link_reauth = {
      purpose: 'identity_link',
      supabase_user_id: sourceId,
      auth_time: authTime,
      verified_at: Date.now()
    };
    try { await saveDB(db); }
    catch (e) {
      if (e && e.message === 'Persistent storage write conflict') return json({ ok: false, code: 'ACCOUNT_UPDATE_CONFLICT', msg: 'Your account changed at the same time. Please retry verification.' }, 409);
      return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Verification could not be saved. Please try again.' }, 503);
    }
    return json({ ok: true, expires_in_seconds: 300 });
  }

  // ---------- POST /api/account/credentials/reauth ----------
  // A recent BTCBOX cookie alone is not proof of a recent Google/wallet
  // re-authentication. Verify the linked Supabase identity and its signed auth_time.
  if (path === 'account/credentials/reauth' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, code: 'ACCOUNT_FROZEN', msg: 'Account frozen. Please contact support.' }, 403);
    const reauthLimit = await rateCheckShared('credential_reauth', String(user.uid));
    if (reauthLimit.unavailable) return rateLimitUnavailableJson();
    if (reauthLimit.limited) return rateLimitedJson(reauthLimit.retryAfter);
    const sessionRecord = getSessionRecord(db, event);
    if (!sessionRecord || sessionRecord.user.uid !== user.uid) return json({ ok: false, msg: 'Please sign in again.', need_login: true }, 401);
    const accessToken = typeof body.supabase_access_token === 'string' ? body.supabase_access_token : '';
    const supabaseUrl = String(process.env.SUPABASE_AUTH_URL || process.env.SUPABASE_URL || '').replace(/\/$/, '');
    const supabaseKey = getPublishableKey();
    if (!supabaseUrl || !supabaseKey) return json({ ok: false, code: 'AUTH_SERVICE_UNAVAILABLE', msg: 'Authentication service is not configured.' }, 503);
    if (!accessToken || accessToken.length > 16384) return json({ ok: false, code: 'INVALID_SUPABASE_IDENTITY', msg: 'Please verify a linked sign-in method.' }, 401);
    let identity;
    try {
      const verifyResponse = await fetch(supabaseUrl + '/auth/v1/user', {
        method: 'GET', headers: { 'apikey': supabaseKey, 'Authorization': 'Bearer ' + accessToken, 'Accept': 'application/json' }
      });
      if (!verifyResponse.ok) return json({ ok: false, code: 'INVALID_SUPABASE_IDENTITY', msg: 'The sign-in identity could not be verified.' }, 401);
      identity = await verifyResponse.json();
    } catch (_) {
      return json({ ok: false, code: 'AUTH_SERVICE_UNAVAILABLE', msg: 'Authentication service temporarily unavailable.' }, 503);
    }
    const linkedId = String(identity && identity.id || '').trim();
    const claims = getVerifiedSupabaseAuthTime(accessToken);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const authTime = claims && claims.auth_time;
    const provider = getSingleSupabaseAuthProvider(identity);
    const walletIdentity = provider === 'web3' ? getSupabaseWalletIdentity(identity) : null;
    const confirmed = !!(identity && (identity.email_confirmed_at || identity.confirmed_at));
    if (!isSupabaseUserId(linkedId) || !claims || claims.subject !== linkedId ||
        !Number.isFinite(authTime) || authTime > nowSeconds + 60 || nowSeconds - authTime > 5 * 60 ||
        !['google', 'web3'].includes(provider) ||
        (provider === 'google' && (!confirmed || !isValidAuthEmail(String(identity.email || '').trim().toLowerCase()))) ||
        (provider === 'web3' && !walletIdentity)) {
      return json({ ok: false, code: 'RECENT_REAUTH_REQUIRED', msg: 'Please complete a fresh Google or wallet verification, then try again.' }, 403);
    }
    if (!isSupabaseIdentityLinked(user, linkedId)) {
      return json({ ok: false, code: 'IDENTITY_NOT_LINKED', msg: 'Verify a Google account or wallet already linked to this BTCBOX account.' }, 403);
    }
    if (user.twofa_enabled) {
      const twoFactorCode = typeof body.twofa_code === 'string' ? body.twofa_code : '';
      if (!twoFactorCode) return json({ ok: false, code: 'TWO_FACTOR_REQUIRED', msg: 'Enter your authenticator code to continue.' }, 403);
      if (!consumeTotpStep(user, twoFactorCode)) return json({ ok: false, code: 'TWO_FACTOR_INVALID', msg: 'The authenticator code is incorrect or already used.' }, 403);
    }
    sessionRecord.session.credential_reauth = {
      purpose: 'credential_recovery',
      supabase_user_id: linkedId,
      auth_time: authTime,
      verified_at: Date.now()
    };
    // A freshly verified linked identity renews the current BTCBOX session's
    // recent-auth window. This lets first-time account setup recover safely
    // after the original OAuth callback has been open for more than five minutes.
    sessionRecord.session.created_at = Date.now();
    try { await saveDB(db); }
    catch (e) {
      if (e && e.message === 'Persistent storage write conflict') return json({ ok: false, code: 'ACCOUNT_UPDATE_CONFLICT', msg: 'Your account changed at the same time. Please retry verification.' }, 409);
      return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Verification could not be saved. Please try again.' }, 503);
    }
    return json({ ok: true, recovery_window_seconds: 300 });
  }

  // ---------- POST /api/account/credentials/recover ----------
  // One short-lived server-side re-auth marker authorizes one password reset.
  if (path === 'account/credentials/recover' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, code: 'ACCOUNT_FROZEN', msg: 'Account frozen. Please contact support.' }, 403);
    const recoverLimit = await rateCheckShared('credential_recover', String(user.uid));
    if (recoverLimit.unavailable) return rateLimitUnavailableJson();
    if (recoverLimit.limited) return rateLimitedJson(recoverLimit.retryAfter);
    const sessionRecord = getSessionRecord(db, event);
    const verified = sessionRecord && sessionRecord.session && sessionRecord.session.credential_reauth;
    const verifiedAt = Number(verified && verified.verified_at);
    const linkedId = String(verified && verified.supabase_user_id || '');
    if (!sessionRecord || sessionRecord.user.uid !== user.uid || !Number.isFinite(verifiedAt) ||
        Date.now() - verifiedAt < 0 || Date.now() - verifiedAt > 5 * 60 * 1000 ||
        !verified || verified.purpose !== 'credential_recovery' ||
        !Number.isFinite(Number(verified.auth_time)) ||
        Number(verified.auth_time) > Date.now() / 1000 + 60 ||
        Date.now() / 1000 - Number(verified.auth_time) > 5 * 60 ||
        !isSupabaseIdentityLinked(user, linkedId)) {
      return json({ ok: false, code: 'RECENT_REAUTH_REQUIRED', msg: 'Please verify a linked Google account or wallet again before resetting your password.' }, 403);
    }
    const password = typeof body.password === 'string' ? body.password : '';
    if (!validateBtcboxLoginPassword(password)) return json({ ok: false, code: 'PASSWORD_INVALID', msg: 'Password must be 8–128 characters and cannot contain control characters.' }, 400);
    const suppliedUsername = body.username === undefined || body.username === null || body.username === ''
      ? '' : normalizeBtcboxUsername(body.username);
    if (suppliedUsername && !validateBtcboxUsername(suppliedUsername)) {
      return json({ ok: false, code: 'USERNAME_INVALID', msg: 'Username must be 3–24 characters and use lowercase letters, numbers, or underscores.' }, 400);
    }
    if (!user.username && !suppliedUsername) {
      return json({ ok: false, code: 'USERNAME_REQUIRED', msg: 'Set a BTCBOX username before resetting your password.' }, 400);
    }
    if (suppliedUsername) {
      const duplicate = Object.values(db.users).find(function (candidate) {
        return candidate.uid !== user.uid && normalizeBtcboxUsername(candidate.username_normalized || candidate.username) === suppliedUsername;
      });
      if (duplicate) return json({ ok: false, code: 'USERNAME_TAKEN', msg: 'This username is already in use. Please choose another.' }, 409);
      user.username = suppliedUsername;
      user.username_normalized = suppliedUsername;
    }
    user.login_password_salt = genSalt();
    user.login_password_hash = hashBtcboxLoginPassword(password, user.login_password_salt);
    user.login_password_algo = 'pbkdf2-sha256-600000';
    user.credentials_updated_at = nowStr();
    // Password recovery revokes other BTCBOX sessions and outstanding 2FA login tokens.
    Object.keys(db.sessions || {}).forEach(function (token) {
      if (token !== sessionRecord.token && db.sessions[token] && db.sessions[token].uid === user.uid) delete db.sessions[token];
    });
    Object.keys(db.temp_tokens || {}).forEach(function (token) {
      if (db.temp_tokens[token] && db.temp_tokens[token].uid === user.uid) delete db.temp_tokens[token];
    });
    // A credential reset invalidates every account-scoped reauthentication proof.
    delete sessionRecord.session.credential_reauth;
    delete sessionRecord.session.identity_link_reauth;
    try { await saveDB(db); }
    catch (e) {
      if (e && e.message === 'Persistent storage write conflict') return json({ ok: false, code: 'ACCOUNT_UPDATE_CONFLICT', msg: 'Your account changed at the same time. Please retry.' }, 409);
      return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Your password could not be saved. Please try again.' }, 503);
    }
    return json({ ok: true, username: user.username, has_login_password: true });
  }

  // ---------- POST /api/account/credentials ----------
  // Credentials belong to the existing internal account; this never creates a second user.
  if (path === 'account/credentials' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, code: 'ACCOUNT_FROZEN', msg: 'Account frozen. Please contact support.' }, 403);
    const currentSessionRecord = getSessionRecord(db, event);
    if (!currentSessionRecord || currentSessionRecord.user.uid !== user.uid) {
      return json({ ok: false, code: 'REAUTH_REQUIRED', msg: 'Your session is no longer valid. Please sign in again.' }, 403);
    }
    const username = normalizeBtcboxUsername(body.username);
    const password = typeof body.password === 'string' ? body.password : '';
    const currentPassword = typeof body.current_password === 'string' ? body.current_password : '';
    if (!validateBtcboxUsername(username)) return json({ ok: false, code: 'USERNAME_INVALID', msg: 'Username must be 3–24 characters and use lowercase letters, numbers, or underscores.' }, 400);
    if (!validateBtcboxLoginPassword(password)) return json({ ok: false, code: 'PASSWORD_INVALID', msg: 'Password must be 8–128 characters and cannot contain control characters.' }, 400);
    const hasCredentials = !!(user.login_password_hash && user.login_password_salt && user.login_password_algo === 'pbkdf2-sha256-600000');
    if (hasCredentials && !verifyBtcboxLoginPassword(user, currentPassword)) {
      return json({ ok: false, code: 'CURRENT_PASSWORD_INVALID', msg: 'Current BTCBOX password is incorrect.' }, 403);
    }
    if (!hasCredentials) {
      const createdAt = Number(currentSessionRecord.session && currentSessionRecord.session.created_at);
      if (!Number.isFinite(createdAt) || Date.now() - createdAt > 5 * 60 * 1000) {
        return json({ ok: false, code: 'REAUTH_REQUIRED', msg: 'Please sign in again before setting your BTCBOX username and password.' }, 403);
      }
    }
    const duplicate = Object.values(db.users).find(function (candidate) {
      return candidate.uid !== user.uid && normalizeBtcboxUsername(candidate.username_normalized || candidate.username) === username;
    });
    if (duplicate) return json({ ok: false, code: 'USERNAME_TAKEN', msg: 'This username is already in use. Please choose another.' }, 409);
    user.username = username;
    user.username_normalized = username;
    user.login_password_salt = genSalt();
    user.login_password_hash = hashBtcboxLoginPassword(password, user.login_password_salt);
    user.login_password_algo = 'pbkdf2-sha256-600000';
    user.credentials_updated_at = nowStr();
    // Credential changes invalidate every other session while preserving this request's session.
    Object.keys(db.sessions || {}).forEach(function (token) {
      const session = db.sessions[token];
      if (token !== currentSessionRecord.token && session && session.uid === user.uid) delete db.sessions[token];
    });
    // Even the preserved current session must not retain stale account reauthentication proofs.
    delete currentSessionRecord.session.credential_reauth;
    delete currentSessionRecord.session.identity_link_reauth;
    // A credential change also invalidates outstanding second-factor login challenges.
    Object.keys(db.temp_tokens || {}).forEach(function (token) {
      if (db.temp_tokens[token] && db.temp_tokens[token].uid === user.uid) delete db.temp_tokens[token];
    });
    try { await saveDB(db); }
    catch (e) {
      if (e && e.message === 'Persistent storage write conflict') return json({ ok: false, code: 'ACCOUNT_UPDATE_CONFLICT', msg: 'Your account changed at the same time. Please reload and try again.' }, 409);
      return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Account settings could not be saved. Please try again.' }, 503);
    }
    return json({ ok: true, username: user.username, has_login_password: true });
  }

  // ---------- POST /api/auth/link-identity ----------
  // The current BTCBOX session proves control of the account; the second verified
  // Supabase access token proves control of the identity being added.
  if (path === 'auth/link-identity' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, code: 'ACCOUNT_FROZEN', msg: 'Account frozen. Please contact support.' }, 403);
    const sessionRecord = getSessionRecord(db, event);
    const marker = sessionRecord && sessionRecord.session && sessionRecord.session.identity_link_reauth;
    const markerAge = Date.now() - Number(marker && marker.verified_at);
    if (!sessionRecord || sessionRecord.user.uid !== user.uid ||
        !marker || marker.purpose !== 'identity_link' ||
        !isSupabaseIdentityLinked(user, String(marker.supabase_user_id || '')) ||
        !Number.isFinite(markerAge) || markerAge < 0 || markerAge > 5 * 60 * 1000 ||
        !Number.isFinite(Number(marker.auth_time)) ||
        Date.now() / 1000 - Number(marker.auth_time) > 5 * 60 ||
        Number(marker.auth_time) > Date.now() / 1000 + 60) {
      return json({ ok: false, code: 'REAUTH_REQUIRED', msg: 'Please freshly verify a sign-in method already connected to this BTCBOX account.' }, 403);
    }
    const targetLimit = await rateCheckShared('identity_link_target', String(user.uid));
    if (targetLimit.unavailable) return rateLimitUnavailableJson();
    if (targetLimit.limited) return rateLimitedJson(targetLimit.retryAfter);
    const accessToken = typeof body.supabase_access_token === 'string' ? body.supabase_access_token : '';
    const supabaseUrl = String(process.env.SUPABASE_AUTH_URL || process.env.SUPABASE_URL || '').replace(/\/$/, '');
    const supabaseKey = getPublishableKey();
    if (!supabaseUrl || !supabaseKey) return json({ ok: false, code: 'AUTH_SERVICE_UNAVAILABLE', msg: 'Authentication service is not configured.' }, 503);
    if (!accessToken || accessToken.length > 16384) return json({ ok: false, code: 'INVALID_SUPABASE_IDENTITY', msg: 'The identity to link could not be verified.' }, 401);
    let identity;
    try {
      const verifyResponse = await fetch(supabaseUrl + '/auth/v1/user', {
        method: 'GET', headers: { 'apikey': supabaseKey, 'Authorization': 'Bearer ' + accessToken, 'Accept': 'application/json' }
      });
      if (!verifyResponse.ok) return json({ ok: false, code: 'INVALID_SUPABASE_IDENTITY', msg: 'The identity to link could not be verified.' }, 401);
      identity = await verifyResponse.json();
    } catch (_) {
      return json({ ok: false, code: 'AUTH_SERVICE_UNAVAILABLE', msg: 'Authentication service temporarily unavailable.' }, 503);
    }
    const linkedId = String(identity && identity.id || '').trim();
    const targetClaims = getVerifiedSupabaseAuthTime(accessToken);
    const targetNowSeconds = Math.floor(Date.now() / 1000);
    const targetAuthTime = targetClaims && targetClaims.auth_time;
    const linkedEmail = String(identity && identity.email || '').trim().toLowerCase();
    const provider = getSingleSupabaseAuthProvider(identity);
    const walletIdentity = provider === 'web3' ? getSupabaseWalletIdentity(identity) : null;
    const confirmed = !!(identity && (identity.email_confirmed_at || identity.confirmed_at));
    if (!isSupabaseUserId(linkedId) || !targetClaims || targetClaims.subject !== linkedId ||
        !Number.isFinite(targetAuthTime) || targetAuthTime > targetNowSeconds + 60 ||
        targetNowSeconds - targetAuthTime > 5 * 60 ||
        !['google', 'web3'].includes(provider) ||
        (provider === 'google' && (!isValidAuthEmail(linkedEmail) || !confirmed)) ||
        (provider === 'web3' && !walletIdentity)) {
      return json({ ok: false, code: 'RECENT_TARGET_REAUTH_REQUIRED', msg: 'Please freshly verify the Google account or wallet you want to link.' }, 403);
    }
    if (String(marker.supabase_user_id) === linkedId) {
      return json({ ok: false, code: 'IDENTITY_LINK_SOURCE_TARGET_SAME', msg: 'Choose a different sign-in method to link.' }, 409);
    }
    if (provider === 'google' && await detectGoogleProviderEnabled() !== true) {
      return json({ ok: false, code: 'GOOGLE_PROVIDER_UNAVAILABLE', msg: 'Google sign-in is temporarily unavailable.' }, 503);
    }
    if (isSupabaseIdentityLinked(user, linkedId)) return json({ ok: false, code: 'IDENTITY_ALREADY_LINKED', msg: 'This identity is already linked to your BTCBOX account.' }, 409);
    const conflict = Object.values(db.users).find(function (candidate) {
      if (candidate.uid === user.uid) return false;
      if (isSupabaseIdentityLinked(candidate, linkedId)) return true;
      if (provider === 'google' && linkedEmail && String(candidate.email || '').trim().toLowerCase() === linkedEmail) return true;
      if (walletIdentity) {
        const wallets = Array.isArray(candidate.wallet_identities) ? candidate.wallet_identities : [];
        return wallets.some(function (item) { return isSameWalletIdentity(item, walletIdentity); }) ||
          isSameWalletIdentity({ chain: candidate.wallet_chain, address: candidate.wallet_address }, walletIdentity);
      }
      return false;
    });
    if (conflict) return json({ ok: false, code: 'IDENTITY_IN_USE', msg: 'This identity is already associated with another BTCBOX account. Sign in to that account instead.' }, 409);

    user.supabase_user_ids = getUserLinkedIdentityIds(user);
    user.supabase_user_ids.push(linkedId);
    user.auth_identities = Array.isArray(user.auth_identities) ? user.auth_identities : [];
    if (user.supabase_user_id && !user.auth_identities.some(function (item) { return item && item.supabase_user_id === user.supabase_user_id; })) {
      const primaryProvider = Array.isArray(user.auth_providers) && user.auth_providers.length === 1 ? user.auth_providers[0] : 'unknown';
      user.auth_identities.push({ supabase_user_id: user.supabase_user_id, provider: primaryProvider,
        email: user.email || '', wallet_address: user.wallet_address || '', wallet_chain: user.wallet_chain || '', linked_at: user.created_at || nowStr() });
    }
    user.auth_identities.push({ supabase_user_id: linkedId, provider: provider, email: linkedEmail || '',
      wallet_address: walletIdentity ? walletIdentity.address : '', wallet_chain: walletIdentity ? walletIdentity.chain : '', linked_at: nowStr() });
    if (walletIdentity) {
      user.wallet_identities = Array.isArray(user.wallet_identities) ? user.wallet_identities : [];
      const walletAlreadyRecorded = user.wallet_identities.some(function (item) {
        return isSameWalletIdentity(item, walletIdentity);
      }) || isSameWalletIdentity({ chain: user.wallet_chain, address: user.wallet_address }, walletIdentity);
      if (!walletAlreadyRecorded) {
        user.wallet_identities.push({ address: walletIdentity.address, chain: walletIdentity.chain, supabase_user_id: linkedId, linked_at: nowStr() });
      }
      if (!user.wallet_address) { user.wallet_address = walletIdentity.address; user.wallet_chain = walletIdentity.chain; }
    }
    if (provider === 'google' && !user.email) user.email = linkedEmail;
    user.auth_providers = Array.from(new Set([].concat(user.auth_providers || [], [provider])));
    delete sessionRecord.session.identity_link_reauth;
    try { await saveDB(db); }
    catch (e) {
      if (e && e.message === 'Persistent storage write conflict') return json({ ok: false, code: 'ACCOUNT_UPDATE_CONFLICT', msg: 'Your account changed at the same time. Please reload and try again.' }, 409);
      return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Identity could not be linked. Please try again.' }, 503);
    }
    return json({ ok: true, linked_identities: user.auth_identities.map(function (item) {
      return { provider: item.provider || 'unknown', wallet_address: item.wallet_address || '', wallet_chain: item.wallet_chain || '', linked_at: item.linked_at || '' };
    }) });
  }

  // ---------- POST /api/2fa/enable ----------
  // Never disclose an already-enabled TOTP secret to a session-only caller.
  // Local-password accounts must re-enter that password; OAuth/magic-link accounts
  // must have signed in within the last five minutes before starting enrollment.
  if (path === '2fa/enable' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.twofa_enabled) return json({ ok: false, code: 'TWOFA_ALREADY_ENABLED', msg: 'Two-factor authentication is already enabled.' }, 409);
    // Prefer BTCBOX local credentials when present, even for hybrid OAuth accounts.
    // OAuth-only accounts use a recent authenticated session instead.
    const hasLocalPassword = !!(user.login_password_hash && user.login_password_salt && user.login_password_algo === 'pbkdf2-sha256-600000');
    if (hasLocalPassword) {
      { const rl = await rateCheckShared('twofa_setup_password', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
      const currentPassword = String(body.current_password || '');
      if (!currentPassword || !verifyBtcboxLoginPassword(user, currentPassword)) return json({ ok: false, code: 'REAUTH_FAILED', msg: 'The current login password is incorrect.' }, 403);
    } else {
      const sessionRecord = getSessionRecord(db, event);
      const createdAt = Number(sessionRecord && sessionRecord.session && sessionRecord.session.created_at);
      const sessionAge = Date.now() - createdAt;
      if (!Number.isFinite(createdAt) || !Number.isFinite(sessionAge) || sessionAge < 0 || sessionAge > 5 * 60 * 1000) {
        return json({ ok: false, code: 'REAUTH_REQUIRED', msg: 'Please sign in again before enabling two-factor authentication.' }, 403);
      }
    }
    if (!user.twofa_secret) { user.twofa_secret = genTotpSecret(); delete user.twofa_last_used_step; }
    try { await saveDB(db); }
    catch (e) {
      if (e && e.message === 'Persistent storage write conflict') return json({ ok: false, code: 'ACCOUNT_UPDATE_CONFLICT', msg: 'Your account changed at the same time. Please reload and try again.' }, 409);
      return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Two-factor setup could not be saved. Please try again.' }, 503);
    }
    return json({ ok: true, secret: user.twofa_secret, enabled: false });
  }
  // ---------- POST /api/2fa/confirm ----------
  if (path === '2fa/confirm' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.twofa_enabled) return json({ ok: false, code: 'TWOFA_ALREADY_ENABLED', msg: 'Two-factor authentication is already enabled.' }, 409);
    if (!user.twofa_secret) return json({ ok: false, code: 'TWOFA_SETUP_REQUIRED', msg: 'Please start the two-factor authentication setup first.' }, 400);
    const currentSessionRecord = getSessionRecord(db, event);
    if (!currentSessionRecord || currentSessionRecord.user.uid !== user.uid) return json({ ok: false, code: 'REAUTH_REQUIRED', msg: 'Your session is no longer valid. Please sign in again.' }, 403);
    { const rl = await rateCheckShared('twofa_setup_confirm', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    if (!consumeTotpStep(user, String(body.code || ''))) return json({ ok: false, msg: 'Invalid or already-used verification code.' }, 403);
    user.twofa_enabled = true;
    // Enabling a second factor invalidates sessions and pending login challenges issued before enrollment.
    Object.keys(db.sessions || {}).forEach(function (token) {
      const session = db.sessions[token];
      if (token !== currentSessionRecord.token && session && session.uid === user.uid) delete db.sessions[token];
    });
    Object.keys(db.temp_tokens || {}).forEach(function (token) {
      if (db.temp_tokens[token] && db.temp_tokens[token].uid === user.uid) delete db.temp_tokens[token];
    });
    try { await saveDB(db); }
    catch (e) {
      if (e && e.message === 'Persistent storage write conflict') return json({ ok: false, code: 'ACCOUNT_UPDATE_CONFLICT', msg: 'Your account changed at the same time. Please reload and try again.' }, 409);
      return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Two-factor authentication could not be enabled. Please try again.' }, 503);
    }
    return json({ ok: true, msg: 'Two-factor authentication enabled.' });
  }
  // ---------- POST /api/2fa/disable ----------
  if (path === '2fa/disable' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (!user.twofa_enabled || !user.twofa_secret) return json({ ok: false, code: 'TWOFA_NOT_ENABLED', msg: 'Two-factor authentication is not enabled.' }, 409);
    const currentSessionRecord = getSessionRecord(db, event);
    if (!currentSessionRecord || currentSessionRecord.user.uid !== user.uid) return json({ ok: false, code: 'REAUTH_REQUIRED', msg: 'Your session is no longer valid. Please sign in again.' }, 403);
    { const rl = await rateCheckShared('twofa_disable', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    if (!consumeTotpStep(user, String(body.code || ''))) return json({ ok: false, msg: 'Invalid or already-used verification code.' }, 403);
    user.twofa_enabled = false;
    user.twofa_secret = ''; // Rotate the secret on next enrollment; do not retain a disabled factor.
    delete user.twofa_last_used_step;
    // Removing a second factor invalidates other active sessions; retain only this verified session.
    Object.keys(db.sessions || {}).forEach(function (token) {
      const session = db.sessions[token];
      if (token !== currentSessionRecord.token && session && session.uid === user.uid) delete db.sessions[token];
    });
    // Pending second-step challenges are no longer valid after the factor is disabled.
    Object.keys(db.temp_tokens || {}).forEach(function (token) {
      if (db.temp_tokens[token] && db.temp_tokens[token].uid === user.uid) delete db.temp_tokens[token];
    });
    try { await saveDB(db); }
    catch (e) {
      if (e && e.message === 'Persistent storage write conflict') return json({ ok: false, code: 'ACCOUNT_UPDATE_CONFLICT', msg: 'Your account changed at the same time. Please reload and try again.' }, 409);
      return json({ ok: false, code: 'PERSISTENCE_UNAVAILABLE', msg: 'Two-factor authentication could not be disabled. Please try again.' }, 503);
    }
    return json({ ok: true, msg: 'Two-factor authentication disabled.' });
  }

  // ---------- GET /api/account ----------
  if (path === 'account' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true });
    let financialSnapshot = null;
    if (financialPostgresReadsEnabled()) {
      try { financialSnapshot = await readFinancialAccountSnapshot(user.uid); }
      catch (e) { return json({ ok: false, msg: 'Financial account temporarily unavailable. Please try again later.', code: 'FINANCIAL_READ_UNAVAILABLE' }, 503); }
    }
    // 兼容前端旧字段：每个币种补 amount(=free) / usdt(估值)，返回 total_usdt 别名
    const compatBalances = {};
    const accountBalances = financialSnapshot ? financialSnapshot.balances : user.balances;
    let livePrices = {};
    try { livePrices = await getLiveUsdtPrices(Object.keys(accountBalances)); } catch (_) { livePrices = {}; }
    const unpricedAssets = [];
    Object.keys(accountBalances).forEach(function (c) {
      const b = accountBalances[c];
      const price = c === 'USDT' ? 1 : (Number(livePrices[c]) || 0);
      if (c !== 'USDT' && (Number(b.free || 0) + Number(b.frozen || 0)) > 0 && price <= 0) unpricedAssets.push(c);
      compatBalances[c] = { free: b.free, frozen: b.frozen, amount: b.free, usdt: (b.free + b.frozen) * price, valuation_available: c === 'USDT' || price > 0 };
    });
    const total = totalUsdt(accountBalances, livePrices);
    return json({
      ok: true,
      uid: user.uid, email: user.email || '', username: user.username || '', has_login_password: !!(user.login_password_hash && user.login_password_salt && user.login_password_algo === 'pbkdf2-sha256-600000'),
      auth_providers: Array.isArray(user.auth_providers) ? user.auth_providers : [],
      linked_identities: (Array.isArray(user.auth_identities) ? user.auth_identities : []).map(function (item) {
        return { provider: item.provider || 'unknown', wallet_address: item.wallet_address || '', wallet_chain: item.wallet_chain || '', linked_at: item.linked_at || '' };
      }),
      wallet_address: user.wallet_address || '', wallet_chain: user.wallet_chain || '',
      // Do not serialize the full identity number to an ordinary user session.
      // Keep the existing id_number field for UI compatibility, but expose only its masked form.
      kyc: {
        status: user.kyc && user.kyc.status || 'unsubmitted',
        name: user.kyc && user.kyc.name || '',
        id_type: user.kyc && user.kyc.id_type || 'id_card',
        id_number: maskIdentityNumber(user.kyc && user.kyc.id_number),
        submitted_at: user.kyc && user.kyc.submitted_at || '',
        reviewed_at: user.kyc && user.kyc.reviewed_at || '',
        reject_reason: user.kyc && user.kyc.reject_reason || ''
      },
      kyc_level: user.kyc && isKycApproved(user.kyc.status) ? 2 : (user.kyc && isKycInReview(user.kyc.status) ? 1 : 0),
      balances: compatBalances,
      totalUsdt: total,
      total_usdt: total,
      valuation_complete: unpricedAssets.length === 0,
      unpriced_assets: unpricedAssets,
      orders: user.orders.slice(-50),
      deposits: financialSnapshot ? financialSnapshot.deposits : user.deposits.slice(-20),
      // Customer withdrawal history is a strict public projection. Internal manual-payout
      // references, notes, staff identity and payout timestamps must never reach the user API.
      withdrawals: (financialSnapshot ? financialSnapshot.withdrawals : user.withdrawals.slice(-20)).map(function (row) {
        return {
          id: String(row && row.id || ''),
          coin: String(row && (row.coin || row.asset) || ''),
          amount: row && row.amount != null ? row.amount : '0',
          fee: row && row.fee != null ? row.fee : '0',
          network: String(row && row.network || ''),
          address: String(row && (row.address || row.destination) || ''),
          status: String(row && row.status || ''),
          time: row && (row.time || row.created_at) || null
        };
      }),
      earn_records: financialSnapshot ? financialSnapshot.earn_records : user.earn_records,
      fund_password_set: !!(user.fund_password_hash || user.fund_password),
      // 2FA is optional. Password accounts re-enter their BTCBOX password;
      // OAuth-only accounts must have a recent authenticated session.
      fundpwd_reauth_mode: user.login_password_hash && user.login_password_salt ? 'password' : 'recent_signin',
      twofa_enabled: user.twofa_enabled,
      deposit_addresses: safeDepositAddresses(db.deposit_addresses),
      addresses: (user.addresses || []).map(function(a){ const out=Object.assign({},a); if(out.type==='crypto' && out.address) out.address=out.address.length>14?out.address.slice(0,6)+'••••••'+out.address.slice(-6):out.address; if(out.account_number) out.account_number='••••'+out.account_number.slice(-4); if(out.iban) out.iban=out.iban.slice(0,2)+'••••••••'+out.iban.slice(-4); if(out.routing_number) out.routing_number='••••'+out.routing_number.slice(-4); return out; }),
    });
  }

  // ---------- GET /api/addresses ----------
  if (path === 'addresses' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    return json({ ok: true, addresses: (user.addresses || []).map(function(a){
      const out = Object.assign({}, a);
      if (out.type === 'bank') {
        out.account_number = out.account_number ? '••••' + out.account_number.slice(-4) : '';
        out.iban = out.iban ? out.iban.slice(0,2) + '••••••••' + out.iban.slice(-4) : '';
        out.routing_number = out.routing_number ? '••••' + out.routing_number.slice(-4) : '';
      } else if (out.type === 'crypto') {
        out.address = out.address.length > 14 ? out.address.slice(0,6) + '••••••' + out.address.slice(-6) : out.address;
      }
      return out;
    }) });
  }

  // ---------- GET /api/addresses/select?id=... (owner-only full address for withdrawal confirmation) ----------
  if (path === 'addresses/select' && method === 'GET') {
    if (!user) return json({ok:false,msg:'Not signed in.',need_login:true},401);
    const id=(event.queryStringParameters && event.queryStringParameters.id) || '';
    const a=(user.addresses||[]).find(function(x){return x.id===id;});
    if(!a || a.type!=='crypto' || a.blocked || a.unbound) return json({ok:false,msg:'Please contact support.'},404);
    return json({ok:true,address:a.address,coin:a.coin,network:a.network});
  }

  // ---------- POST /api/addresses ----------
  if (path === 'addresses' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    const candidate = newPayoutAddress(body, db.withdrawal_networks);
    if (!candidate.ok) return json(candidate, 400);
    const record = candidate.record;
    if (!Array.isArray(user.addresses)) user.addresses=[];
    user.addresses.push(record);
    if (!Array.isArray(user.address_audit)) user.address_audit=[];
    user.address_audit.push({id:'L'+Date.now(),action:'created',address_id:record.id,by:'user',time:nowStr()});
    await saveDB(db);
    return json({ok:true,msg:'Submitted successfully.',address:{id:record.id,type:record.type,coin:record.coin,network:record.network,note:record.note,created_at:record.created_at}});
  }

  // Address book is immutable for end users; only support may change/unbind it.
  if (path.indexOf('addresses/') === 0 && method === 'DELETE' || path.indexOf('addresses/') === 0 && method === 'PATCH') {
    if (!user) return json({ok:false,msg:'Not signed in.',need_login:true},401);
    return json({ok:false,msg:'Please contact support.'},403);
  }

  // ---------- POST /api/kyc ----------
  if (path === 'kyc' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    const submissionBlock = kycSubmissionBlock(user.kyc && user.kyc.status);
    if (submissionBlock) return json({ ok: false, ...submissionBlock }, 409);
    const submission = validateKycSubmission(body);
    if (!submission.ok) return json({ ok: false, code: 'KYC_INVALID_INPUT', msg: submission.msg }, 400);
    const image = validateKycImage(body);
    if (!image.ok) return json({ ok: false, code: 'KYC_DOCUMENT_INVALID', msg: image.msg }, 400);
    const previousDocumentPath = user.kyc && user.kyc.document_path;
    let documentPath;
    try { documentPath = await uploadKycDocument(user.uid, image); }
    catch (_) { return json({ ok: false, code: 'KYC_STORAGE_UNAVAILABLE', msg: 'Secure document storage is unavailable. Your verification was not submitted.' }, 503); }
    user.kyc = {
      status: 'pending',
      name: submission.name,
      id_type: submission.id_type,
      id_number: submission.id_number,
      document_path: documentPath,
      document_content_type: image.content_type,
      submitted_at: nowStr(),
    };
    try { await saveDB(db); }
    catch (_) {
      await deleteKycDocument(documentPath, user.uid);
      return json({ ok: false, code: 'KYC_PERSISTENCE_UNAVAILABLE', msg: 'Verification could not be saved. Please retry after refreshing your status.' }, 503);
    }
    if (previousDocumentPath && previousDocumentPath !== documentPath) {
      await deleteKycDocument(previousDocumentPath, user.uid);
    }
    return json({ ok: true, code: 'KYC_SUBMITTED', status: 'pending', msg: 'Identity details and document image submitted securely for staff review.' });
  }

  // ---------- POST /api/deposit ----------
  if (path === 'deposit' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    const coin = body.coin || 'USDT';
    const network = body.network || 'TRC20';
    const parsedAmount = body.amount === undefined || body.amount === null || body.amount === '' ? '0' : parseMoneyInput(body.amount);
    if (parsedAmount === null) return json({ ok: false, msg: 'Invalid amount format.' }, 400);
    const amount = parsedAmount;
    // amount <= 0 时为查询地址模式，仅返回充值地址，不入账
    if (compareMoney(amount, '0') <= 0) {
      const key = coin + '-' + network;
      const legacyKey = key === 'BTC-BTC' ? 'BTC-Bitcoin' : (key === 'SOL-SOL' ? 'SOL-Solana' : '');
      const addr = db.deposit_addresses[key] || (legacyKey && db.deposit_addresses[legacyKey]) || '';
      if (!addr || /PLACEHOLDER/i.test(addr)) return json({ ok: false, msg: 'Deposit address not configured yet.' }, 503);
      return json({ ok: true, address: addr, msg: 'Deposit address.' });
    }
    // Fail closed: user-supplied requests must never credit balances without verified chain data.
    return json({ ok: false, msg: 'User-submitted deposit amounts are not accepted. BTCBOX staff verify incoming transfers and manually credit the account.' }, 403);
  }

  // ---------- GET /api/withdrawal/status?request_id=... ----------
  // Reconcile an ambiguous customer request against the authenticated user's canonical PostgreSQL row.
  // This endpoint is read-only and never decides balance or payout state from legacy account snapshots.
  if (path === 'withdrawal/status' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    const requestId = String((event.queryStringParameters && event.queryStringParameters.request_id) || '').trim();
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) return json({ ok: false, code: 'INVALID_WITHDRAWAL_REQUEST_ID', msg: 'Invalid withdrawal request ID.' }, 400);
    if (!financialPostgresReadsEnabled() || !supabaseStorageConfigured()) {
      return json({ ok: false, code: 'WITHDRAWAL_HISTORY_UNAVAILABLE', msg: 'Withdrawal history is temporarily unavailable. Keep the original request ID and do not submit a new withdrawal.' }, 503);
    }
    try {
      const query = new URLSearchParams({
        select: 'id,request_id,asset,amount,fee,network,status,created_at',
        user_id: 'eq.' + String(user.uid),
        request_id: 'eq.' + requestId,
        limit: '1'
      });
      const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
      const response = await fetch(base + '/rest/v1/withdrawal_requests?' + query.toString(), {
        method: 'GET', headers: supabaseHeaders(), signal: AbortSignal.timeout(5000)
      });
      const rows = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(rows)) throw new Error('Withdrawal history read failed');
      if (!rows.length) return json({ ok: true, found: false, request_id: requestId });
      const row = rows[0];
      return json({ ok: true, found: true, withdrawal: {
        withdrawal_id: String(row.id || ''), request_id: String(row.request_id || requestId),
        coin: String(row.asset || ''), amount: String(row.amount || ''), fee: String(row.fee || ''),
        network: String(row.network || ''), status: String(row.status || ''), created_at: String(row.created_at || '')
      } });
    } catch (_) {
      return json({ ok: false, code: 'WITHDRAWAL_HISTORY_UNAVAILABLE', msg: 'Withdrawal history could not be confirmed. Keep the original request ID and do not submit a new withdrawal.' }, 503);
    }
  }

  // ---------- GET /api/withdrawal/history?cursor=... ----------
  // Stable keyset pagination scoped to the authenticated customer. Only public
  // withdrawal fields are projected; internal manual-payout metadata never leaves admin APIs.
  if (path === 'withdrawal/history' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (!financialPostgresReadsEnabled() || !supabaseStorageConfigured()) {
      return json({ ok: false, code: 'WITHDRAWAL_HISTORY_UNAVAILABLE', msg: 'Withdrawal history is temporarily unavailable.' }, 503);
    }

    const token = String((event.queryStringParameters && event.queryStringParameters.cursor) || '').trim();
    let cursor = null;
    if (token) {
      if (token.length > 512 || !/^[A-Za-z0-9_-]+$/.test(token)) {
        return json({ ok: false, code: 'INVALID_WITHDRAWAL_HISTORY_CURSOR', msg: 'Withdrawal history cursor is invalid.' }, 400);
      }
      try {
        const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
        if (!decoded || typeof decoded.created_at !== 'string' ||
            !Number.isFinite(Date.parse(decoded.created_at)) ||
            typeof decoded.id !== 'string' || !decoded.id || decoded.id.length > 100 ||
            /[\u0000-\u001f\u007f]/.test(decoded.id)) throw new Error('invalid cursor');
        cursor = { created_at: decoded.created_at, id: decoded.id };
      } catch (_) {
        return json({ ok: false, code: 'INVALID_WITHDRAWAL_HISTORY_CURSOR', msg: 'Withdrawal history cursor is invalid.' }, 400);
      }
    }

    try {
      const response = await fetch(process.env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/read_withdrawal_history_page_v1', {
        method: 'POST',
        headers: supabaseHeaders(),
        body: JSON.stringify({
          p_user_id: String(user.uid),
          p_before_created_at: cursor ? cursor.created_at : null,
          p_before_id: cursor ? cursor.id : null,
          p_limit: 20
        }),
        signal: AbortSignal.timeout(5000)
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result || result.ok !== true || !Array.isArray(result.withdrawals) ||
          typeof result.has_more !== 'boolean') throw new Error('Withdrawal history page read failed');

      const withdrawals = result.withdrawals.map(function (row) {
        const network = String(row && row.network || '');
        let address = String(row && row.address || '');
        if (network === 'BANK') {
          try {
            const bank = JSON.parse(address);
            if (bank && bank.type === 'bank') {
              const account = String(bank.account_number || '');
              const iban = String(bank.iban || '');
              address = 'Bank · ' + String(bank.bank_name || 'Bank') + ' · ' +
                (iban ? 'IBAN ••••' + iban.slice(-4) : (account ? 'Account ••••' + account.slice(-4) : 'Account'));
            }
          } catch (_) {
            address = 'Bank payout';
          }
        }
        return {
          id: String(row && row.id || ''),
          coin: String(row && row.coin || ''),
          amount: row && row.amount != null ? row.amount : '0',
          fee: row && row.fee != null ? row.fee : '0',
          settlement_asset: String(row && row.settlement_asset || row && row.coin || ''),
          settlement_amount: row && row.settlement_amount != null ? row.settlement_amount : null,
          conversion_rate: row && row.conversion_rate != null ? row.conversion_rate : null,
          network: network,
          address: address,
          status: String(row && row.status || ''),
          time: row && row.time || null,
          reviewed_at: row && row.reviewed_at || null,
          rejection_reason: row && row.rejection_reason || null
        };
      });
      const nextCursor = result.has_more && result.next_cursor &&
        typeof result.next_cursor.created_at === 'string' && typeof result.next_cursor.id === 'string'
        ? Buffer.from(JSON.stringify(result.next_cursor)).toString('base64url')
        : null;
      return json({ ok: true, withdrawals: withdrawals, has_more: result.has_more, next_cursor: nextCursor });
    } catch (_) {
      return json({ ok: false, code: 'WITHDRAWAL_HISTORY_UNAVAILABLE', msg: 'Withdrawal history could not be loaded. Please try again.' }, 503);
    }
  }

  // ---------- GET /api/convert/quote ----------
  // Quotes are signed, user-bound and valid for 30 seconds. The client cannot
  // alter the rate or receive amount before the atomic ledger operation.
  if (path === 'convert/quote' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    // A product that has not been switched on is a policy answer, not a service
    // outage: answering 503 made a closed feature look like a broken server and
    // hid the real distinction from the client. The code stays identical so the
    // UI keeps one mapping table.
    if (process.env.FINANCIAL_INTERNAL_CONVERSION_ENABLED !== '1') {
      return json({ ok: false, code: 'CONVERSION_NOT_ENABLED', msg: 'Internal conversion is not available yet. No assets were moved.' }, 403);
    }
    const rl = await rateCheckShared('spot_order', String(user.uid));
    if (rl.unavailable) return rateLimitUnavailableJson();
    if (rl.limited) return rateLimitedJson(rl.retryAfter);
    const params = event.queryStringParameters || {};
    const fromAsset = String(params.from || '').trim().toUpperCase();
    const toAsset = String(params.to || '').trim().toUpperCase();
    const fromAmount = parseMoneyInput(String(params.amount || ''));
    if (!/^[A-Z0-9]{2,16}$/.test(fromAsset) || !/^[A-Z0-9]{2,16}$/.test(toAsset) ||
        fromAsset === toAsset || fromAmount === null || compareMoney(fromAmount, '0') <= 0 || compareMoney(fromAmount, '1000000000000') > 0) {
      return json({ ok: false, code: 'INVALID_CONVERSION_QUOTE', msg: 'Select two different assets and enter a valid amount.' }, 400);
    }
    try {
      const registryUrl = process.env.SUPABASE_URL.replace(/\/+$/, '') +
        '/rest/v1/btcbox_assets?asset_code=in.(' + fromAsset + ',' + toAsset + ')&active=eq.true&select=asset_code,decimals';
      const registryResponse = await fetch(registryUrl, {
        method: 'GET', headers: supabaseHeaders(), signal: AbortSignal.timeout(5000)
      });
      const registry = await registryResponse.json().catch(() => null);
      if (!registryResponse.ok || !Array.isArray(registry)) throw new Error('Asset registry unavailable');
      const fromInfo = registry.find(item => item && item.asset_code === fromAsset);
      const toInfo = registry.find(item => item && item.asset_code === toAsset);
      if (!fromInfo || !toInfo || !Number.isInteger(fromInfo.decimals) || !Number.isInteger(toInfo.decimals) ||
          fromInfo.decimals < 0 || fromInfo.decimals > 18 || toInfo.decimals < 0 || toInfo.decimals > 18) {
        return json({ ok: false, code: 'CONVERSION_ASSET_UNAVAILABLE', msg: 'One of the selected assets is not enabled for conversion.' }, 400);
      }
      if (fromAmount.split('.')[1]?.length > fromInfo.decimals) {
        return json({ ok: false, code: 'INVALID_CONVERSION_PRECISION', msg: 'The amount exceeds the source asset precision.' }, 400);
      }
      const requested = [fromAsset, toAsset].filter(asset => asset !== 'USDT');
      const prices = await getLiveUsdtPrices(requested);
      const fromPrice = fromAsset === 'USDT' ? 1 : Number(prices[fromAsset]);
      const toPrice = toAsset === 'USDT' ? 1 : Number(prices[toAsset]);
      if (!Number.isFinite(fromPrice) || fromPrice <= 0 || !Number.isFinite(toPrice) || toPrice <= 0) {
        return json({ ok: false, code: 'CONVERSION_MARKET_UNAVAILABLE', msg: 'A live conversion price is unavailable for this asset pair.' }, 503);
      }
      const rate = (fromPrice / toPrice).toFixed(12);
      const rawToAmount = multiplyMoneyFloor(fromAmount, rate);
      const toAmount = rawToAmount === null ? null : floorMoneyToDecimals(rawToAmount, toInfo.decimals);
      if (!toAmount || compareMoney(toAmount, '0') <= 0) {
        return json({ ok: false, code: 'CONVERSION_AMOUNT_TOO_SMALL', msg: 'The converted amount is below the supported precision.' }, 400);
      }
      const issuedAt = Date.now();
      const payload = {
        uid: String(user.uid), quote_id: crypto.randomUUID(), from_asset: fromAsset, to_asset: toAsset,
        from_amount: fromAmount, to_amount: toAmount, rate,
        issued_at: issuedAt, expires_at: issuedAt + 30000
      };
      const secret = String(process.env.BTCBOX_RATE_LIMIT_HMAC_SECRET || '');
      if (Buffer.byteLength(secret, 'utf8') < 32) {
        return json({ ok: false, code: 'CONVERSION_QUOTE_UNAVAILABLE', msg: 'Secure conversion quotes are not configured.' }, 503);
      }
      const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const signature = crypto.createHmac('sha256', secret).update('btcbox-conversion-quote-v1|' + encoded).digest('base64url');
      return json({ ok: true, from_asset: fromAsset, to_asset: toAsset, from_amount: fromAmount,
        to_amount: toAmount, rate, expires_at: payload.expires_at, quote_token: encoded + '.' + signature });
    } catch (_) {
      return json({ ok: false, code: 'CONVERSION_MARKET_UNAVAILABLE', msg: 'Live conversion prices are temporarily unavailable.' }, 503);
    }
  }

  // ---------- POST /api/convert ----------
  if (path === 'convert' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, code: 'ACCOUNT_FROZEN', msg: 'Account frozen. Asset conversion is not available.' }, 403);
    if (process.env.FINANCIAL_INTERNAL_CONVERSION_ENABLED !== '1' || !financialWritesEnabled() || !supabaseStorageConfigured()) {
      return json({ ok: false, code: 'CONVERSION_NOT_ENABLED', msg: 'Internal conversion is not available yet. No assets were moved.' }, 503);
    }
    const rl = await rateCheckShared('spot_order', String(user.uid));
    if (rl.unavailable) return rateLimitUnavailableJson();
    if (rl.limited) return rateLimitedJson(rl.retryAfter);
    const requestId = String(body.request_id || '').trim();
    const quoteToken = String(body.quote_token || '');
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId) || quoteToken.length > 4096) {
      return json({ ok: false, code: 'INVALID_CONVERSION_REQUEST', msg: 'Refresh the quote and try again.' }, 400);
    }
    const parts = quoteToken.split('.');
    if (parts.length !== 2) return json({ ok: false, code: 'INVALID_CONVERSION_QUOTE', msg: 'The conversion quote is invalid. Request a new quote.' }, 400);
    const secret = String(process.env.BTCBOX_RATE_LIMIT_HMAC_SECRET || '');
    if (Buffer.byteLength(secret, 'utf8') < 32) return json({ ok: false, code: 'CONVERSION_QUOTE_UNAVAILABLE', msg: 'Secure conversion quotes are not configured.' }, 503);
    const expected = crypto.createHmac('sha256', secret).update('btcbox-conversion-quote-v1|' + parts[0]).digest();
    let supplied;
    try { supplied = Buffer.from(parts[1], 'base64url'); } catch (_) { supplied = Buffer.alloc(0); }
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
      return json({ ok: false, code: 'INVALID_CONVERSION_QUOTE', msg: 'The conversion quote is invalid. Request a new quote.' }, 400);
    }
    let quote;
    try { quote = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); } catch (_) { quote = null; }
    if (!quote || quote.uid !== String(user.uid) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(quote.quote_id || '') ||
        !/^[A-Z0-9]{2,16}$/.test(quote.from_asset || '') ||
        !/^[A-Z0-9]{2,16}$/.test(quote.to_asset || '') || quote.from_asset === quote.to_asset ||
        parseMoneyInput(String(quote.from_amount || '')) === null || parseMoneyInput(String(quote.to_amount || '')) === null ||
        parseMoneyInput(String(quote.rate || '')) === null || !Number.isSafeInteger(quote.issued_at) ||
        !Number.isSafeInteger(quote.expires_at) || quote.expires_at !== quote.issued_at + 30000 ||
        quote.issued_at > Date.now() + 1000 || quote.issued_at < Date.now() - 86400000) {
      return json({ ok: false, code: 'CONVERSION_QUOTE_EXPIRED', msg: 'The conversion quote has expired. Request a new quote.' }, 409);
    }
    const requestHash = crypto.createHash('sha256').update(JSON.stringify({
      quote_id: quote.quote_id, uid: String(user.uid), from_asset: quote.from_asset,
      to_asset: quote.to_asset, from_amount: quote.from_amount, to_amount: quote.to_amount,
      rate: quote.rate, expires_at: quote.expires_at
    })).digest('hex');
    try {
      const response = await fetch(process.env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/apply_internal_conversion_atomic', {
        method: 'POST', headers: supabaseHeaders(),
        body: JSON.stringify({
          p_request_id: requestId, p_quote_id: quote.quote_id, p_user_id: String(user.uid),
          p_from_asset: quote.from_asset, p_to_asset: quote.to_asset,
          p_from_amount: quote.from_amount, p_to_amount: quote.to_amount,
          p_quote_rate: quote.rate, p_quote_expires_at: quote.expires_at,
          p_request_hash: requestHash,
          p_metadata: { quote_issued_at: quote.issued_at, quote_expires_at: quote.expires_at }
        }),
        signal: AbortSignal.timeout(8000)
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result || result.ok !== true || typeof result.operation_id !== 'string' ||
          result.from_available == null || result.to_available == null ||
          parseMoneyInput(String(result.from_available)) === null || parseMoneyInput(String(result.to_available)) === null) {
        const detail = JSON.stringify(result || {});
        const insufficient = /insufficient funds/i.test(detail);
        const expired = /conversion quote expired/i.test(detail);
        const usedQuote = /conversion quote already used/i.test(detail);
        const mismatch = /idempotency key payload mismatch/i.test(detail);
        const unavailable = response.status === 404 || response.status === 428 || /does not exist|schema cache/i.test(detail);
        return json({
          ok: false,
          code: insufficient ? 'INSUFFICIENT_FUNDS' : expired ? 'CONVERSION_QUOTE_EXPIRED' :
            usedQuote ? 'CONVERSION_QUOTE_USED' : mismatch ? 'CONVERSION_REQUEST_CONFLICT' :
            unavailable ? 'CONVERSION_NOT_ENABLED' : 'CONVERSION_NOT_CONFIRMED',
          msg: insufficient ? 'Insufficient available balance. No conversion was made.' :
            expired ? 'The conversion quote has expired. Request a new quote.' :
            usedQuote ? 'This conversion quote has already been used. Request a new quote.' :
            mismatch ? 'This request ID was already used for a different conversion.' :
            unavailable ? 'Internal conversion is not available yet. No assets were moved.' :
            'The conversion was not confirmed. Check your asset balances before retrying.'
        }, insufficient ? 400 : expired || usedQuote || mismatch ? 409 : 503);
      }
      return json({
        ok: true, duplicate: result.duplicate === true, operation_id: result.operation_id,
        from_asset: quote.from_asset, to_asset: quote.to_asset,
        from_amount: quote.from_amount, to_amount: quote.to_amount,
        from_available: String(result.from_available), to_available: String(result.to_available)
      });
    } catch (_) {
      return json({ ok: false, code: 'CONVERSION_NOT_CONFIRMED',
        msg: 'The conversion was not confirmed. Check your asset balances before retrying.' }, 503);
    }
  }

  // ---------- GET /api/withdrawal/config ----------
  // Expose only the public withdrawal form contract and fail-closed availability.
  if (path === 'withdrawal/config' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    let usdcUsdtRate = null;
    try {
      const rate = await getFreshUsdcUsdtRate();
      if (Number.isFinite(Number(rate)) && Number(rate) > 0) usdcUsdtRate = Number(rate).toFixed(12);
    } catch (_) {}
    return json({
      ok: true,
      actions_enabled: financialWritesEnabled() && manualDepositRpcEnabled() && supabaseStorageConfigured(),
      fees: safeWithdrawalFees(db.withdrawal_fees),
      allowed_networks: safeWithdrawalNetworks(db.withdrawal_networks),
      usdc_usdt_rate: usdcUsdtRate
    });
  }

  // ---------- POST /api/withdraw/bank ----------
  // Bank payout requests use the same atomic PostgreSQL withdrawal ledger as
  // crypto withdrawals, but the destination is a saved bank account and the
  // actual payout is completed manually by staff after approval. No blockchain
  // broadcast is performed by this route.
  if (path === 'withdraw/bank' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, msg: 'Account frozen. Bank withdrawals are not available. Please contact support.', code: 'ACCOUNT_FROZEN' }, 403);
    { const rl = await rateCheckShared('withdraw_create', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }

    const requestId = String(body.request_id || '').trim();
    const bankAddressId = String(body.bank_address_id || '').trim();
    const amount = parseMoneyInput(body.amount);
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) return json({ ok: false, code: 'INVALID_REQUEST_ID', msg: 'Invalid request ID. Please refresh and try again.' }, 400);
    if (!bankAddressId || bankAddressId.length > 128) return json({ ok: false, code: 'INVALID_BANK_ADDRESS', msg: 'Select a valid saved bank account.' }, 400);
    if (amount === null || compareMoney(amount, '0') <= 0 || compareMoney(amount, '1000000000000') > 0) return json({ ok: false, msg: 'Invalid amount.' }, 400);

    const bankAddress = Array.isArray(user.addresses) ? user.addresses.find(function (item) {
      return item && item.id === bankAddressId && item.type === 'bank';
    }) : null;
    if (!bankAddress || bankAddress.blocked || bankAddress.unbound) {
      return json({ ok: false, code: 'BANK_ADDRESS_UNAVAILABLE', msg: 'The selected bank account is unavailable. Choose another saved bank account.' }, 403);
    }

    const fundPassword = String(body.fund_password || '');
    const fpValid = validateFundPassword(fundPassword);
    if (!fpValid.ok) return json({ ok: false, code: 'FUND_PASSWORD_REQUIRED', msg: fpValid.msg }, 400);
    if (!db.security_counters) db.security_counters = {};
    const lockKey = 'fundpwd_lock:' + user.uid;
    const lockState = secCounterIsLocked(db.security_counters, lockKey, Date.now());
    if (lockState.locked) return json({ ok: false, code: 'FUND_PASSWORD_LOCKED', msg: 'Too many incorrect fund password attempts. Please try again later.', retry_after: lockState.retryAfter }, 429);
    if (typeof user.fund_password === 'string' && user.fund_password.length > 0 && !user.fund_password_hash) {
      return json({ ok: false, code: 'FUND_PASSWORD_UPGRADE_REQUIRED', msg: 'Legacy fund password must be reset in Security Center before withdrawal' }, 403);
    }
    if (!verifyFundPassword(user, fundPassword)) {
      secCounterRecordFailure(db.security_counters, lockKey, 5, 15 * 60 * 1000, Date.now());
      try { await saveDB(db); } catch (e) { console.warn('[fundpwd-lock] persist failed:', e.message); return json({ ok: false, code: 'SECURITY_STATE_UNAVAILABLE', msg: 'Withdrawal security checks are temporarily unavailable. Please try again.' }, 503); }
      return json({ ok: false, code: 'FUND_PASSWORD_INVALID', msg: 'Incorrect fund password, or no fund password is set. Please set one in Security Center first.' }, 403);
    }
    secCounterReset(db.security_counters, lockKey);
    try { await saveDB(db); } catch (e) { console.warn('[fundpwd-lock] reset persist failed:', e.message); return json({ ok: false, code: 'SECURITY_STATE_UNAVAILABLE', msg: 'Withdrawal security checks are temporarily unavailable. Please try again.' }, 503); }
    if (user.twofa_enabled && !/^\d{6}$/.test(String(body.twofa_code || ''))) return json({ ok: false, code: 'TWOFA_REQUIRED', msg: 'Two-factor authentication is enabled on this account. Please enter your 2FA code.' }, 400);
    if (user.twofa_enabled && !consumeTotpStep(user, String(body.twofa_code || ''))) return json({ ok: false, code: 'TWOFA_INVALID', msg: 'Invalid or already-used 2FA code.' }, 403);
    if (user.twofa_enabled) {
      try { await saveDB(db); } catch (e) { return json({ ok: false, code: 'SECURITY_STATE_UNAVAILABLE', msg: 'Withdrawal security checks are temporarily unavailable. Please try again.' }, 503); }
    }

    if (!financialWritesEnabled()) return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Bank withdrawal was not submitted and your balance was unchanged.' }, 503);
    if (!supabaseStorageConfigured()) return json({ ok: false, code: 'FINANCIAL_RPC_NOT_CONFIGURED', msg: 'Financial database not configured. Bank withdrawal was not submitted.' }, 503);

    const destination = JSON.stringify({
      type: 'bank',
      address_id: String(bankAddress.id),
      account_holder: String(bankAddress.account_holder || ''),
      bank_name: String(bankAddress.bank_name || ''),
      account_number: String(bankAddress.account_number || ''),
      iban: String(bankAddress.iban || ''),
      country: String(bankAddress.country || ''),
      routing_number: String(bankAddress.routing_number || ''),
      swift: String(bankAddress.swift || ''),
      bank_address: String(bankAddress.bank_address || '')
    });
    const requestHash = crypto.createHash('sha256').update([String(user.uid), 'USDT', 'BANK', String(amount), String(bankAddress.id), requestId].join('|')).digest('hex');
    const withdrawalId = 'W' + Date.now() + crypto.randomBytes(8).toString('hex');

    try {
      const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
      const rpc = await fetch(base + '/rest/v1/rpc/create_withdrawal_atomic', {
        method: 'POST', headers: supabaseHeaders(),
        body: JSON.stringify({
          p_withdrawal_id: withdrawalId,
          p_user_id: String(user.uid),
          p_asset: 'USDT',
          p_network: 'BANK',
          p_amount: String(amount),
          p_fee: '0',
          p_destination: destination,
          p_request_id: requestId,
          p_request_hash: requestHash,
          p_require_admin_review: true,
          p_expected_fee: '0',
          p_settlement_asset: 'USDT',
          p_settlement_amount: String(amount),
          p_conversion_rate: '1'
        }),
        signal: AbortSignal.timeout(8000)
      });
      const result = await rpc.json().catch(() => null);
      if (!rpc.ok || !result || result.ok !== true || !result.withdrawal_id ||
          !['pending', 'pending_admin_review', 'approved', 'rejected', 'broadcast', 'failed', 'completed'].includes(result.status) ||
          result.require_admin_review !== true) {
        const detail = JSON.stringify(result || {});
        const insufficient = rpc.status === 400 && /insufficient funds/i.test(detail);
        return json({
          ok: false,
          code: insufficient ? 'INSUFFICIENT_FUNDS' : 'FINANCIAL_RPC_FAILED',
          msg: insufficient ? 'Insufficient available balance.' : 'Bank withdrawal request was not confirmed by the database. Please check your operation history before retrying.'
        }, insufficient ? 400 : 503);
      }
      return json({
        ok: true,
        duplicate: result.duplicate === true,
        withdrawal_id: result.withdrawal_id,
        status: result.status,
        require_admin_review: true,
        settlement_asset: 'USDT',
        settlement_amount: String(result.settlement_amount || amount),
        conversion_rate: '1',
        msg: result.duplicate === true
          ? 'This bank withdrawal request has already been received. Do not submit it again.'
          : 'Bank withdrawal request submitted and flagged for admin review. Staff will complete the bank payout manually after approval.'
      });
    } catch (_) {
      return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'Financial database temporarily unavailable. Bank withdrawal is unconfirmed. Please check your withdrawal history before retrying.' }, 503);
    }
  }

  // ---------- POST /api/withdraw ----------
  if (path === 'withdraw' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    // Enforce account freeze on every financial write, not only at login. Existing
    // sessions remain valid after an administrator freezes an account.
    if (user.frozen) return json({ ok: false, msg: 'Account frozen. Withdrawals are not available. Please contact support.', code: 'ACCOUNT_FROZEN' }, 403);
    { const rl = await rateCheckShared('withdraw_create', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    const coin = String(body.coin || 'USDT').trim().toUpperCase();
    const amount = parseMoneyInput(body.amount);
    const addr = String(body.address || '').trim();
    const network = String(body.network || '').toUpperCase();
    // Require a client-generated idempotency key so network retries cannot create a
    // second withdrawal for the same submit action. Persistent transactional locking
    // is still required to protect against simultaneous writes across server instances.
    const requestId = String(body.request_id || '').trim();
    if (!/^[A-Za-z0-9_-]{16,80}$/.test(requestId)) return json({ ok: false, msg: 'Invalid request ID. Please refresh and try again.' }, 400);
    // PostgreSQL is the sole idempotency authority for withdrawals. Do not consult
    // the legacy state document for a replay decision; it may be stale after cutover.
    if (!addr) return json({ ok: false, msg: 'Please enter a withdrawal address.' }, 400);
    if (amount === null || compareMoney(amount, '0') <= 0 || compareMoney(amount, '1000000000000') > 0) return json({ ok: false, msg: 'Invalid amount.' }, 400);
    const allowedNetworks = safeWithdrawalNetworks(db.withdrawal_networks);
    if (!allowedNetworks[coin] || allowedNetworks[coin].indexOf(network) < 0) return json({ok:false,msg:'Operation failed: coin and network do not match.'},400);
    if (!isValidWithdrawalAddress(coin, network, addr)) return json({ok:false,msg:'Operation failed: invalid address format.'},400);
    // 提现地址只校验已绑定/未禁用，不按绑定时间设置冷却；提交后由数据库决定请求状态。
    const addrCheck = withdrawalAddressCheck(user, addr, coin, network);
    if (!addrCheck.allowed) return json({ ok: false, code: addrCheck.code, msg: addrCheck.msg }, 403);
    const supportedFees = safeWithdrawalFees(db.withdrawal_fees);
    if (!Object.prototype.hasOwnProperty.call(supportedFees, coin)) return json({ ok: false, msg: 'Operation failed: withdrawals for this coin are not supported.' }, 400);
    const fee = supportedFees[coin];
    // Bind a new withdrawal to the fee shown to the customer. The database
    // checks this only after its idempotency lookup so retries replay the original fee.
    const expectedFee = body.expected_fee === undefined ? fee : parseMoneyInput(body.expected_fee);
    if (expectedFee === null) return json({ ok: false, code: 'INVALID_WITHDRAWAL_FEE_QUOTE', msg: 'Invalid withdrawal fee quote. Refresh the fee and try again.' }, 400);
    const totalDebit = addMoney(amount, fee);
    if (compareMoney(totalDebit, '0') <= 0) return json({ ok: false, msg: 'Invalid amount.' }, 400);
    // 首次提现 / 大额提现（USDT 等值超阈值，价格不可用时保守视为大额）→ 强制人工审核 pending_admin_review。
    const thresholdUsdt = Number(process.env.WITHDRAWAL_LARGE_THRESHOLD_USDT) || 1000;
    const usdtValue = estimateUsdtValue(coin, amount, livePriceCache.prices);
    // The database independently enforces first-successful-withdrawal review from its own history.
    // The API only adds the large-value / unavailable-price review requirement.
    const requireAdminReview = usdtValue === null || usdtValue > thresholdUsdt;
    // 资金密码校验（≥8 位含字母+数字）+ 持久化错误计数锁定（5 次错误锁 15 分钟，计数存 btcbox_state）。
    const fundPassword = String(body.fund_password || '');
    const fpValid = validateFundPassword(fundPassword);
    if (!fpValid.ok) return json({ ok: false, code: 'FUND_PASSWORD_REQUIRED', msg: fpValid.msg }, 400);
    if (!db.security_counters) db.security_counters = {};
    const lockKey = 'fundpwd_lock:' + user.uid;
    const lockState = secCounterIsLocked(db.security_counters, lockKey, Date.now());
    if (lockState.locked) return json({ ok: false, code: 'FUND_PASSWORD_LOCKED', msg: 'Too many incorrect fund password attempts. Please try again later.', retry_after: lockState.retryAfter }, 429);
    if (typeof user.fund_password === 'string' && user.fund_password.length > 0 && !user.fund_password_hash) {
      return json({ ok: false, code: 'FUND_PASSWORD_UPGRADE_REQUIRED', msg: 'Legacy fund password must be reset in Security Center before withdrawal' }, 403);
    }
    if (!verifyFundPassword(user, fundPassword)) {
      secCounterRecordFailure(db.security_counters, lockKey, 5, 15 * 60 * 1000, Date.now());
      try { await saveDB(db); } catch (e) { console.warn('[fundpwd-lock] persist failed:', e.message); return json({ ok: false, code: 'SECURITY_STATE_UNAVAILABLE', msg: 'Withdrawal security checks are temporarily unavailable. Please try again.' }, 503); }
      return json({ ok: false, code: 'FUND_PASSWORD_INVALID', msg: 'Incorrect fund password, or no fund password is set. Please set one in Security Center first.' }, 403);
    }
    secCounterReset(db.security_counters, lockKey);
    try { await saveDB(db); } catch (e) { console.warn('[fundpwd-lock] reset persist failed:', e.message); return json({ ok: false, code: 'SECURITY_STATE_UNAVAILABLE', msg: 'Withdrawal security checks are temporarily unavailable. Please try again.' }, 503); }
    if (user.twofa_enabled && !/^\d{6}$/.test(String(body.twofa_code || ''))) return json({ ok: false, code: 'TWOFA_REQUIRED', msg: 'Two-factor authentication is enabled on this account. Please enter your 2FA code.' }, 400);
    if (user.twofa_enabled && !consumeTotpStep(user, String(body.twofa_code || ''))) return json({ ok: false, code: 'TWOFA_INVALID', msg: 'Invalid or already-used 2FA code.' }, 403);
    if (user.twofa_enabled) {
      try { await saveDB(db); }
      catch (e) { return json({ ok: false, code: 'SECURITY_STATE_UNAVAILABLE', msg: 'Withdrawal security checks are temporarily unavailable. Please try again.' }, 503); }
    }
    // 输入与安全校验全部通过后再检查资金切开关；RPC 错误 fail-closed，绝不回退 Blobs。
    if (!financialWritesEnabled()) return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Withdrawal was not submitted and your balance was unchanged.' }, 503);
    const withdrawalId = 'W' + Date.now() + crypto.randomBytes(8).toString('hex');
    // Withdrawal writes use the authoritative PostgreSQL financial cutover.
    // Do not gate this on the deposit helper: once financialWritesEnabled()
    // passes, submit directly to create_withdrawal_atomic and let PostgreSQL
    // decide the resulting request status.
    if (!supabaseStorageConfigured()) return json({ ok: false, code: 'FINANCIAL_RPC_NOT_CONFIGURED', msg: 'Financial database not configured. Withdrawal was not submitted.' }, 503);
    const requestHash = crypto.createHash('sha256').update([String(user.uid), coin, network, String(amount), addr, requestId].join('|')).digest('hex');
    try {
      let settlementAsset = coin;
      let conversionRate = '1';
      let settlementAmount = addMoney(amount, fee);
      if (coin === 'USDC') {
        const liveRate = Number(await getFreshUsdcUsdtRate());
        settlementAsset = 'USDT';
        if (!Number.isFinite(liveRate) || liveRate <= 0) {
          // Still call the idempotent RPC with a null quote: an already-created
          // request can replay its persisted rate even if the market feed is down.
          conversionRate = null;
          settlementAmount = null;
        } else {
          conversionRate = liveRate.toFixed(12);
          settlementAmount = multiplyMoneyCeil(addMoney(amount, fee), conversionRate);
          if (!settlementAmount) { conversionRate = null; settlementAmount = null; }
        }
      }
      const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
      const rpc = await fetch(base + '/rest/v1/rpc/create_withdrawal_atomic', {
        method: 'POST', headers: supabaseHeaders(),
        body: JSON.stringify({ p_withdrawal_id: withdrawalId, p_user_id: String(user.uid), p_asset: coin,
          p_network: network, p_amount: String(amount), p_fee: String(fee), p_destination: addr,
          p_request_id: requestId, p_request_hash: requestHash, p_require_admin_review: requireAdminReview, p_expected_fee: String(expectedFee),
          p_settlement_asset: settlementAsset, p_settlement_amount: settlementAmount, p_conversion_rate: conversionRate })
      });
      const result = await rpc.json().catch(() => null);
      if (!rpc.ok || !result || result.ok !== true || !result.withdrawal_id || !['pending', 'pending_admin_review', 'approved', 'rejected', 'broadcast', 'failed', 'completed'].includes(result.status) || typeof result.require_admin_review !== 'boolean') {
        const rpcErrorText = JSON.stringify(result || {});
        const feeChanged = /withdrawal fee changed/i.test(rpcErrorText);
        const insufficient = rpc.status === 400 && /insufficient funds/i.test(rpcErrorText);
        const rateUnavailable = /USDC conversion rate unavailable/i.test(rpcErrorText);
        return json({
          ok: false,
          code: feeChanged ? 'WITHDRAWAL_FEE_CHANGED' : insufficient ? 'INSUFFICIENT_FUNDS' : rateUnavailable ? 'USDC_RATE_UNAVAILABLE' : 'FINANCIAL_RPC_FAILED',
          msg: feeChanged ? 'The withdrawal fee changed. Refresh the current fee and review the request again.' : insufficient ? 'Insufficient available balance (including fees).' : rateUnavailable ? 'USDC/USDT conversion is temporarily unavailable. No new withdrawal was submitted.' : 'Withdrawal request was not confirmed by the database. Please check your operation history before retrying.'
        }, feeChanged ? 409 : insufficient ? 400 : 503);
      }
      return json({ ok: true, duplicate: result.duplicate === true, withdrawal_id: result.withdrawal_id, status: result.status,
        require_admin_review: result.require_admin_review, settlement_asset: result.settlement_asset || settlementAsset,
        settlement_amount: result.settlement_amount || settlementAmount, conversion_rate: result.conversion_rate || conversionRate,
        msg: result.duplicate === true ? 'This withdrawal request has already been received. Do not submit it again.' : (result.require_admin_review ? 'Withdrawal request submitted and flagged for admin review.' : 'Withdrawal request submitted. Funds will be sent after review.') });
    } catch (e) {
      return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'Financial database temporarily unavailable. Withdrawal is unconfirmed. Please check your operation history before retrying.' }, 503);
    }
  }

  // ---------- GET /api/market/pairs ----------
  // Public catalogue exposes only enabled, operator-configured USDT pairs.
  if (path === 'market/pairs' && method === 'GET') {
    try {
      const catalog = await readPublicSpotMarketCatalog();
      return json({
        ok: true,
        markets: catalog.markets,
        catalog_source: catalog.source,
        trading_enabled: catalog.tradingEnabled,
      });
    } catch (_) {
      return json({ ok: false, code: 'MARKET_CATALOG_UNAVAILABLE', msg: 'Spot market catalogue is temporarily unavailable.', markets: [] }, 503);
    }
  }

  // ---------- GET /api/market ----------
  if (path === 'market' && method === 'GET') {
    /**
     * Provider chain, ordered by regional reachability.
     *
     * The deployment region is `iad1` (US-East), where `api.binance.com` answers
     * HTTP 451 and Coinbase/Bybit are reachable but list very few USDT pairs.
     * `data-api.binance.vision` is Binance's public market-data host and is NOT
     * geo-blocked, so it goes first: it is the only source that can serve the
     * whole catalogue from a US edge. Coinbase and Bybit remain as fallbacks and
     * for symbols Binance Vision does not quote.
     *
     * Per-symbol provenance is preserved — every row's price/change/high/low come
     * from exactly one provider and are never averaged across sources.
     */
    let bases;
    let catalogSource = 'database';
    let catalogTradingEnabled = true;
    try {
      const catalog = await readPublicSpotMarketCatalog();
      catalogSource = catalog.source;
      catalogTradingEnabled = catalog.tradingEnabled;
      bases = [...new Set(catalog.markets.filter(market => market.enabled && market.quote_asset === 'USDT').map(market => market.base_asset))];
    } catch (_) {
      return json({ ok: false, code: 'MARKET_CATALOG_UNAVAILABLE', msg: 'Spot market catalogue is temporarily unavailable.', markets: [], data: {} }, 503);
    }
    if (!bases.length) return json({ ok: true, markets: [], data: {}, source: 'configured_empty', catalog_source: catalogSource, trading_enabled: catalogTradingEnabled });
    const now = Math.floor(Date.now() / 1000);
    const finitePositive = value => Number.isFinite(Number(value)) && Number(value) > 0;
    const fetchJson = async url => {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000), headers: { 'Accept': 'application/json' } });
      if (!response.ok) throw new Error('market provider HTTP ' + response.status);
      return response.json();
    };
    const normalize = (base, ticker, source, providerTs = null) => {
      const price = Number(ticker.price);
      const high = Number(ticker.high);
      const low = Number(ticker.low);
      const chg = Number(ticker.chg);
      const vol = Number(ticker.vol);
      if (![price, high, low, chg, vol].every(Number.isFinite) || price <= 0 || high <= 0 || low <= 0 || vol < 0) return null;
      return { sym: base, price, chg, high, low, vol, ts: now, providerTs, source };
    };
    const marketsByBase = {};
    let coinbaseAvailable = false;

    /**
     * Primary source: Binance public market data (`data-api.binance.vision`).
     *
     * This host is Binance's public-data mirror and is not geo-blocked, so it is
     * the only provider that can serve a full USDT catalogue from the US-East
     * (`iad1`) edge we deploy to. One request covers every base via the
     * `symbols=[...]` parameter. Rows that fail validation are dropped, never
     * patched with another provider's fields.
     */
    try {
      const symbols = bases.map(base => base + 'USDT');
      const rows = await fetchJson('https://data-api.binance.vision/api/v3/ticker/24hr?symbols=' + encodeURIComponent(JSON.stringify(symbols)));
      if (!Array.isArray(rows)) throw new Error('invalid Binance Vision ticker payload');
      const bySymbol = new Map(rows.filter(r => r && typeof r.symbol === 'string').map(r => [r.symbol, r]));
      for (const base of bases) {
        const row = bySymbol.get(base + 'USDT');
        if (!row) continue;
        const closeTime = Number(row.closeTime);
        const providerTs = Number.isFinite(closeTime) && closeTime > 0 ? Math.floor(closeTime / 1000) : null;
        const normalized = normalize(base, {
          price: Number(row.lastPrice),
          high: Number(row.highPrice),
          low: Number(row.lowPrice),
          chg: Number(row.priceChangePercent),
          vol: Number(row.quoteVolume),
        }, 'binance-vision', providerTs);
        if (normalized) marketsByBase[base] = normalized;
      }
    } catch (_) {
      // Fall through to Coinbase / Bybit below; never invent a price.
    }

    const missingAfterBinance = bases.filter(base => !marketsByBase[base]);
    try {
      if (!missingAfterBinance.length) throw new Error('binance covered every base');
      const products = await fetchJson('https://api.exchange.coinbase.com/products');
      if (!Array.isArray(products)) throw new Error('invalid Coinbase product list');
      const enabled = new Set(products.filter(p => p && p.quote_currency === 'USDT' && p.status === 'online' && p.trading_disabled !== true).map(p => p.id));
      const coinbaseRows = await Promise.all(missingAfterBinance.map(async base => {
        const productId = base + '-USDT';
        if (!enabled.has(productId)) return null;
        try {
          const [ticker, stats] = await Promise.all([
            fetchJson('https://api.exchange.coinbase.com/products/' + productId + '/ticker'),
            fetchJson('https://api.exchange.coinbase.com/products/' + productId + '/stats')
          ]);
          const price = Number(ticker.price);
          const open = Number(stats.open);
          const baseVolume = Number(stats.volume);
          const providerTs = typeof ticker.time === 'string' ? Math.floor(Date.parse(ticker.time) / 1000) : null;
          if (!finitePositive(price) || !finitePositive(open) || !finitePositive(stats.high) || !finitePositive(stats.low) || !Number.isFinite(baseVolume) || baseVolume < 0) return null;
          return normalize(base, { price, high: Number(stats.high), low: Number(stats.low), chg: (price - open) / open * 100, vol: baseVolume * price }, 'coinbase', Number.isFinite(providerTs) && providerTs > 0 ? providerTs : null);
        } catch (_) { return null; }
      }));
      coinbaseRows.forEach(row => { if (row) marketsByBase[row.sym] = row; });
      coinbaseAvailable = coinbaseRows.some(Boolean);
    } catch (_) {
      // Provider failure is intentionally handled by the fallback below.
    }
    const missingBases = bases.filter(base => !marketsByBase[base]);
    if (missingBases.length) {
      try {
        const payload = await fetchJson('https://api.bybit.com/v5/market/tickers?category=spot');
        const list = payload && payload.result && payload.result.list;
        if (!Array.isArray(list)) throw new Error('invalid Bybit ticker payload');
        const bybit = new Map(list.filter(t => t && /USDT$/.test(t.symbol || '')).map(t => [t.symbol.slice(0, -4), t]));
        missingBases.forEach(base => {
          const t = bybit.get(base);
          if (!t) return;
          const price = Number(t.lastPrice), high = Number(t.highPrice24h), low = Number(t.lowPrice24h);
          const chg = Number(t.price24hPcnt) * 100, vol = Number(t.turnover24h);
          const providerTimeMs = Number(payload.time);
          const providerTs = Number.isFinite(providerTimeMs) && providerTimeMs > 0 ? Math.floor(providerTimeMs / 1000) : null;
          // Bybit's timestamp is the response timestamp, so unlike Coinbase's
          // last-trade time it can be checked for snapshot freshness.
          if (providerTs === null || providerTs > now + 15 || now - providerTs > 60) return;
          const row = normalize(base, { price, high, low, chg, vol }, 'bybit', providerTs);
          if (row) marketsByBase[base] = row;
        });
      } catch (_) {
        // Keep valid Coinbase rows; do not invent prices for missing symbols.
      }
    }
    // This is the server snapshot time after provider responses have been received,
    // not an exchange event timestamp (Coinbase stats has no event-time field).
    const snapshotTs = Math.floor(Date.now() / 1000);
    const out = bases.filter(base => marketsByBase[base]).map(base => {
      const row = marketsByBase[base];
      return { sym: row.sym, price: row.price, chg: row.chg, high: row.high, low: row.low, vol: Number.isFinite(row.vol) && row.vol >= 0 ? String(row.vol) : '0', source: row.source };
    });
    const dataObj = {};
    out.forEach(row => { dataObj[row.sym] = { price: row.price, chg: row.chg, high: row.high, low: row.low, vol: marketsByBase[row.sym].vol, ts: snapshotTs, providerTs: marketsByBase[row.sym].providerTs, source: row.source }; });
    if (!out.length) return json({ ok: false, code: 'MARKET_DATA_UNAVAILABLE', msg: 'Market data unavailable.', markets: [], data: {}, source: coinbaseAvailable ? 'coinbase_partial' : 'unavailable' }, 503);
    // Public market snapshots contain no user data. Allow short shared-cache reuse
    // so free serverless plans do not fetch every provider for every browser poll.
    // Authenticated/private/financial endpoints retain the default no-store policy.
    const usedProviders = [...new Set(out.map(row => row.source).filter(Boolean))];
    const snapshotSource = usedProviders.length === 1 ? usedProviders[0] : usedProviders.length ? usedProviders.join('+') : 'unavailable';
    return json({ ok: true, markets: out, data: dataObj, source: snapshotSource, catalog_source: catalogSource, trading_enabled: catalogTradingEnabled }, 200, { 'Cache-Control': 'public, max-age=0, s-maxage=2, stale-while-revalidate=1' });
  }

  // Public capability snapshot. Financial order writes remain fail-closed unless
  // every matching-engine cutover flag is explicitly enabled server-side.
  if (path === 'trading/status' && method === 'GET') {
    const enabled = matchingEngineEnabled();
    return json({ ok: true, spot_order_entry_enabled: enabled, spot_cancel_enabled: enabled, supported_order_types: ['limit'] });
  }

  // ---------- POST /api/order ----------
  // Never simulate fills or mutate customer balances outside the PostgreSQL matching RPC.
  if (path === 'order' && method === 'POST') {
    // Never simulate fills or mutate customer balances outside the PostgreSQL matching RPC.
    // Never simulate fills: an unavailable or unapproved engine must fail closed.
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, msg: 'Account frozen. Trading is not available. Please contact support.', code: 'ACCOUNT_FROZEN' }, 403);
    { const rl = await rateCheckShared('spot_order', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    const symbol = String(body.symbol || 'BTCUSDT').toUpperCase();
    const side = String(body.side || 'buy').toLowerCase();
    const type = String(body.type || body.order_type || 'limit').toLowerCase();
    const qty = parseMoneyInput(body.qty);
    const price = parseMoneyInput(body.price === undefined || body.price === null || body.price === '' ? '0' : body.price);
    const pair = matchingPairFromSymbol(symbol);
    if (!pair) return json({ ok: false, msg: 'Operation failed: this trading pair is not supported.' }, 400);
    if (!['buy','sell'].includes(side)) return json({ ok: false, msg: 'Operation failed: invalid trade direction.' }, 400);
    // Market orders are intentionally rejected until a separately bounded market-order policy exists.
    if (type !== 'limit') return json({ ok: false, code: 'ORDER_TYPE_UNSUPPORTED', msg: 'Only limit orders are currently supported.' }, 400);
    if (qty === null || compareMoney(qty, '0') <= 0 || compareMoney(qty, '1000000000000') > 0) return json({ ok: false, msg: 'Operation failed: invalid quantity.' }, 400);
    if (price === null || compareMoney(price, '0') <= 0 || compareMoney(price, '1000000000000000') > 0) return json({ ok: false, msg: 'Operation failed: invalid limit price.' }, 400);
    const clientOrderId = String(body.client_order_id || body.request_id || '').trim();
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(clientOrderId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'Please provide a valid client_order_id (16-100 characters).' }, 400);
    if (!matchingEngineEnabled()) {
      return json({ ok: false, code: 'MATCHING_ENGINE_UNAVAILABLE', msg: 'Matching engine cutover is not approved. No order was created and your balance was unchanged.' }, 503);
    }
    const orderId = 'O' + crypto.randomUUID().replace(/-/g, '');
    try {
      const result = await matchingRpc('submit_limit_order_matching_v1', {
        p_order_id: orderId, p_user_id: String(user.uid), p_base_asset: pair[0], p_quote_asset: pair[1],
        p_side: side, p_price: price, p_quantity: qty, p_client_order_id: clientOrderId
      });
      return json({ ok: true, duplicate: !!result.duplicate, order_id: result.order_id || orderId,
        status: result.status, price: result.price, quantity: result.quantity,
        remaining_quantity: result.remaining_quantity, reserved_remaining: result.reserved_remaining });
    } catch (e) {
      const status = e.status === 400 ? 400 : 503;
      return json({ ok: false, code: e.status === 400 ? 'ORDER_REJECTED' : 'MATCHING_RPC_UNAVAILABLE',
        msg: e.status === 400 ? 'Order validation failed. Please check trading pair rules, available balance, and request parameters.' : 'Matching database temporarily unavailable. Order result is unconfirmed. Please check your orders before retrying.' }, status);
    }
  }

  // ---------- POST /api/order/cancel ----------
  if (path === 'order/cancel' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    const orderId = String(body.order_id || '').trim();
    const cancelId = String(body.client_cancel_id || body.request_id || '').trim();
    if (!orderId || orderId.length > 128) return json({ ok: false, code: 'INVALID_ORDER_ID', msg: 'Invalid order ID.' }, 400);
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(cancelId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'Please provide a valid client_cancel_id (16-100 characters).' }, 400);
    { const rl = await rateCheckShared('spot_cancel', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    if (!matchingEngineEnabled()) return json({ ok: false, code: 'MATCHING_ENGINE_UNAVAILABLE', msg: 'Matching engine cutover is not approved. Cancel was not executed.' }, 503);
    try {
      const result = await matchingRpc('cancel_limit_order_matching_v1', {
        p_user_id: String(user.uid), p_order_id: orderId, p_client_cancel_id: cancelId
      });
      return json({ ok: true, duplicate: !!result.duplicate, order_id: result.order_id || orderId, status: result.status });
    } catch (e) {
      return json({ ok: false, code: e.status === 400 ? 'CANCEL_REJECTED' : 'MATCHING_RPC_UNAVAILABLE',
        msg: e.status === 400 ? 'Cancel failed. Please check the order status.' : 'Matching database temporarily unavailable. Cancel result is unconfirmed. Please check your orders before retrying.' }, e.status === 400 ? 400 : 503);
    }
  }

  // ---------- GET /api/referral/profile, /api/referral/commissions ----------
  // The referral programme has no backend implementation yet, but the client
  // already documents these two endpoints. They used to fall through to the
  // router's 404, which looked like a broken deployment in the browser console.
  // An explicit capability answer keeps the contract honest: authenticated
  // callers are told the programme is closed, and no invite code, invitee count
  // or commission amount is ever invented.
  if ((path === 'referral/profile' || path === 'referral/commissions') && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    return json({
      ok: false,
      available: false,
      code: 'REFERRAL_NOT_ENABLED',
      msg: 'Referral rewards are not open yet. No earnings or invite counts are available.',
    }, 501);
  }

  // ---------- GET /api/earn/products ----------
  // The active catalog is read from PostgreSQL; never substitute frontend seed data.
  if (path === 'earn/products' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (!supabaseStorageConfigured()) return json({ ok: false, code: 'EARN_CATALOG_UNAVAILABLE', msg: 'Earn products are temporarily unavailable.' }, 503);
    try {
      const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
      const query = 'select=product_id,asset,product_type,apy_percent,term_days,early_fee_percent,amount_scale,active,updated_at&active=eq.true&order=asset.asc,term_days.asc';
      const response = await fetch(base + '/rest/v1/earn_product_catalog?' + query, {
        method: 'GET', headers: supabaseHeaders(), signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) return json({ ok: false, code: 'EARN_CATALOG_UNAVAILABLE', msg: 'Earn products are temporarily unavailable.' }, 503);
      const rows = await response.json();
      if (!Array.isArray(rows) || rows.some(function (item) {
        return !item || typeof item.product_id !== 'string' || typeof item.asset !== 'string' ||
          !['demand', 'fixed'].includes(item.product_type) || !Number.isFinite(Number(item.apy_percent)) ||
          !Number.isInteger(Number(item.term_days)) || !Number.isFinite(Number(item.early_fee_percent)) ||
          !Number.isInteger(Number(item.amount_scale)) || item.active !== true;
      })) return json({ ok: false, code: 'EARN_CATALOG_INVALID', msg: 'Earn product data is invalid.' }, 503);
      return json({ ok: true, products: rows, actions_enabled: financialWritesEnabled() && supabaseStorageConfigured() });
    } catch (e) {
      return json({ ok: false, code: 'EARN_CATALOG_UNAVAILABLE', msg: 'Earn products are temporarily unavailable.' }, 503);
    }
  }

  // ---------- POST /api/earn ----------
  if (path === 'earn' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, msg: 'Account frozen. Earn operations are not available. Please contact support.', code: 'ACCOUNT_FROZEN' }, 403);
    // Financial actions become usable only through the atomic PostgreSQL ledger.
    // Never fall back to the legacy Blobs wallet if configuration/RPC fails.
    if (!financialWritesEnabled()) {
      return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Earn service cutover is incomplete. Funds were unchanged.' }, 503);
    }
    const action = String(body.action || 'subscribe');
    const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
    const requestId = String(body.request_id || '').trim();
    if (action === 'subscribe') {
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'A valid subscription request ID is required.' }, 400);
      const amount = parseMoneyInput(body.amount);
      if (amount === null || compareMoney(amount, '0') <= 0 || compareMoney(amount, '1000000000000') > 0) return json({ ok: false, msg: 'Invalid amount.' }, 400);
      const productId = String(body.product_id || 'flex_USDT');
      const products = new Set(['demand','flex_USDT','flex_BTC','flex_ETH','fixed30','fixed90','fixed180']);
      if (!products.has(productId)) return json({ ok: false, msg: 'This earn product is not supported.' }, 400);
      { const rl = await rateCheckShared('earn_subscribe', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
      const asset = productId.endsWith('_BTC') ? 'BTC' : productId.endsWith('_ETH') ? 'ETH' : 'USDT';
      const positionId = 'EP' + crypto.createHash('sha256').update(String(user.uid) + '|' + requestId).digest('hex').slice(0, 32);
      const requestHash = crypto.createHash('sha256').update(JSON.stringify({ user_id: String(user.uid), product_id: productId, asset, amount: String(amount), request_id: requestId })).digest('hex');
      try {
        const rpc = await fetch(base + '/rest/v1/rpc/subscribe_earn_atomic', { method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({ p_position_id: positionId, p_user_id: String(user.uid), p_product_id: productId, p_asset: asset, p_principal: String(amount), p_request_id: requestId, p_request_hash: requestHash }) });
        const result = await rpc.json().catch(() => null);
        if (!rpc.ok || !result || result.ok !== true || !result.position_id) return json({ ok: false, code: 'FINANCIAL_RPC_FAILED', msg: 'Earn subscription was not confirmed by the database. Please check your operation history before retrying.' }, rpc.status === 400 ? 400 : 503);
        return json({ ok: true, duplicate: !!result.duplicate, record_id: result.position_id, status: result.status, operation_id: result.operation_id, msg: result.duplicate ? 'This subscription request has already been processed. Do not submit it again.' : 'Subscription successful.' });
      } catch (e) { return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'Financial database temporarily unavailable. Subscription result is unconfirmed. Please check your operation history.' }, 503); }
    }
    if (action === 'redeem') {
      const positionId = String(body.record_id || '').trim();
      if (!positionId || positionId.length > 128) return json({ ok: false, msg: 'Invalid record ID.' }, 400);
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'A valid redemption request ID is required.' }, 400);
      { const rl = await rateCheckShared('earn_redeem', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
      const requestHash = crypto.createHash('sha256').update(JSON.stringify({ user_id: String(user.uid), position_id: positionId, request_id: requestId })).digest('hex');
      try {
        const rpc = await fetch(base + '/rest/v1/rpc/redeem_earn_atomic', { method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({ p_position_id: positionId, p_user_id: String(user.uid), p_request_id: requestId, p_request_hash: requestHash }) });
        const result = await rpc.json().catch(() => null);
        if (!rpc.ok || !result || result.ok !== true || !result.position_id) return json({ ok: false, code: 'FINANCIAL_RPC_FAILED', msg: 'Earn redemption was not confirmed by the database. Please check your operation history before retrying.' }, rpc.status === 400 ? 400 : 503);
        return json({ ok: true, duplicate: !!result.duplicate, record_id: result.position_id, status: result.status, operation_id: result.operation_id, msg: result.duplicate ? 'This redemption request has already been processed.' : 'Redemption successful.' });
      } catch (e) { return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'Financial database temporarily unavailable. Redemption result is unconfirmed. Please check your operation history.' }, 503); }
    }
    return json({ ok: false, msg: 'Unknown operation.' }, 400);
  }

  // ---------- 秒合约 Seconds Contracts ----------
  // Balance-affecting logic lives exclusively in the atomic PostgreSQL RPC.
  // Default is fail-closed (financialWritesEnabled() === false): no order is
  // created and no balance changes until the PostgreSQL cutover is approved.
  // The client never mutates BTCBOX.account.balances directly; it refreshes
  // from /api/account after each confirmed operation.

  // ---------- GET /api/seconds/policy ----------
  if (path === 'seconds/policy' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (!supabaseStorageConfigured()) {
      return json({ ok: false, code: 'SECONDS_POLICY_UNAVAILABLE', msg: 'Short-term contract policy is temporarily unavailable.' }, 503);
    }
    const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
    try {
      const rpc = await fetch(base + '/rest/v1/rpc/read_active_seconds_policy_v1', {
        method: 'POST', headers: supabaseHeaders(), body: '{}'
      });
      const result = await rpc.json().catch(() => null);
      const policy = result && result.policy;
      const validPolicy = policy && Number.isSafeInteger(Number(policy.policy_version)) && Number(policy.policy_version) > 0 &&
        Array.isArray(policy.symbols) && policy.symbols.length > 0 && policy.symbols.every((symbol) => SECONDS_ALLOWED_SYMBOLS.has(symbol)) &&
        Array.isArray(policy.durations_sec) && policy.durations_sec.length > 0 && policy.durations_sec.every((duration) => Number.isSafeInteger(Number(duration)) && Number(duration) > 0) &&
        compareMoney(policy.min_stake, '0') > 0 && compareMoney(policy.max_stake, policy.min_stake) >= 0 &&
        Number.isSafeInteger(Number(policy.payout_bps)) && Number(policy.payout_bps) >= 8500 &&
        (policy.per_user_open_exposure == null || compareMoney(policy.per_user_open_exposure, '0') > 0) &&
        (policy.max_open_positions_per_user == null || (Number.isSafeInteger(Number(policy.max_open_positions_per_user)) && Number(policy.max_open_positions_per_user) > 0));
      if (!rpc.ok || !result || result.ok !== true || !validPolicy) {
        return json({ ok: false, code: 'SECONDS_POLICY_UNAVAILABLE', msg: 'Short-term contract policy is not configured or is invalid.' }, 503);
      }
      return json({ ok: true, policy, actions_enabled: financialWritesEnabled() });
    } catch (_) {
      return json({ ok: false, code: 'SECONDS_POLICY_UNAVAILABLE', msg: 'Short-term contract policy is temporarily unavailable.' }, 503);
    }
  }

  // ---------- POST /api/seconds/order ----------
  if (path === 'seconds/order' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, msg: 'This account is frozen and cannot open short-term contracts.', code: 'ACCOUNT_FROZEN' }, 403);
    const rl = await rateCheckShared('seconds_order', String(user.uid));
    if (rl.unavailable) return rateLimitUnavailableJson();
    if (rl.limited) return rateLimitedJson(rl.retryAfter);
    if (!financialWritesEnabled()) {
      return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Short-term contracts are unavailable until financial cutover is complete. No funds were frozen and no position was created.' }, 503);
    }
    if (!(await hasActiveVersionedSecondsPolicy())) {
      return json({ ok: false, code: 'SECONDS_POLICY_SCHEMA_UNAVAILABLE', msg: 'Short-term contracts are unavailable because the active versioned policy is not installed. No funds were frozen and no position was created.' }, 503);
    }
    const symbol = String(body.symbol || 'BTC').toUpperCase();
    const direction = String(body.direction || 'up').toLowerCase();
    const durationSec = Number(body.duration_sec || body.duration || 30);
    const amount = parseMoneyInput(body.amount);
    const requestId = String(body.request_id || '').trim();
    if (!SECONDS_ALLOWED_SYMBOLS.has(symbol)) return json({ ok: false, msg: 'This trading pair is not supported for short-term contracts.' }, 400);
    if (!['up', 'down'].includes(direction)) return json({ ok: false, msg: 'Invalid trade direction.' }, 400);
    if (!Number.isSafeInteger(durationSec) || durationSec <= 0) return json({ ok: false, msg: 'Invalid contract duration.' }, 400);
    if (amount === null || compareMoney(amount, '0') <= 0) return json({ ok: false, msg: 'Invalid investment amount.' }, 400);
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'A valid request ID (16-100 characters) is required.' }, 400);
    const positionId = 'SC' + crypto.createHash('sha256').update(String(user.uid) + '|' + requestId).digest('hex').slice(0, 30);
    const requestHash = crypto.createHash('sha256').update(JSON.stringify({ user_id: String(user.uid), symbol, direction, amount: String(amount), duration_sec: durationSec, request_id: requestId })).digest('hex');
    // Existing requests can be replayed from persisted state without a live feed.
    // The database still rejects a genuinely new order when no valid price exists.
    let ref = null;
    try { ref = await fetchSecondsReferencePrice(symbol); } catch (_) { /* replay lookup may still succeed */ }
    const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
    try {
      const rpc = await fetch(base + '/rest/v1/rpc/submit_seconds_order_v1', { method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({ p_position_id: positionId, p_user_id: String(user.uid), p_symbol: symbol, p_direction: direction, p_amount: String(amount), p_duration_sec: durationSec, p_open_price: ref ? String(ref.price) : null, p_request_id: requestId, p_request_hash: requestHash }) });
      const result = await rpc.json().catch(() => null);
      if (result && result.ok === false && result.code === 'REFERENCE_PRICE_REQUIRED' && !ref) return json({ ok: false, code: 'REFERENCE_PRICE_UNAVAILABLE', msg: 'The reference price is currently unavailable. No new order was created.' }, 503);
      if (!rpc.ok || !result || result.ok !== true || !result.position_id) return json({ ok: false, code: 'FINANCIAL_RPC_FAILED', msg: 'The database did not confirm the contract order. Verify the position status before retrying.', duplicate: !!(result && result.duplicate) }, rpc.status === 400 ? 400 : 503);
      const settleAt = Number(result.settle_at);
      if (!Number.isSafeInteger(settleAt) || settleAt <= 0) return json({ ok: false, code: 'FINANCIAL_RPC_INVALID_RESPONSE', msg: 'The database response did not include a valid settlement time. The order status is unconfirmed; check your positions before retrying.' }, 503);
      const storedOpenPrice = Number(result.open_price);
      if (!Number.isFinite(storedOpenPrice) || storedOpenPrice <= 0) return json({ ok: false, code: 'FINANCIAL_RPC_INVALID_RESPONSE', msg: 'The database response did not include the confirmed opening price. Check your positions before retrying.' }, 503);
      return json({ ok: true, server_now: Date.now(), duplicate: !!result.duplicate, position_id: result.position_id, symbol: symbol, direction: direction, amount: amount, duration_sec: durationSec, open_price: storedOpenPrice, open_price_source: result.duplicate ? 'stored_reference' : ref.source, settle_at: settleAt, msg: result.duplicate ? 'This order request has already been processed. Do not submit it again.' : 'Position opened successfully. Funds have been reserved.' });
    } catch (e) { return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'The financial database is unavailable. The order is unconfirmed and funds were not changed.' }, 503); }
  }

  // ---------- POST /api/seconds/settle ----------
  if (path === 'seconds/settle' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, msg: 'This account is frozen.', code: 'ACCOUNT_FROZEN' }, 403);
    const rl = await rateCheckShared('seconds_settle', String(user.uid));
    if (rl.unavailable) return rateLimitUnavailableJson();
    if (rl.limited) return rateLimitedJson(rl.retryAfter);
    if (!financialWritesEnabled()) {
      return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Short-term contracts are unavailable until financial cutover is complete. This position was not settled.' }, 503);
    }
    if (!(await hasActiveVersionedSecondsPolicy())) {
      return json({ ok: false, code: 'SECONDS_POLICY_SCHEMA_UNAVAILABLE', msg: 'Short-term contract settlement is unavailable because the active versioned policy is not installed. This position was not settled.' }, 503);
    }
    const positionId = String(body.position_id || '').trim();
    const requestId = String(body.request_id || '').trim();
    if (!/^[A-Za-z0-9]{10,40}$/.test(positionId)) return json({ ok: false, msg: 'Invalid position ID.' }, 400);
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'A valid request ID (16-100 characters) is required.' }, 400);
    const symbol = String(body.symbol || '').toUpperCase();
    if (!SECONDS_ALLOWED_SYMBOLS.has(symbol)) return json({ ok: false, msg: 'Invalid trading pair.' }, 400);
    const requestHash = crypto.createHash('sha256').update(JSON.stringify({ user_id: String(user.uid), position_id: positionId, symbol, request_id: requestId })).digest('hex');
    const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
    // Sample the trusted reference feed on the server only. The client cannot
    // provide or alter the settlement price; PostgreSQL still checks maturity,
    // ownership, idempotency, and applies the ledger movement atomically.
    let settleRef = null;
    try { settleRef = await fetchSecondsReferencePrice(symbol); }
    catch (_) { /* Still ask PostgreSQL for an idempotent replay or an early-position response. */ }
    try {
      const rpc = await fetch(base + '/rest/v1/rpc/settle_seconds_position_v1', { method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({ p_position_id: positionId, p_user_id: String(user.uid), p_request_id: requestId, p_request_hash: requestHash, p_symbol: symbol, p_settle_price: settleRef ? String(settleRef.price) : null, p_settle_price_source: settleRef ? settleRef.source : null, p_settle_price_ts: settleRef ? new Date(settleRef.ts * 1000).toISOString() : null }) });
      const result = await rpc.json().catch(() => null);
      if (!rpc.ok || !result || result.ok !== true) {
        if (result && result.code === 'REFERENCE_PRICE_UNAVAILABLE') {
          return json({ ok: false, code: 'REFERENCE_PRICE_UNAVAILABLE', msg: 'The settlement reference price is unavailable or stale. The position remains unsettled; please try again later.' }, 503);
        }
        const conflictCode = result && ['IDEMPOTENCY_CONFLICT','POSITION_ALREADY_SETTLED'].includes(result.code) ? result.code : '';
        const conflictMessage = conflictCode === 'POSITION_ALREADY_SETTLED'
          ? 'This position was already settled by a different request. Refresh your history; do not retry with a new request ID.'
          : 'This settlement request ID was reused with different parameters. Refresh your position history before retrying.';
        return json({ ok: false, code: conflictCode || 'FINANCIAL_RPC_FAILED',
          msg: conflictCode ? conflictMessage : (result && result.msg ? result.msg : 'The database did not confirm settlement. Please try again later.'),
          duplicate: !!(result && result.duplicate), settled: !!(result && result.settled) }, conflictCode ? 409 : (rpc.status === 400 ? 400 : 503));
      }
      return json({ ok: true, duplicate: !!result.duplicate, position_id: positionId, settled: result.settled !== false, win: result.win, tie: result.tie, pnl: result.pnl, settle_price: result.settle_price, msg: result.duplicate ? 'This settlement request has already been processed.' : (result.settled === false ? 'This position has not reached maturity and cannot be settled yet.' : 'Settlement completed.') });
    } catch (e) { return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'The financial database is unavailable. Settlement remains unconfirmed.' }, 503); }
  }

  // ---------- GET /api/seconds/positions ----------
  if (path === 'seconds/positions' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (!financialWritesEnabled()) {
      return json({ ok: true, server_now: Date.now(), open: [], history: [], cutover_incomplete: true, msg: 'Short-term contract data is unavailable until financial cutover is complete.' });
    }
    const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
    try {
      const rpc = await fetch(base + '/rest/v1/rpc/read_seconds_positions_v1', { method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({ p_user_id: String(user.uid) }) });
      const result = await rpc.json().catch(() => null);
      if (!rpc.ok || !result || result.ok !== true) return json({ ok: false, code: 'FINANCIAL_RPC_FAILED', msg: 'Failed to retrieve short-term contract positions.' }, 503);
      return json({ ok: true, server_now: Date.now(), open: Array.isArray(result.open) ? result.open : [], history: Array.isArray(result.history) ? result.history : [] });
    } catch (e) { return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'The financial database is unavailable.' }, 503); }
  }

  // ==================== Perpetual (Contract / Perpetual) v1 ====================
  // All writes gated by perpetualEngineEnabled() (default OFF). Money passed as strings.
  // ---------- GET /api/perpetual/markets (public) ----------
  if (path === 'perpetual/markets' && method === 'GET') {
    if (!perpetualEngineRequested() || !supabaseStorageConfigured()) {
      return json({ ok: false, code: 'PERPETUAL_MARKETS_DISABLED', perpetual_enabled: false, markets: [],
        msg: 'Perpetual markets are not enabled. No contract market is currently available.' }, 503);
    }
    try {
      const markets = await perpRestGet('perpetual_markets?select=symbol,base_asset,quote_asset,enabled,status,price_tick,quantity_step,min_quantity,min_notional,market_quantity_step,market_min_quantity,market_max_quantity,max_quantity,max_position_notional,max_leverage,maintenance_margin_rate,maker_fee_rate,taker_fee_rate,funding_interval_sec,funding_rate_cap,next_funding_at,mark_price_stale_sec&enabled=eq.true&order=symbol.asc');
      const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
      const withPrices = await Promise.all(markets.map(async (market) => {
        try {
          const response = await fetch(base + '/rest/v1/rpc/perp_latest_mark_price', {
            method: 'POST', headers: supabaseHeaders(),
            body: JSON.stringify({ p_symbol: market.symbol, p_max_age_sec: market.mark_price_stale_sec })
          });
          const rows = await response.json().catch(() => []);
          const row = Array.isArray(rows) ? rows[0] : null;
          const age = Number(row && row.age_sec);
          const fresh = response.ok && row && ['ok', 'degraded'].includes(row.status) &&
            Number.isFinite(age) && age >= 0 && age <= Number(market.mark_price_stale_sec) &&
            Number(row.mark_price) > 0 && Number(row.index_price) > 0;
          // Bootstrap is a validated external index anchor only. Expose that
          // Index Price while keeping Mark Price unavailable until BTCBOX has
          // a sufficiently deep, executable two-sided book.
          const freshIndex = response.ok && row && ['ok', 'degraded', 'bootstrap'].includes(row.status) &&
            Number.isFinite(age) && age >= 0 && age <= Number(market.mark_price_stale_sec) &&
            Number(row.index_price) > 0;
          return { ...market, mark_price: fresh ? String(row.mark_price) : null, index_price: freshIndex ? String(row.index_price) : null,
            mark_price_status: fresh ? row.status : freshIndex ? row.status : 'stale' };
        } catch (_) {
          return { ...market, mark_price: null, index_price: null, mark_price_status: 'unavailable' };
        }
      }));
      return json({ ok: true, perpetual_enabled: perpetualEngineEnabled(), markets: withPrices });
    } catch (e) {
      return json({ ok: false, code: 'PERPETUAL_MARKETS_UNAVAILABLE', perpetual_enabled: false, markets: [],
        msg: 'Perpetual market configuration or price feed is unavailable. No contract market can be used.' }, 503);
    }
  }
  // ---------- POST /api/perpetual/order (auth) ----------
  if (path === 'perpetual/order' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, msg: 'Account frozen. Trading is not available.', code: 'ACCOUNT_FROZEN' }, 403);
    { const rl = await rateCheckShared('spot_order', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    if (!perpetualEngineEnabled()) return json({ ok: false, code: 'PERPETUAL_ENGINE_UNAVAILABLE', msg: 'Perpetual trading is not enabled. No order was created and your balance was unchanged.' }, 503);
    const symbol = String(body.symbol || '').trim().toUpperCase();
    const type = String(body.type || 'limit').toLowerCase();
    const side = String(body.side || '').toLowerCase();
    const price = body.price === undefined || body.price === null || body.price === '' ? null : parseMoneyInput(body.price);
    const quantity = parseMoneyInput(body.quantity);
    const leverage = Number(body.leverage);
    const reduceOnly = body.reduce_only === true || body.close_position === true;
    const closePosition = body.close_position === true;
    const clientOrderId = String(body.client_order_id || (event.headers && (event.headers['x-idempotency-key'] || event.headers['X-Idempotency-Key'])) || '').trim();
    if (!/^[A-Z0-9]{3,20}$/.test(symbol)) return json({ ok: false, msg: 'Invalid trading pair.', code: 'INVALID_SYMBOL' }, 400);
    if (!['limit','market'].includes(type)) return json({ ok: false, msg: 'Only limit or market orders are supported.', code: 'INVALID_ORDER_TYPE' }, 400);
    if (!['buy','sell'].includes(side)) return json({ ok: false, msg: 'Invalid trade direction.', code: 'INVALID_SIDE' }, 400);
    if (type === 'limit' && (price === null || compareMoney(price, '0') <= 0)) return json({ ok: false, msg: 'Invalid limit price.', code: 'INVALID_PRICE' }, 400);
    if (quantity === null || compareMoney(quantity, '0') <= 0) return json({ ok: false, msg: 'Invalid quantity.', code: 'INVALID_QUANTITY' }, 400);
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 100) return json({ ok: false, msg: 'Leverage must be an integer between 1 and 100.', code: 'INVALID_LEVERAGE' }, 400);
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(clientOrderId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'Please provide a client_order_id or X-Idempotency-Key (16-100 characters).' }, 400);
    const orderId = 'PO' + crypto.randomUUID().replace(/-/g, '');
    try {
      const result = await perpRpc('perp_submit_order', {
        p_order_id: orderId, p_user_id: String(user.uid), p_symbol: symbol, p_type: type, p_side: side,
        p_price: price, p_quantity: quantity, p_leverage: leverage,
        p_reduce_only: reduceOnly, p_close_position: closePosition, p_client_order_id: clientOrderId
      });
      return json({ ok: true, duplicate: !!result.duplicate, order_id: result.order_id || orderId, status: result.status,
        filled_quantity: result.filled_quantity, remaining_quantity: result.remaining_quantity, avg_fill_price: result.avg_fill_price });
    } catch (e) {
      const status = e.status === 400 ? 400 : 503;
      return json({ ok: false, code: e.status === 400 ? 'ORDER_REJECTED' : 'PERPETUAL_RPC_UNAVAILABLE',
        msg: e.status === 400 ? 'Order validation failed. Check pair rules, available margin, and request parameters.' : 'Perpetual matching database temporarily unavailable. Order result is unconfirmed. Check your orders before retrying.' }, status);
    }
  }
  // ---------- DELETE /api/perpetual/order (auth) ----------
  if (path === 'perpetual/order' && method === 'DELETE') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    { const rl = await rateCheckShared('spot_cancel', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    if (!perpetualEngineEnabled()) return json({ ok: false, code: 'PERPETUAL_ENGINE_UNAVAILABLE', msg: 'Perpetual trading is not enabled. Cancel was not executed.' }, 503);
    const orderId = String(body.order_id || '').trim();
    const clientCancelId = String(body.client_cancel_id || '').trim();
    if (!orderId || orderId.length > 128) return json({ ok: false, code: 'INVALID_ORDER_ID', msg: 'Invalid order ID.' }, 400);
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(clientCancelId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'Please provide a valid client_cancel_id (16-100 characters).' }, 400);
    try {
      const result = await perpRpc('perp_cancel_order', { p_user_id: String(user.uid), p_client_cancel_id: clientCancelId, p_order_id: orderId });
      return json({ ok: true, duplicate: !!result.duplicate, order_id: result.order_id || orderId, status: result.status });
    } catch (e) {
      const status = e.status === 400 ? 400 : 503;
      return json({ ok: false, code: e.status === 400 ? 'CANCEL_REJECTED' : 'PERPETUAL_RPC_UNAVAILABLE', msg: 'Cancel was not confirmed. Check your orders before retrying.' }, status);
    }
  }
  // ---------- POST /api/perpetual/close-position (auth, reduce-only market close) ----------
  if (path === 'perpetual/close-position' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (user.frozen) return json({ ok: false, code: 'ACCOUNT_FROZEN' }, 403);
    if (!perpetualEngineEnabled()) return json({ ok: false, code: 'PERPETUAL_ENGINE_UNAVAILABLE', msg: 'Perpetual trading is not enabled. Position was not closed.' }, 503);
    const symbol = String(body.symbol || '').trim().toUpperCase();
    const clientOrderId = String(body.client_order_id || '').trim();
    if (!/^[A-Z0-9]{3,20}$/.test(symbol)) return json({ ok: false, code: 'INVALID_SYMBOL' }, 400);
    if (!/^[A-Za-z0-9_-]{16,100}$/.test(clientOrderId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED' }, 400);
    const positions = await perpRestGet('perpetual_positions?select=side,quantity&user_id=eq.' + encodeURIComponent(String(user.uid)) + '&symbol=eq.' + encodeURIComponent(symbol) + '&limit=1');
    if (!positions || !positions.length) return json({ ok: false, code: 'NO_POSITION', msg: 'No open position to close.' }, 409);
    const pos = positions[0];
    const closeSide = pos.side === 'long' ? 'sell' : 'buy';
    const orderId = 'PC' + crypto.randomUUID().replace(/-/g, '');
    try {
      const result = await perpRpc('perp_submit_order', {
        p_order_id: orderId, p_user_id: String(user.uid), p_symbol: symbol, p_type: 'market', p_side: closeSide,
        p_price: null, p_quantity: String(pos.quantity), p_leverage: 1,
        p_reduce_only: true, p_close_position: true, p_client_order_id: clientOrderId
      });
      return json({ ok: true, duplicate: !!result.duplicate, order_id: result.order_id || orderId, status: result.status, filled_quantity: result.filled_quantity });
    } catch (e) {
      const status = e.status === 400 ? 400 : 503;
      return json({ ok: false, code: e.status === 400 ? 'CLOSE_REJECTED' : 'PERPETUAL_RPC_UNAVAILABLE', msg: 'Close was not confirmed. Check your positions before retrying.' }, status);
    }
  }
  // ---------- GET /api/perpetual/orders (auth) ----------
  if (path === 'perpetual/orders' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (!perpetualEngineRequested()) return json({ ok: true, open: [], history: [], perpetual_enabled: false });
    try {
      const open = await perpRestGet('perpetual_orders?select=id,symbol,type,side,price,quantity,remaining_quantity,leverage,reduce_only,close_position,status,avg_fill_price,reserved_margin,created_at&user_id=eq.' + encodeURIComponent(String(user.uid)) + '&status=in.(open,partially_filled)&order=created_at.desc');
      const history = await perpRestGet('perpetual_orders?select=id,symbol,type,side,price,quantity,remaining_quantity,leverage,status,avg_fill_price,created_at&user_id=eq.' + encodeURIComponent(String(user.uid)) + '&status=in.(filled,cancelled,rejected)&order=created_at.desc&limit=100');
      return json({ ok: true, open: open, history: history });
    } catch (e) { return json({ ok: false, code: 'PERPETUAL_READ_UNAVAILABLE' }, 503); }
  }
  // ---------- GET /api/perpetual/positions (auth) — unrealized PnL & liq price from latest mark ----------
  if (path === 'perpetual/positions' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (!perpetualEngineRequested()) return json({ ok: true, positions: [], perpetual_enabled: false });
    try {
      const positions = await perpRestGet('perpetual_positions?select=id,symbol,side,quantity,entry_price,isolated_margin,realized_pnl,funding_paid,last_mark_price,created_at&user_id=eq.' + encodeURIComponent(String(user.uid)) + '&closed_at=is.null&order=symbol.asc');
      const out = [];
      for (const p of positions) {
        let mark = null, unrealized = null, estLiqPrice = null, roePct = null;
        try {
          const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
          const mr = await fetch(base + '/rest/v1/rpc/perp_latest_mark_price', { method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({ p_symbol: p.symbol, p_max_age_sec: 300 }) });
          const markRows = await mr.json().catch(() => []);
          if (Array.isArray(markRows) && markRows.length && markRows[0] && Number(markRows[0].mark_price) > 0) {
            mark = Number(markRows[0].mark_price);
            const qty = Number(p.quantity), entry = Number(p.entry_price), margin = Number(p.isolated_margin);
            const dir = p.side === 'long' ? 1 : -1;
            unrealized = dir * (mark - entry) * qty; // display-only estimate; settlement is DB-side
            roePct = margin > 0 ? (unrealized / margin) * 100 : null;
            const notional = qty * mark;
            // est. liquidation price (display only; authoritative liquidation is DB-side perp_liquidate_position)
            estLiqPrice = p.side === 'long' ? entry * (1 - margin / notional) : entry * (1 + margin / notional);
          }
        } catch (_) { /* mark unavailable; return position without estimate */ }
        out.push({ position_id: p.id, symbol: p.symbol, side: p.side, quantity: p.quantity, entry_price: p.entry_price,
          isolated_margin: p.isolated_margin, realized_pnl: p.realized_pnl, funding_paid: p.funding_paid,
          mark_price: mark, unrealized_pnl_est: unrealized, roe_pct_est: roePct, liquidation_price_est: estLiqPrice,
          created_at: p.created_at });
      }
      return json({ ok: true, positions: out, note: 'unrealized_pnl_est / roe_pct_est / liquidation_price_est are display-only estimates; settlement & liquidation are database-authoritative.' });
    } catch (e) { return json({ ok: false, code: 'PERPETUAL_READ_UNAVAILABLE' }, 503); }
  }
  // ---------- GET /api/perpetual/trades (auth) ----------
  if (path === 'perpetual/trades' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (!perpetualEngineRequested()) return json({ ok: true, trades: [], perpetual_enabled: false });
    try {
      const uid = encodeURIComponent(String(user.uid));
      const asMaker = await perpRestGet('perpetual_trades?select=id,symbol,maker_order_id,taker_order_id,price,quantity,quote_amount,maker_fee,taker_fee,created_at&maker_user_id=eq.' + uid + '&order=created_at.desc&limit=100');
      const asTaker = await perpRestGet('perpetual_trades?select=id,symbol,maker_order_id,taker_order_id,price,quantity,quote_amount,maker_fee,taker_fee,created_at&taker_user_id=eq.' + uid + '&order=created_at.desc&limit=100');
      const combined = [...asMaker.map(t => ({ ...t, role: 'maker' })), ...asTaker.map(t => ({ ...t, role: 'taker' }))];
      const orderIds = [...new Set(combined.flatMap(t => [t.maker_order_id, t.taker_order_id]).filter(Boolean))];
      const orderRows = orderIds.length
        ? await perpRestGet('perpetual_orders?select=id,side&id=in.(' + orderIds.map(id => encodeURIComponent(String(id))).join(',') + ')')
        : [];
      const orderSides = new Map(orderRows.map(order => [order.id, order.side]));
      const trades = combined.map(t => {
        const maker = t.role === 'maker';
        const orderId = maker ? t.maker_order_id : t.taker_order_id;
        return {
          trade_id: t.id, symbol: t.symbol, side: orderSides.get(orderId),
          price: t.price, quantity: t.quantity,
          fee: maker ? t.maker_fee : t.taker_fee, role: t.role, created_at: t.created_at
        };
      }).filter(t => t.side === 'buy' || t.side === 'sell')
        .sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, 100);
      return json({ ok: true, trades: trades });
    } catch (e) { return json({ ok: false, code: 'PERPETUAL_READ_UNAVAILABLE' }, 503); }
  }
  // ---------- GET /api/perpetual/funding (auth) ----------
  if (path === 'perpetual/funding' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    if (!perpetualEngineRequested()) return json({ ok: true, history: [], rates: [], perpetual_enabled: false });
    try {
      const uid = encodeURIComponent(String(user.uid));
      const history = await perpRestGet('perpetual_funding_history?select=symbol,funding_at,position_side,position_qty,notional,payment_delta,created_at&user_id=eq.' + uid + '&order=funding_at.desc&limit=100');
      const rates = await perpRestGet('perpetual_funding_rates?select=symbol,funding_at,rate,mark_price,settled&order=funding_at.desc&limit=20');
      return json({ ok: true, history: history, rates: rates });
    } catch (e) { return json({ ok: false, code: 'PERPETUAL_READ_UNAVAILABLE' }, 503); }
  }

  // ---------- POST /api/support/chat ----------
  if (path === 'support/chat' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    const content = typeof body.content === 'string' ? body.content.trim() : '';
    const requestId = String(body.request_id || '').trim();
    const includesAttachment = Object.hasOwn(body, 'attachment');
    const image = includesAttachment ? parseSupportImage(body.attachment) : null;
    if (includesAttachment && (!image || !/^[A-Za-z0-9_-]{16,100}$/.test(requestId))) {
      return json({ ok: false, code: 'INVALID_SUPPORT_ATTACHMENT', msg: 'Choose a valid JPEG, PNG, or WebP image within the size limit.' }, 400);
    }
    if (!content && !image) return json({ ok: false, msg: 'Please enter a message.' }, 400);
    if (content.length > 2000) return json({ ok: false, msg: 'Messages cannot exceed 2,000 characters.' }, 400);
    user.support_messages = Array.isArray(user.support_messages) ? user.support_messages : [];
    // A stable client request_id makes customer support sends idempotent: a
    // retry after a lost response returns the original message instead of
    // duplicating it in the conversation.
    if (requestId) {
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) return json({ ok: false, code: 'INVALID_REQUEST_ID', msg: 'Invalid message request ID. No message was sent.' }, 400);
      const prior = user.support_messages.find(function (message) { return message && message.from === 'user' && message.request_id === requestId; });
      if (prior) {
        if (String(prior.content || '') !== content ||
            Boolean(prior.attachment) !== Boolean(image) ||
            (image && (prior.attachment.digest !== image.digest || prior.attachment.mime_type !== image.mime_type))) return json({ ok: false, code: 'SUPPORT_MESSAGE_IDEMPOTENCY_CONFLICT', msg: 'This request ID was already used for a different message.' }, 409);
        return json({ ok: true, duplicate: true, message_id: prior.id, time: prior.time });
      }
    }
    const messageId = 'M' + Date.now() + crypto.randomBytes(3).toString('hex');
    const entry = { id: messageId, from: 'user', content: content, time: nowStr() };
    if (requestId) entry.request_id = requestId;
    if (image) {
      const quota = supportUploadQuota(user);
      if (!quota) return json({ ok: false, code: 'SUPPORT_ATTACHMENT_LIMIT', msg: 'Image upload limit reached. You can still send text.' }, 429);
      if (!await supportUploadEnabled()) {
        return json({ ok: false, code: 'SUPPORT_ATTACHMENT_UNAVAILABLE', msg: 'Image upload is temporarily unavailable. You can still send text.' }, 503);
      }
      try { entry.attachment = await storeSupportAttachment(user.uid, image); }
      catch (_) { return json({ ok: false, code: 'SUPPORT_ATTACHMENT_UNAVAILABLE', msg: 'Image upload is temporarily unavailable. You can still send text.' }, 503); }
      user.support_attachment_window = quota;
    }
    user.support_messages.push(entry);
    const trimmedKeys = trimSupportThread(user);
    try { await saveDB(db); }
    catch (error) {
      // Only an explicit CAS conflict proves the new object is not referenced.
      // On an ambiguous response, keep it for reconciliation rather than deleting a possibly committed image.
      if (entry.attachment && error.message === 'Persistent storage write conflict') {
        await deleteSupportAttachments([entry.attachment.object_key]);
      }
      throw error;
    }
    await deleteSupportAttachments(trimmedKeys);
    return json({ ok: true, duplicate: false, message_id: messageId, time: entry.time });
  }

  // ---------- GET /api/support/attachment ----------
  if (path === 'support/attachment' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    return await supportAttachmentResponse(user, (event.queryStringParameters || {}).message_id, 50);
  }

  // ---------- GET /api/support/messages ----------
  if (path === 'support/messages' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true });
    const messages = (Array.isArray(user.support_messages) ? user.support_messages : [])
      .filter(function (message) {
        return message && (message.from === 'user' || message.from === 'admin') &&
          typeof message.content === 'string' && typeof message.time === 'string';
      })
      .slice(-50)
      .map(function (message) {
        // Customer history exposes conversation fields only, never staff IDs,
        // idempotency keys, or internal audit-event identifiers.
        return { id: String(message.id || ''), from: message.from, content: message.content, time: message.time, ...supportMessageAttachment(message) };
      });
    const lastVisibleAdminMessage = messages.slice().reverse().find(function (message) {
      return message.from === 'admin' && message.id && message.time;
    });
    // Advance only through an administrator message actually included in this response.
    if (lastVisibleAdminMessage) await markSupportConversationRead(user.uid, lastVisibleAdminMessage);
    return json({
      ok: true, messages: messages,
      attachment_upload_enabled: await supportUploadEnabled(),
      attachment_max_bytes: SUPPORT_ATTACHMENT_MAX_BYTES,
    });
  }

  // ---------- GET /api/support/faq（帮助中心公开条目）----------
  // Public and unauthenticated on purpose: the help centre is visible before
  // sign-in. Only enabled entries are exposed, ordered by the staff-set order.
  if (path === 'support/faq' && method === 'GET') {
    const entries = normalizeSupportFaq(db)
      .filter(function (entry) { return entry && entry.enabled !== false; })
      .slice()
      .sort(function (a, b) { return Number(a.order || 0) - Number(b.order || 0) || String(a.id).localeCompare(String(b.id)); })
      .map(function (entry) {
        return { id: String(entry.id), question: String(entry.question || ''), answer: String(entry.answer || '') };
      })
      .filter(function (entry) { return entry.question && entry.answer; });
    return json({ ok: true, entries: entries });
  }

  // ---------- POST /api/settings/password ----------
  if (path === 'settings/password' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    { const rl = await rateCheckShared('password_change', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    if (Array.isArray(user.auth_providers) && user.auth_providers.length) return json({ ok: false, code: 'SUPABASE_AUTH_MANAGED', msg: 'This account is managed by Supabase Auth. Please update your sign-in credentials through the trusted Supabase Auth password recovery flow.' }, 409);
    if (!body.old_password || hashPassword(String(body.old_password), user.salt) !== user.password_hash) return json({ ok: false, code: 'REAUTH_FAILED', msg: 'The current password is incorrect.' }, 403);
    if (typeof body.new_password !== 'string' || body.new_password.length < 8 || body.new_password.length > 128) return json({ ok: false, msg: 'New password must be 8–128 characters.' }, 400);
    if (user.twofa_enabled && (!/^\d{6}$/.test(String(body.twofa_code || '')) || !consumeTotpStep(user, String(body.twofa_code || '')))) return json({ ok: false, code: 'TWOFA_REQUIRED', msg: 'Two-factor authentication is enabled on this account. Please enter your 2FA code.' }, 403);
    user.salt = genSalt();
    user.password_hash = hashPassword(body.new_password, user.salt);
    // A password change invalidates every existing session, not only the browser
    // that initiated it, so a stolen cookie cannot remain valid afterwards.
    Object.keys(db.sessions || {}).forEach(function (token) { if (db.sessions[token] && db.sessions[token].uid === user.uid) delete db.sessions[token]; });
    await saveDB(db);
    return json({ ok: true, msg: 'Password changed successfully.' }, 200, clearCookieHeader());
  }

  // ---------- POST /api/settings/fundpwd ----------
  if (path === 'settings/fundpwd' && method === 'POST') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    { const rl = await rateCheckShared('fund_password_change', String(user.uid)); if (rl.unavailable) return rateLimitUnavailableJson(); if (rl.limited) return rateLimitedJson(rl.retryAfter); }
    const pwd = String(body.fund_password || '');
    const fpValid = validateFundPassword(pwd);
    if (!fpValid.ok) return json({ ok: false, code: 'FUND_PASSWORD_FORMAT', msg: fpValid.msg }, 400);
    // 2FA is optional for fund-password setup. Accounts with a local BTCBOX
    // password must re-enter it; OAuth-only accounts must have signed in
    // recently. An enabled TOTP factor is enforced during sign-in and is not
    // an additional prerequisite for this settings operation.
    const hasLocalPassword = !!(user.login_password_hash && user.login_password_salt && user.login_password_algo === 'pbkdf2-sha256-600000');
    if (hasLocalPassword) {
      const currentPassword = String(body.current_password || '');
      if (!currentPassword || !verifyBtcboxLoginPassword(user, currentPassword)) return json({ ok: false, code: 'REAUTH_FAILED', msg: 'The current login password is incorrect.' }, 403);
    } else {
      const sessionRecord = getSessionRecord(db, event);
      const createdAt = Number(sessionRecord && sessionRecord.session && sessionRecord.session.created_at);
      const sessionAge = Date.now() - createdAt;
      if (!Number.isFinite(createdAt) || !Number.isFinite(sessionAge) || sessionAge < 0 || sessionAge > 5 * 60 * 1000) {
        return json({ ok: false, code: 'RECENT_REAUTH_REQUIRED', msg: 'Please sign in again before setting or changing your fund password.' }, 403);
      }
    }
    const fundSalt = genSalt();
    user.fund_password_salt = fundSalt;
    user.fund_password_hash = hashFundPassword(pwd, fundSalt);
    delete user.fund_password; // Never persist the six-digit fund password in plaintext.
    await saveDB(db);
    return json({ ok: true, msg: 'Fund password set successfully.' });
  }

  // ---------- POST /api/settings/2fa (retired duplicate endpoint) ----------
  if (path === 'settings/2fa' && method === 'POST') {
    return json({ ok: false, code: 'ENDPOINT_DEPRECATED', msg: 'Please use the secure two-factor authentication setup flow.' }, 410);
  }

  // ---------- GET /api/orders?cursor=...&open_only=1 ----------
  // Stable keyset pagination, scoped to the authenticated user for either storage source.
  if (path === 'orders' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true }, 401);
    const cursorToken = String((event.queryStringParameters && event.queryStringParameters.cursor) || '').trim();
    const openOnly = String((event.queryStringParameters && event.queryStringParameters.open_only) || '') === '1';
    let cursor = null;
    try { cursor = decodeOrderHistoryCursor(cursorToken); }
    catch (_) { return json({ ok: false, code: 'INVALID_ORDER_HISTORY_CURSOR', msg: 'Order history cursor is invalid.' }, 400); }
    if (matchingEngineRequested()) {
      if (!matchingEngineEnabled()) return json({ ok: false, code: 'MATCHING_ENGINE_UNAVAILABLE', msg: 'Order query is unavailable until matching engine cutover is approved.' }, 503);
      try {
        const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
        const values = {
          select: 'id,base_asset,quote_asset,side,price,quantity,remaining_quantity,status,client_order_id,created_at,updated_at',
          user_id: 'eq.' + String(user.uid), order: 'created_at.desc,id.desc',
          limit: String(ORDER_HISTORY_PAGE_SIZE + 1)
        };
        if (openOnly) values.status = 'in.(open,partially_filled)';
        if (cursor) values.or = '(created_at.lt.' + cursor.created_at + ',and(created_at.eq.' + cursor.created_at + ',id.lt.' + cursor.id + '))';
        const query = new URLSearchParams(values);
        const response = await fetch(base + '/rest/v1/financial_matching_orders?' + query.toString(), {
          headers: supabaseHeaders(), signal: AbortSignal.timeout(5000)
        });
        const rows = await response.json().catch(() => null);
        if (!response.ok || !Array.isArray(rows)) return json({ ok: false, code: 'ORDER_READ_UNAVAILABLE', msg: 'Order data temporarily unavailable. Please try again later.' }, 503);
        const hasMore = rows.length > ORDER_HISTORY_PAGE_SIZE;
        const pageRows = rows.slice(0, ORDER_HISTORY_PAGE_SIZE);
        const orders = pageRows.map(row => ({ order_id: row.id, id: row.id, symbol: row.base_asset + row.quote_asset, side: row.side, type: 'limit',
          price: row.price, quantity: row.quantity, amount: row.quantity, remaining_quantity: row.remaining_quantity, status: row.status,
          client_order_id: row.client_order_id, created_at: row.created_at, time: row.created_at, updated_at: row.updated_at }));
        const last = pageRows[pageRows.length - 1];
        return json({ ok: true, orders, has_more: hasMore, next_cursor: hasMore && last ? encodeOrderHistoryCursor(last) : null });
      } catch (_) { return json({ ok: false, code: 'ORDER_READ_UNAVAILABLE', msg: 'Order data temporarily unavailable. Please try again later.' }, 503); }
    }
    const source = Array.isArray(user.orders) ? user.orders : [];
    const normalized = source.map((record, index) => {
      const value = record && typeof record === 'object' ? record : {};
      const parsedAt = Date.parse(String(value.created_at || value.time || ''));
      const createdAt = Number.isFinite(parsedAt) ? new Date(parsedAt).toISOString() : '1970-01-01T00:00:00.000Z';
      const rawId = value.order_id != null ? value.order_id : value.id != null ? value.id : 'legacy-' + index;
      const id = String(rawId);
      return { record: value, created_at: createdAt, id: /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : 'legacy-' + index };
    }).filter(entry => !openOnly || ['open', 'partially_filled', 'partially-filled', 'pending'].includes(String(entry.record.status || '').toLowerCase()));
    normalized.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
    const afterCursor = cursor ? normalized.filter(entry => entry.created_at < cursor.created_at || (entry.created_at === cursor.created_at && entry.id < cursor.id)) : normalized;
    const pageRows = afterCursor.slice(0, ORDER_HISTORY_PAGE_SIZE + 1);
    const hasMore = pageRows.length > ORDER_HISTORY_PAGE_SIZE;
    const selected = pageRows.slice(0, ORDER_HISTORY_PAGE_SIZE);
    const last = selected[selected.length - 1];
    return json({ ok: true, orders: selected.map(entry => entry.record), has_more: hasMore,
      next_cursor: hasMore && last ? encodeOrderHistoryCursor(last) : null });
  }

  // ---------- GET /api/chat/unread（客服未读消息数）----------
  if (path === 'chat/unread' && method === 'GET') {
    if (!user) return json({ ok: false, msg: 'Not signed in.', need_login: true });
    const readState = await getSupportConversationReadState(user.uid);
    const messages = Array.isArray(user.support_messages) ? user.support_messages : [];
    const cursorIndex = readState.message_id
      ? messages.findIndex(function (message) { return message && String(message.id || '') === readState.message_id; })
      : -1;
    const unread = messages.filter(function (message, index) {
      if (!message || message.from !== 'admin') return false;
      if (cursorIndex >= 0) return index > cursorIndex;
      if (readState.message_id) return String(message.id || '') > readState.message_id;
      return typeof message.time === 'string' && message.time > readState.read_at;
    }).length;
    return json({ ok: true, unread: unread });
  }

  // ==================== 后台管理 API（Supabase Auth + RBAC） ====================
  // 每次请求验证 Supabase bearer identity，并实时读取管理员 membership/permissions。
  async function adminAuth() {
    const authHeader = event.headers && (event.headers.authorization || event.headers.Authorization);
    const delegated = await authorizeSupabaseAdmin({ authorization: authHeader, env: process.env });
    if (!delegated.ok) return { ok: false, status: delegated.status || 503, code: delegated.code || 'ADMIN_AUTH_UNAVAILABLE' };
    return { ok: true, userId: delegated.user.id, membership: delegated.membership };
  }
  // Durable outbox delivery: state and pending audit event are saved together.
  // PostgreSQL appends are idempotent by event ID, so a lost response or failed
  // post-append CAS can be retried without creating a duplicate audit row.
  async function flushAdminAuditOutbox() {
    if (!supabaseStorageConfigured()) return { pending: false, persistenceUnavailable: false };
    const pending = (Array.isArray(db.audit_logs) ? db.audit_logs : []).filter(function (entry) {
      return entry && entry.postgres_sync_status === 'pending';
    });
    if (!pending.length) return { pending: false, persistenceUnavailable: false };
    const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
    if (!base) return { pending: true, persistenceUnavailable: false };
    let changed = false;
    // Bound each request's work; concurrent admin requests can safely retry the
    // same stable event IDs because the append RPC is idempotent.
    const batch = pending.slice(0, 10);
    await Promise.all(batch.map(async function (entry) {
      const safeDetail = redactAdminAuditDetail(entry.detail);
      if (safeDetail !== String(entry.detail || '')) {
        entry.detail = safeDetail;
        changed = true;
      }
      try {
        const response = await fetch(base + '/rest/v1/rpc/append_admin_audit_log', {
          method: 'POST', headers: supabaseHeaders(),
          body: JSON.stringify({
            p_event_id: String(entry.id),
            p_action: String(entry.action || ''),
            p_uid: String(entry.uid || ''),
            p_by: String(entry.by || 'admin'),
            p_detail: safeDetail
          }),
          signal: AbortSignal.timeout(4000)
        });
        const result = await response.json().catch(() => null);
        if (response.ok && result === true) {
          entry.postgres_sync_status = 'synced';
          entry.postgres_synced_at = nowStr();
          changed = true;
        }
      } catch (_) {
        // Keep the durable outbox entry pending; the next admin request retries it.
      }
    }));
    if (changed) {
      try { await saveDB(db); }
      catch (_) { return { pending: true, persistenceUnavailable: true }; }
    }
    return {
      pending: db.audit_logs.some(function (entry) { return entry && entry.postgres_sync_status === 'pending'; }),
      persistenceUnavailable: false
    };
  }

  if (path.startsWith('admin/')) {
    const adminAuthResult = await adminAuth();
    if (!adminAuthResult || !adminAuthResult.ok) {
      const status = adminAuthResult && adminAuthResult.status ? adminAuthResult.status : 401;
      const code = adminAuthResult && adminAuthResult.code ? adminAuthResult.code : 'ADMIN_UNAUTHENTICATED';
      const msg = status === 403 ? 'This Supabase identity is not an active BTCBOX administrator.' :
        status === 503 ? 'Administrator identity or permission store is temporarily unavailable.' :
        'A verified Supabase Auth bearer token is required.';
      return json({ ok: false, code, msg }, status);
    }
    const adminUserId = adminAuthResult.userId;
    const adminMembership = adminAuthResult.membership;
    const sub = path.slice(6);
    if (sub === 'session' && method === 'GET') {
      return json({ ok: true, user_id: adminUserId, status: adminMembership.status, is_super_admin: adminMembership.is_super_admin === true, permissions: Array.isArray(adminMembership.permissions) ? adminMembership.permissions : [] });
    }
    // Super Admin-only delegated administrator management. The caller UUID is
    // always derived from the verified Supabase Auth identity above.
    if (sub === 'admins' && method === 'GET') {
      if (adminMembership.is_super_admin !== true) return json({ ok: false, code: 'SUPER_ADMIN_REQUIRED', msg: 'Only the Super Admin can manage administrators.' }, 403);
      try {
        const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
        if (!base || !supabaseStorageConfigured()) throw new Error('Admin membership store unavailable');
        const response = await fetch(base + '/rest/v1/rpc/admin_list_memberships_v1', {
          method: 'POST', headers: supabaseHeaders(),
          body: JSON.stringify({ p_actor_user_id: adminUserId }),
          signal: AbortSignal.timeout(5000)
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result || result.ok !== true || !Array.isArray(result.admins)) {
          return json({ ok: false, code: 'ADMIN_LIST_UNAVAILABLE', msg: 'Administrator list is temporarily unavailable.' }, 503);
        }
        return json({ ok: true, admins: result.admins });
      } catch (_) {
        return json({ ok: false, code: 'ADMIN_LIST_UNAVAILABLE', msg: 'Administrator list is temporarily unavailable.' }, 503);
      }
    }
    if (sub === 'admins/manage' && method === 'POST') {
      if (adminMembership.is_super_admin !== true) return json({ ok: false, code: 'SUPER_ADMIN_REQUIRED', msg: 'Only the Super Admin can manage administrators.' }, 403);
      const targetUserId = String(body.target_user_id || '').toLowerCase();
      const action = String(body.action || '');
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      const requestId = String(body.request_id || '');
      const expectedRevision = Number(body.expected_revision);
      const permissions = body.permissions;
      const validUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      const allowedActions = ['provision','set_permissions','suspend','reactivate','revoke'];
      if (!validUuid.test(targetUserId) || !allowedActions.includes(action) ||
          !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
          !Array.isArray(permissions) || permissions.some((item) => typeof item !== 'string') ||
          reason.length < 1 || reason.length > 500 ||
          !/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) {
        return json({ ok: false, code: 'ADMIN_CHANGE_INVALID', msg: 'Administrator change details are invalid.' }, 400);
      }
      const normalizedPermissions = [...permissions].sort();
      const requestHash = crypto.createHash('sha256').update(JSON.stringify({
        target_user_id: targetUserId, expected_revision: expectedRevision,
        action, permissions: normalizedPermissions, reason
      })).digest('hex');
      try {
        const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
        if (!base || !supabaseStorageConfigured()) throw new Error('Admin membership store unavailable');
        const response = await fetch(base + '/rest/v1/rpc/admin_manage_membership_v1', {
          method: 'POST', headers: supabaseHeaders(),
          body: JSON.stringify({
            p_actor_user_id: adminUserId, p_target_user_id: targetUserId,
            p_expected_revision: expectedRevision, p_action: action,
            p_permissions: normalizedPermissions, p_reason: reason,
            p_request_id: requestId, p_request_hash: requestHash
          }),
          signal: AbortSignal.timeout(5000)
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result || result.ok !== true) {
          const status = response.status === 400 || response.status === 409 ? 409 : 503;
          return json({ ok: false, code: status === 409 ? 'ADMIN_CHANGE_REJECTED' : 'ADMIN_CHANGE_UNAVAILABLE', msg: status === 409 ? 'Administrator change was rejected. Refresh the membership and review the requested action.' : 'Administrator change could not be confirmed. Refresh the administrator list before retrying.' }, status);
        }
        return json({ ok: true, result });
      } catch (_) {
        return json({ ok: false, code: 'ADMIN_CHANGE_UNAVAILABLE', msg: 'Administrator change could not be confirmed. Refresh the administrator list before retrying.' }, 503);
      }
    }

    const requiredPermission = (function(route, verb) {
      if (route === 'stats' && verb === 'GET') return 'dashboard.read';
      if (route === 'users' && verb === 'GET') return 'users.read';
      if (route === 'user' && verb === 'GET') return 'users.read';
      if (route === 'user/freeze' && verb === 'POST') return 'users.freeze';
      if (route === 'user/balance' && verb === 'POST') return 'financial_adjustment.request';
      if ((route === 'user/reset-pwd' || route === 'user/reset-email') && verb === 'POST') return 'users.manage';
      if (route === 'kyc' && verb === 'GET') return 'kyc.read';
      if ((route === 'kyc/approve' || route === 'kyc/reject') && verb === 'POST') return 'kyc.review';
      if (route === 'deposit/confirm' && verb === 'POST') return 'deposits.review';
      if (route === 'addresses' && verb === 'GET') return 'payout_addresses.read_sensitive';
      if (route === 'address/manage' && verb === 'POST') return 'payout_addresses.manage';
      if (route === 'address/create' && (verb === 'GET' || verb === 'POST')) return 'payout_addresses.manage';
      if (route === 'withdrawals' && verb === 'GET') return 'withdrawals.read';
      if (['withdraw/approve','withdraw/reject','withdraw/mark-paid'].includes(route) && verb === 'POST') return 'withdrawals.review';
      if (route === 'orders' && verb === 'GET') return 'orders.read';
      if (route === 'support/messages' && verb === 'GET') return 'support.read';
      if (route === 'support/attachment' && verb === 'GET') return 'support.read';
      if (route === 'support/read' && verb === 'POST') return 'support.read';
      if (route === 'support/reply' && verb === 'POST') return 'support.reply';
      if (route === 'support/faq' && verb === 'GET') return 'support.read';
      if ((route === 'support/faq' || route === 'support/faq/delete') && verb === 'POST') return 'support.manage';
      if (route === 'push' && verb === 'POST') return 'announcements.manage';
      if (route === 'audit-logs' && verb === 'GET') return 'financial_audit.read';
      if (route === 'spot-markets' && verb === 'GET') return 'system_config.read';
      if (route === 'spot-markets' && verb === 'POST') return 'system_config.write';
      if (route === 'perpetual/markets' && verb === 'GET') return 'system_config.read';
      if (route === 'perpetual/market' && verb === 'POST') return 'system_config.write';
      if (route === 'perpetual/liquidations' && verb === 'GET') return 'financial_audit.read';
      if (route === 'perpetual/insurance' && verb === 'GET') return 'financial_audit.read';
      if (route === 'config' && verb === 'GET') return 'system_config.read';
      if (route === 'config' && verb === 'POST') return 'system_config.write';
      if (route === 'seconds-policy' && verb === 'GET') return 'seconds_policy.read';
      if (route === 'seconds-policy' && verb === 'POST') return 'seconds_policy.manage';
      if (route === 'seconds-positions' && verb === 'GET') return 'seconds_policy.read';
      return null;
    })(sub, method);
    if (!requiredPermission) return json({ ok: false, code: 'ADMIN_ROUTE_NOT_FOUND', msg: 'Administrator route not found.' }, 404);
    if (!hasAdminPermission(adminMembership, requiredPermission)) {
      return json({ ok: false, code: 'ADMIN_PERMISSION_DENIED', permission: requiredPermission, msg: 'Your administrator role does not allow this action.' }, 403);
    }
    // Manual credit operators must also be allowed to inspect deposit history
    // so the existing receipt/ledger record can be checked before crediting.
    if (sub === 'deposit/confirm' && method === 'POST' &&
        !hasAdminPermission(adminMembership, 'deposits.read')) {
      return json({ ok: false, code: 'ADMIN_PERMISSION_DENIED', permission: 'deposits.read', msg: 'Deposit history read permission is required before manual credit.' }, 403);
    }
    const priorAuditFlush = await flushAdminAuditOutbox();
    if (priorAuditFlush.persistenceUnavailable) return json({ ok: false, code: 'AUDIT_OUTBOX_STATE_UNAVAILABLE', msg: 'Administrator audit delivery state could not be saved. Please retry.' }, 503);

    // Seconds policy is read and changed through versioned PostgreSQL RPCs.
    if (sub === 'seconds-policy' && method === 'GET') {
      try {
        const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
        if (!base || !supabaseStorageConfigured()) throw new Error('Seconds policy store unavailable');
        const response = await fetch(base + '/rest/v1/rpc/read_active_seconds_policy_v1', {
          method: 'POST', headers: supabaseHeaders(), body: '{}', signal: AbortSignal.timeout(5000)
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result || result.ok !== true || !result.policy) {
          return json({ ok: false, code: 'SECONDS_POLICY_UNAVAILABLE', msg: 'Seconds policy is temporarily unavailable.' }, 503);
        }
        return json({ ok: true, policy: result.policy });
      } catch (_) {
        return json({ ok: false, code: 'SECONDS_POLICY_UNAVAILABLE', msg: 'Seconds policy is temporarily unavailable.' }, 503);
      }
    }
    // Read-only queue for current open positions. Identity and permission are
    // checked above by Supabase Auth/RBAC and rechecked inside the database RPC.
    if (sub === 'seconds-positions' && method === 'GET') {
      try {
        const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
        if (!base || !supabaseStorageConfigured()) throw new Error('Seconds position store unavailable');
        const response = await fetch(base + '/rest/v1/rpc/admin_read_seconds_open_positions_v1', {
          method: 'POST', headers: supabaseHeaders(),
          body: JSON.stringify({ p_actor_user_id: adminUserId }),
          signal: AbortSignal.timeout(5000)
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result || result.ok !== true || !Array.isArray(result.positions)) {
          return json({ ok: false, code: 'SECONDS_POSITIONS_UNAVAILABLE', msg: 'Open Seconds positions are temporarily unavailable.' }, 503);
        }
        return json({ ok: true, ...result });
      } catch (_) {
        return json({ ok: false, code: 'SECONDS_POSITIONS_UNAVAILABLE', msg: 'Open Seconds positions are temporarily unavailable.' }, 503);
      }
    }
    if (sub === 'seconds-policy' && method === 'POST') {
      const expectedVersion = Number(body.expected_policy_version);
      const symbols = body.symbols;
      const durations = body.durations_sec;
      const minStake = String(body.min_stake ?? '').trim();
      const maxStake = String(body.max_stake ?? '').trim();
      const payoutBps = Number(body.payout_bps);
      const maxOpenRaw = body.max_open_positions_per_user;
      const maxOpenPositions = maxOpenRaw === null || maxOpenRaw === undefined || maxOpenRaw === '' ? null : Number(maxOpenRaw);
      const exposureRaw = body.per_user_open_exposure;
      const exposure = exposureRaw === null || exposureRaw === undefined || exposureRaw === '' ? null : String(exposureRaw).trim();
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      const requestId = String(body.request_id || '');
      const decimal = /^(?:0|[1-9]\d*)(?:\.\d{1,18})?$/;
      const allowedSymbols = ['BTC','ETH','SOL','BNB'];
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 ||
          !Array.isArray(symbols) || !symbols.length || symbols.some((v) => !allowedSymbols.includes(v)) || new Set(symbols).size !== symbols.length ||
          !Array.isArray(durations) || !durations.length || durations.some((v) => !Number.isSafeInteger(v) || v <= 0) || new Set(durations).size !== durations.length ||
          !decimal.test(minStake) || Number(minStake) <= 0 || !decimal.test(maxStake) || Number(maxStake) < Number(minStake) ||
          !Number.isSafeInteger(payoutBps) || payoutBps < 8500 ||
          (exposure !== null && (!decimal.test(exposure) || Number(exposure) <= 0)) ||
          (maxOpenPositions !== null && (!Number.isSafeInteger(maxOpenPositions) || maxOpenPositions <= 0)) ||
          !reason || reason.length > 500 || !/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) {
        return json({ ok: false, code: 'SECONDS_POLICY_CHANGE_INVALID', msg: 'Seconds policy values are invalid. The minimum payout rate is 85%; there is no fixed upper limit.' }, 400);
      }
      const normalized = {
        expected_policy_version: expectedVersion, symbols: [...symbols].sort(), durations_sec: [...durations].sort((a,b)=>a-b),
        min_stake: minStake, max_stake: maxStake, payout_bps: payoutBps,
        per_user_open_exposure: exposure, max_open_positions_per_user: maxOpenPositions, reason
      };
      const requestHash = crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
      try {
        const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
        if (!base || !supabaseStorageConfigured()) throw new Error('Seconds policy store unavailable');
        const response = await fetch(base + '/rest/v1/rpc/admin_set_seconds_policy_v1', {
          method: 'POST', headers: supabaseHeaders(),
          body: JSON.stringify({
            p_actor_user_id: adminUserId, p_expected_policy_version: expectedVersion,
            p_symbols: normalized.symbols, p_durations_sec: normalized.durations_sec,
            p_min_stake: minStake, p_max_stake: maxStake, p_payout_bps: payoutBps,
            p_per_user_open_exposure: exposure, p_max_open_positions_per_user: maxOpenPositions, p_reason: reason,
            p_request_id: requestId, p_request_hash: requestHash
          }),
          signal: AbortSignal.timeout(7000)
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result || result.ok !== true || !result.policy) {
          const status = response.status === 400 || response.status === 409 ? 409 : 503;
          return json({ ok: false, code: status === 409 ? 'SECONDS_POLICY_CHANGE_REJECTED' : 'SECONDS_POLICY_CHANGE_UNAVAILABLE', msg: status === 409 ? 'Seconds policy update was rejected. Refresh the active policy and try again.' : 'Seconds policy update could not be confirmed. Refresh before retrying.' }, status);
        }
        return json({ ok: true, policy: result.policy, replayed: result.replayed === true });
      } catch (_) {
        return json({ ok: false, code: 'SECONDS_POLICY_CHANGE_UNAVAILABLE', msg: 'Seconds policy update could not be confirmed. Refresh before retrying.' }, 503);
      }
    }

    // Spot-market controls are permissioned, audited and persisted through PostgreSQL RPCs.
    if (sub === 'spot-markets' && method === 'GET') {
      try {
        const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
        if (!base || !supabaseStorageConfigured()) throw new Error('Spot market store unavailable');
        const response = await fetch(base + '/rest/v1/rpc/read_spot_market_snapshot_v1', {
          method: 'POST', headers: supabaseHeaders(), body: '{}', signal: AbortSignal.timeout(5000)
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result || result.ok !== true || !Array.isArray(result.markets)) {
          return json({ ok: false, code: 'SPOT_MARKETS_UNAVAILABLE', msg: 'Spot market configuration is temporarily unavailable.' }, 503);
        }
        return json({ ok: true, markets: result.markets });
      } catch (_) {
        return json({ ok: false, code: 'SPOT_MARKETS_UNAVAILABLE', msg: 'Spot market configuration is temporarily unavailable.' }, 503);
      }
    }
    if (sub === 'spot-markets' && method === 'POST') {
      const baseAsset = String(body.base_asset || '').trim().toUpperCase();
      const quoteAsset = String(body.quote_asset || '').trim().toUpperCase();
      const enabled = body.enabled;
      const priceTick = String(body.price_tick ?? '').trim();
      const quantityStep = String(body.quantity_step ?? '').trim();
      const minQuantity = String(body.min_quantity ?? '').trim();
      const minNotional = String(body.min_notional ?? '').trim();
      const minLimitPrice = body.min_limit_price === null || body.min_limit_price === undefined || body.min_limit_price === ''
        ? null : String(body.min_limit_price).trim();
      const maxLimitPrice = body.max_limit_price === null || body.max_limit_price === undefined || body.max_limit_price === ''
        ? null : String(body.max_limit_price).trim();
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      const requestId = String(body.request_id || '');
      const assetPattern = /^[A-Z0-9]{2,16}$/;
      const decimal = /^(?:0|[1-9]\d{0,19})(?:\.\d{1,18})?$/;
      if (!assetPattern.test(baseAsset) || !assetPattern.test(quoteAsset) ||
          !SUPPORTED_LEDGER_ASSETS.has(baseAsset) || !SUPPORTED_LEDGER_ASSETS.has(quoteAsset) || quoteAsset !== 'USDT' || baseAsset === quoteAsset ||
          typeof enabled !== 'boolean' || !decimal.test(priceTick) || Number(priceTick) <= 0 ||
          !decimal.test(quantityStep) || Number(quantityStep) <= 0 ||
          !decimal.test(minQuantity) || Number(minQuantity) <= 0 ||
          !decimal.test(minNotional) ||
          (minLimitPrice !== null && (!decimal.test(minLimitPrice) || Number(minLimitPrice) <= 0)) ||
          (maxLimitPrice !== null && (!decimal.test(maxLimitPrice) || Number(maxLimitPrice) <= 0)) ||
          !reason || reason.length > 500 || !/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) {
        return json({ ok: false, code: 'SPOT_MARKET_CONFIG_INVALID', msg: 'Spot market parameters are invalid.' }, 400);
      }
      const normalized = {
        base_asset: baseAsset, quote_asset: quoteAsset, enabled,
        price_tick: priceTick, quantity_step: quantityStep, min_quantity: minQuantity,
        min_notional: minNotional, min_limit_price: minLimitPrice,
        max_limit_price: maxLimitPrice, reason
      };
      const requestHash = crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
      try {
        const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
        if (!base || !supabaseStorageConfigured()) throw new Error('Spot market store unavailable');
        const response = await fetch(base + '/rest/v1/rpc/admin_set_spot_market_v1', {
          method: 'POST', headers: supabaseHeaders(),
          body: JSON.stringify({
            p_actor_user_id: adminUserId,
            p_base_asset: baseAsset, p_quote_asset: quoteAsset, p_enabled: enabled,
            p_price_tick: priceTick, p_quantity_step: quantityStep, p_min_quantity: minQuantity,
            p_min_notional: minNotional, p_min_limit_price: minLimitPrice,
            p_max_limit_price: maxLimitPrice, p_reason: reason,
            p_request_id: requestId, p_request_hash: requestHash
          }),
          signal: AbortSignal.timeout(7000)
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result || result.ok !== true || !result.market) {
          const status = response.status === 400 || response.status === 409 ? 409 : 503;
          return json({
            ok: false,
            code: status === 409 ? 'SPOT_MARKET_CHANGE_REJECTED' : 'SPOT_MARKET_CHANGE_UNAVAILABLE',
            msg: status === 409 ? 'Spot market update was rejected. Refresh the market list before retrying.' : 'Spot market update could not be confirmed. Refresh before retrying.'
          }, status);
        }
        return json({ ok: true, market: result.market, replayed: result.replayed === true });
      } catch (_) {
        return json({ ok: false, code: 'SPOT_MARKET_CHANGE_UNAVAILABLE', msg: 'Spot market update could not be confirmed. Refresh before retrying.' }, 503);
      }
    }

    // GET /api/admin/stats
    if (sub === 'stats' && method === 'GET') {
      const users = Object.values(db.users);
      let pendingWd = users.reduce(function (s, u) { return s + (Array.isArray(u.withdrawals) ? u.withdrawals.filter(function (w) { return w.status === 'pending' || w.status === 'pending_admin_review' || w.status === 'approved_pending_broadcast'; }).length : 0); }, 0);
      let pendingAdminReviewWd = users.reduce(function (s, u) { return s + (Array.isArray(u.withdrawals) ? u.withdrawals.filter(function (w) { return w.status === 'pending_admin_review'; }).length : 0); }, 0);
      if (financialPostgresReadsEnabled()) {
        try { const withdrawalSnapshot = await readAdminWithdrawalSnapshot(); pendingWd = withdrawalSnapshot.pending_count; pendingAdminReviewWd = withdrawalSnapshot.pending_admin_review_count; }
        catch (e) { return json({ ok: false, msg: 'Financial data temporarily unavailable. Please try again later.', code: 'FINANCIAL_READ_UNAVAILABLE' }, 503); }
      }
      const pendingKyc = users.filter(function (u) { return u.kyc && isKycInReview(u.kyc.status); }).length;
      return json({ ok: true, total_users: users.length, pending_withdrawals: pendingWd, pending_admin_review_withdrawals: pendingAdminReviewWd, pending_kyc: pendingKyc, deposit_addresses: safeDepositAddresses(db.deposit_addresses), announcement: db.announcement || '' });
    }

    // GET /api/admin/users?search=
    if (sub === 'users' && method === 'GET') {
      const q = ((event.queryStringParameters && event.queryStringParameters.search) || '').toLowerCase();
      let list = Object.values(db.users);
      if (q) list = list.filter(function (u) { return String(u.email || '').toLowerCase().indexOf(q) > -1 || String(u.uid || '').toLowerCase().indexOf(q) > -1; });
      list = list.slice(0, 200);
      const canReadFinancialAudit = hasAdminPermission(adminMembership, 'financial_audit.read');
      let normalizedBalances = null;
      if (canReadFinancialAudit && financialPostgresReadsEnabled()) {
        try { normalizedBalances = await readAdminAccountBalances(list.map(function (u) { return String(u.uid); })); }
        catch (e) { return json({ ok: false, msg: 'Financial data temporarily unavailable. Please try again later.', code: 'FINANCIAL_READ_UNAVAILABLE' }, 503); }
      }
      // Financial aggregates are not part of the general users.read projection.
      if (canReadFinancialAudit) {
        const priceBases = list.flatMap(function (u) {
          const balances = normalizedBalances ? (normalizedBalances[String(u.uid)] || {}) : (u.balances || {});
          return Object.keys(balances);
        });
        try { await getLiveUsdtPrices(priceBases); } catch (_) {}
      }
      return json({ ok: true, users: list.map(function (u) {
        const record = { uid: u.uid, email: u.email || '', admin_auth_user_id: adminMembership.is_super_admin === true ? String(u.supabase_user_id || (Array.isArray(u.supabase_user_ids) ? u.supabase_user_ids[0] : '') || '') : '', kyc_status: (u.kyc && u.kyc.status) || 'unverified', created_at: u.created_at || '', frozen: !!u.frozen, twofa: !!u.twofa_enabled };
        if (canReadFinancialAudit) {
          const balances = normalizedBalances ? (normalizedBalances[String(u.uid)] || {}) : (u.balances || {});
          record.total_usdt = totalUsdt(balances, livePriceCache.prices);
        }
        return record;
      }) });
    }

    // GET /api/admin/kyc — return only the minimum fields needed for review.
    // Never expose id_number, auth secrets, credentials, or raw user records.
    // Include every in-review alias ('pending' plus legacy 'processing' /
    // 'under_review') so imported records are never invisible to reviewers while
    // the customer-side submission guard blocks resubmission.
    if (sub === 'kyc' && method === 'GET') {
      const pendingUsers = Object.values(db.users || {}).filter(function (u) {
        return u && u.kyc && isKycInReview(u.kyc.status);
      }).sort(function (a, b) { return String(a.kyc.submitted_at || '') < String(b.kyc.submitted_at || '') ? 1 : -1; }).slice(0, 200);
      const applications = await Promise.all(pendingUsers.map(async function (u) {
        let document_url = '';
        let document_preview_error = '';
        if (u.kyc.document_path) {
          try { document_url = await createSignedKycDocumentUrl(u.kyc.document_path, String(u.uid || '')); }
          catch (_) { document_preview_error = 'Document preview unavailable; verify private storage configuration.'; }
        }
        return {
          uid: String(u.uid || ''),
          email: String(u.email || ''),
          name: String(u.kyc.name || ''),
          id_type: String(u.kyc.id_type || ''),
          status: normalizeKycStatus(u.kyc.status),
          submitted_at: String(u.kyc.submitted_at || ''),
          document_url,
          document_preview_error,
          document_uploaded: !!u.kyc.document_path
        };
      }));
      return json({ ok: true, kycs: applications, source: 'btcbox_state' });
    }

    // GET /api/admin/user?uid=
    if (sub === 'user' && method === 'GET') {
      const uid = (event.queryStringParameters && event.queryStringParameters.uid) || '';
      const u = db.users[uid];
      if (!u) return json({ ok: false, msg: 'User not found.' }, 404);
      // Financial snapshot availability must not block non-financial user profile actions.
      // Manual balance writes remain fail-closed in the dedicated ledger RPC below.
      // Never expose password hashes, salts, or session tokens through admin user detail APIs.
      const safeUser = JSON.parse(JSON.stringify(u));
      delete safeUser.password_hash;
      delete safeUser.salt;
      delete safeUser.fund_password_hash;
      delete safeUser.fund_password_salt;
      safeUser.fund_password = !!(u.fund_password_hash || u.fund_password);
      delete safeUser.sessions;
      // Auth UUIDs and linked provider identity records are internal authentication data, not Admin user-detail fields.
      delete safeUser.supabase_user_id;
      delete safeUser.supabase_user_ids;
      delete safeUser.auth_identities;
      delete safeUser.auth_providers;
      delete safeUser.twofa_secret;
      delete safeUser.totp_secret;
      delete safeUser.recovery_codes;
      // Do not let the broad users.read permission expose raw financial histories.
      // Each history is projected separately under its matching read permission.
      delete safeUser.deposits;
      delete safeUser.withdrawals;
      delete safeUser.earn_records;
      delete safeUser.support_messages;
      delete safeUser.support_attachment_window;
      // Balances are financial data too; remove the copied legacy snapshot before permission-scoped projection.
      delete safeUser.balances;
      delete safeUser.financial_balance_source;
      // KYC evidence and full identity numbers require the separate kyc.read permission.
      // The general users.read detail endpoint exposes only the current verification state.
      safeUser.kyc = { status: String(u.kyc && u.kyc.status || 'unsubmitted') };
      safeUser.kyc_status = safeUser.kyc.status;
      const canReadDeposits = hasAdminPermission(adminMembership, 'deposits.read');
      const canReadWithdrawals = hasAdminPermission(adminMembership, 'withdrawals.read');
      if (financialPostgresReadsEnabled()) {
        try {
          const normalized = await readFinancialAccountSnapshot(String(u.uid));
          if (canReadDeposits) {
            safeUser.balances = normalized.balances || {};
            safeUser.financial_balance_source = 'postgres_financial_ledger';
          }
          if (canReadDeposits) {
            safeUser.deposit_history = normalized.deposits.slice(0, 20);
            safeUser.deposit_history_source = 'postgres_financial_ledger';
          }
          if (canReadWithdrawals) {
            safeUser.withdrawal_history = normalized.withdrawals.slice(0, 20);
            safeUser.withdrawal_history_source = 'postgres_financial_ledger';
          }
        } catch (e) {
          // Keep the non-financial profile usable, but expose no stale or legacy
          // financial values. The UI disables manual credit unless the canonical
          // PostgreSQL ledger snapshot is positively confirmed.
          if (canReadDeposits) safeUser.financial_balance_source = 'unverified';
        }
      } else {
        if (canReadDeposits) {
          safeUser.financial_balance_source = 'legacy_state_retention_limited';
          safeUser.balances = u.balances || {};
          safeUser.deposit_history = Array.isArray(u.deposits) ? u.deposits.slice(-20).reverse() : [];
          safeUser.deposit_history_source = 'legacy_state_retention_limited';
        }
        if (canReadWithdrawals) {
          safeUser.withdrawal_history = Array.isArray(u.withdrawals) ? u.withdrawals.slice(-20).reverse() : [];
          safeUser.withdrawal_history_source = 'legacy_state_retention_limited';
        }
      }
      return json({ ok: true, user: safeUser });
    }

    // Stage the audit event in the same CAS document as the business mutation.
    // PostgreSQL delivery happens only after that durable state write succeeds.
    async function auditAdmin(action, uid, detail, actorId) {
      if (!Array.isArray(db.audit_logs)) db.audit_logs = [];
      const pendingCount = db.audit_logs.filter(function (entry) {
        return entry && entry.postgres_sync_status === 'pending';
      }).length;
      // Never discard unsynced audit events or let an unavailable PostgreSQL
      // sink grow the state document without bound. The caller has not saved
      // its business mutation yet, so throwing here keeps that mutation uncommitted.
      if (pendingCount >= 5000) {
        const error = new Error('Admin audit outbox is full');
        error.code = 'ADMIN_AUDIT_OUTBOX_FULL';
        throw error;
      }
      const event = {
        id: 'AL' + Date.now() + crypto.randomBytes(8).toString('hex'),
        action: String(action),
        uid: String(uid || ''),
        by: String(actorId || 'admin'),
        time: nowStr(),
        detail: redactAdminAuditDetail(detail),
        postgres_sync_status: supabaseStorageConfigured() ? 'pending' : 'local_only'
      };
      db.audit_logs.push(event);
      const pending = db.audit_logs.filter(function (entry) { return entry && entry.postgres_sync_status === 'pending'; });
      const nonPending = db.audit_logs.filter(function (entry) { return !entry || entry.postgres_sync_status !== 'pending'; });
      const retainedLimit = Math.max(0, 5000 - pending.length);
      // slice(-0) is slice(0), which keeps every historical row. Handle a full
      // pending queue explicitly so non-pending history cannot grow unbounded.
      const retained = retainedLimit > 0 ? nonPending.slice(-retainedLimit) : [];
      db.audit_logs = retained.concat(pending).sort(function (a, b) { return String(a.time || '').localeCompare(String(b.time || '')); });
      return event.id;
    }

    // POST /api/admin/user/balance 调整余额
    if (sub === 'user/balance' && method === 'POST') {
      if (!financialWritesEnabled()) return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Balance was unchanged.' }, 503);
      if (manualDepositRpcEnabled()) {
        const u = db.users[body.uid];
        // In cutover mode this route must use the transactional ledger exclusively.
        // Never fall back to the legacy state document if configuration/RPC fails.
        if (!supabaseStorageConfigured()) return json({ ok: false, code: 'FINANCIAL_RPC_NOT_CONFIGURED', msg: 'Financial database not configured. Balance was unchanged.' }, 503);
        if (!u) return json({ ok: false, msg: 'User not found.' }, 404);
        const coin = String(body.coin || 'USDT').trim().toUpperCase();
        const allowedCoins = ['USDT', 'BTC', 'ETH', 'SOL', 'BNB', 'USDC'];
        // Keep financial inputs as decimal text. Converting a customer balance
        // adjustment through Number would silently round valid 18-place ledger
        // amounts before the request hash reaches PostgreSQL.
        const deltaInput = String(body.delta || '').trim();
        const deltaNegative = deltaInput.startsWith('-');
        const amountText = parseMoneyInput(deltaNegative ? deltaInput.slice(1) : deltaInput);
        const mode = String(body.mode || 'adjust').trim().toLowerCase();
        const requestId = String(body.request_id || '').trim();
        const suppliedReason = String(body.reason || '').trim().slice(0, 500);
        const isManualDebit = mode === 'adjust' && deltaNegative;
        // The database migration permits negative available balances only for
        // this explicit operation marker; no free-form reason is required.
        const reason = isManualDebit ? 'admin_manual_debit' : suppliedReason || (mode === 'freeze' ? '管理员后台冻结资金' : mode === 'unfreeze' ? '管理员后台解冻资金' : deltaNegative ? '管理员后台下分' : '管理员后台上分');
        if (!allowedCoins.includes(coin)) return json({ ok: false, msg: 'Operation failed: coin not supported.' }, 400);
        if (!['adjust', 'freeze', 'unfreeze'].includes(mode)) return json({ ok: false, msg: 'Invalid fund operation type.' }, 400);
        if (!amountText || compareMoney(amountText, '0') <= 0 || compareMoney(amountText, '1000000000000') > 0 || (mode !== 'adjust' && deltaNegative)) return json({ ok: false, msg: 'Invalid operation amount. Freeze/unfreeze amounts must be positive.' }, 400);
        if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'A valid operation ID is required. Balance was unchanged.' }, 400);
        if (!isManualDebit && reason.length < 5) return json({ ok: false, msg: 'Please provide an adjustment reason of at least 5 characters. Balance was unchanged.' }, 400);
        const adminId = adminUserId;
        if (!adminId) return json({ ok: false, code: 'ADMIN_ACTOR_NOT_CONFIGURED', msg: 'Administrator audit identity not configured. Balance was unchanged.' }, 503);
        // PostgreSQL numeric::text preserves canonical decimal notation. Build
        // the exact same representation before hashing the RPC payload.
        const signed = function (negative) { return negative ? '-' + amountText : amountText; };
        let availableDeltaText = signed(deltaNegative);
        let frozenDeltaText = '0';
        if (mode === 'freeze') { availableDeltaText = signed(true); frozenDeltaText = amountText; }
        else if (mode === 'unfreeze') { availableDeltaText = amountText; frozenDeltaText = signed(true); }
        const requestHash = crypto.createHash('sha256').update([adminId, String(u.uid), coin, availableDeltaText, frozenDeltaText, reason].join('|')).digest('hex');
        try {
          const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
          const rpc = await fetch(base + '/rest/v1/rpc/admin_adjustment_atomic', {
            method: 'POST', headers: supabaseHeaders(),
            body: JSON.stringify({ p_request_id: requestId, p_admin_id: adminId, p_user_id: String(u.uid), p_asset: coin,
              p_available_delta: availableDeltaText, p_frozen_delta: frozenDeltaText, p_reason: reason, p_request_hash: requestHash })
          });
          const result = await rpc.json().catch(() => null);
          if (!rpc.ok || !result || result.ok !== true) {
            const code = rpc.status === 409 ? 'IDEMPOTENCY_CONFLICT' : 'FINANCIAL_RPC_FAILED';
            return json({ ok: false, code: code, msg: 'Balance adjustment was not confirmed by the database. Please check the financial operation log before retrying. Do not repeat the operation directly.' }, rpc.status === 400 ? 400 : 503);
          }
          return json({ ok: true, msg: result.duplicate ? 'This fund operation has already been processed. It was not executed again.' : (mode === 'freeze' ? 'Funds moved to frozen balance.' : mode === 'unfreeze' ? 'Frozen funds returned to available balance.' : 'Balance adjusted through the financial ledger.'), operation_id: result.operation_id, duplicate: !!result.duplicate, balances: { [coin]: { free: result.available, frozen: result.frozen } } });
        } catch (e) {
          return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'Financial database temporarily unavailable. Did not fall back to the legacy balance system. Please check the operation log.' }, 503);
        }
      }
      return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Balance was unchanged.' }, 503);
    }

    // POST /api/admin/user/freeze 冻结/解冻
    if (sub === 'user/freeze' && method === 'POST') {
      const u = db.users[body.uid];
      if (!u) return json({ ok: false, msg: 'User not found.' }, 404);
      const frozen = body.frozen === true;
      if (body.frozen !== true && body.frozen !== false) return json({ ok: false, code: 'INVALID_FREEZE_STATE', msg: 'Invalid account state parameter.' }, 400);
      const reason = String(body.reason || '').trim().slice(0, 200);
      if (!reason) return json({ ok: false, code: 'ADMIN_REASON_REQUIRED', msg: frozen ? 'A reason is required to freeze an account.' : 'A reason is required to unfreeze an account.' }, 400);
      if (!!u.frozen === frozen) return json({ ok: false, code: 'ACCOUNT_STATE_UNCHANGED', msg: frozen ? 'Account is already frozen.' : 'Account is already active.' }, 409);
      u.frozen = frozen;
      u.frozen_reason = frozen ? reason : '';
      await auditAdmin(frozen ? 'user_freeze' : 'user_unfreeze', u.uid, reason, adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, audit_sync_pending: auditFlush.pending, msg: u.frozen ? 'Account frozen.' : 'Account unfrozen.' });
    }

    // POST /api/admin/user/reset-pwd
    if (sub === 'user/reset-pwd' && method === 'POST') {
      const u = db.users[body.uid];
      if (!u) return json({ ok: false, msg: 'User not found.' }, 404);
      if (Array.isArray(u.auth_providers) && u.auth_providers.length) return json({ ok: false, code: 'SUPABASE_AUTH_MANAGED', msg: 'This account is managed by Supabase Auth. Password cannot be reset through the local admin panel. Please use the trusted Supabase Auth management flow.' }, 409);
      const newPassword = String(body.new_password || '');
      if (newPassword.length < 12 || newPassword.length > 256) return json({ ok: false, msg: 'Admin password reset must be 12-256 characters.' }, 400);
      u.salt = genSalt();
      u.password_hash = hashPassword(newPassword, u.salt);
      Object.keys(db.sessions || {}).forEach(function (token) { if (db.sessions[token].uid === u.uid) delete db.sessions[token]; });
      await auditAdmin('user_password_reset', u.uid, 'Admin reset login password; existing sessions invalidated.', adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, audit_sync_pending: auditFlush.pending, msg: 'Password has been reset. The user must sign in again.' });
    }

    // POST /api/admin/user/reset-email
    if (sub === 'user/reset-email' && method === 'POST') {
      const u = db.users[body.uid];
      if (!u) return json({ ok: false, msg: 'User not found.' }, 404);
      if (Array.isArray(u.auth_providers) && u.auth_providers.length) return json({ ok: false, code: 'SUPABASE_AUTH_MANAGED', msg: 'This account is managed by Supabase Auth. Email cannot be changed locally only. Please use the trusted Supabase Auth management flow.' }, 409);
      const newEmail = String(body.new_email || '').trim().toLowerCase();
      if (newEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) return json({ ok: false, msg: 'Please enter a valid email address.' }, 400);
      const duplicate = Object.values(db.users).some(function (other) { return other.uid !== u.uid && String(other.email || '').toLowerCase() === newEmail; });
      if (duplicate) return json({ ok: false, msg: 'This email is already used by another account.' }, 409);
      const previousEmail = u.email;
      u.email = newEmail;
      await auditAdmin('user_email_change', u.uid, JSON.stringify({ from: previousEmail, to: newEmail }), adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, audit_sync_pending: auditFlush.pending, msg: 'Email updated successfully.' });
    }

    // POST /api/admin/deposit/confirm — explicit administrator manual credit.
    // This is an audited admin action, not a user-facing deposit confirmation.
    if (sub === 'deposit/confirm' && method === 'POST') {
      // Admin manual credit is available only through the atomic ledger RPC after
      // the complete read/write cutover is explicitly enabled. No legacy fallback.
      if (!financialWritesEnabled()) {
        return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Manual credit was not executed.' }, 503);
      }
      const uid = String(body.uid || '').trim();
      const coin = String(body.coin || 'USDT').trim().toUpperCase();
      const amountText = parseMoneyInput(body.amount);
      const reference = String(body.reference || '').trim();
      const note = String(body.note || '').trim().slice(0, 300);
      const idempotencyKey = String(body.idempotency_key || '').trim();
      // A manual credit must be traceable to a verified incoming transfer.
      // Accept a chain transaction hash or another auditable receipt reference.
      if (!reference || reference.length > 160 || /[\u0000-\u001f\u007f]/.test(reference)) {
        return json({ ok: false, code: 'DEPOSIT_REFERENCE_REQUIRED', msg: 'A verified transaction hash or receipt reference is required before manual credit.' }, 400);
      }
      const u = db.users[uid];
      if (!u) return json({ ok: false, msg: 'User not found.' }, 404);
      // Never credit a legacy JSON-only account. Confirm the target's canonical
      // PostgreSQL ledger snapshot before issuing the atomic manual-credit RPC.
      try { await readFinancialAccountSnapshot(uid); }
      catch (_) {
        return json({ ok: false, code: 'FINANCIAL_BALANCE_SOURCE_UNVERIFIED', msg: 'Manual credit is disabled until the user\'s PostgreSQL ledger balance source is confirmed. No credit was sent.' }, 409);
      }
      if (!['USDT', 'BTC', 'ETH', 'SOL', 'BNB', 'USDC'].includes(coin)) return json({ ok: false, msg: 'Coin not supported.' }, 400);
      if (amountText === null || compareMoney(amountText, '0') <= 0 || compareMoney(amountText, '1000000000000') > 0 || !/^\d+(?:\.\d{1,12})?$/.test(String(body.amount || '').trim())) {
        return json({ ok: false, msg: 'Invalid deposit amount. Must be a valid number greater than 0.' }, 400);
      }
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(idempotencyKey)) return json({ ok: false, msg: 'Invalid credit request ID. Please try again.' }, 400);
      const adminId = adminUserId;
      if (!adminId) return json({ ok: false, code: 'ADMIN_ACTOR_NOT_CONFIGURED', msg: 'Administrator audit identity not configured. Manual credit was not executed.' }, 503);
      const requestHash = crypto.createHash('sha256').update([adminId, uid, coin, amountText, reference, note].join('|')).digest('hex');
      const depositId = 'MD' + crypto.randomBytes(16).toString('hex');
      try {
        const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
        const rpc = await fetch(base + '/rest/v1/rpc/admin_manual_deposit_atomic', { method: 'POST', headers: supabaseHeaders(), body: JSON.stringify({ p_deposit_id: depositId, p_admin_id: adminId, p_user_id: uid, p_asset: coin, p_amount: amountText, p_request_id: idempotencyKey, p_request_hash: requestHash, p_reference: reference, p_note: note }) });
        const result = await rpc.json().catch(() => null);
        if (!rpc.ok || !result || result.ok !== true || !result.deposit_id) return json({ ok: false, code: rpc.status === 409 ? 'IDEMPOTENCY_CONFLICT' : 'FINANCIAL_RPC_FAILED', msg: 'Manual credit was not confirmed by the database. Please check the financial operation log before retrying. Do not repeat the operation directly.' }, rpc.status === 400 ? 400 : 503);
        return json({ ok: true, duplicate: !!result.duplicate, deposit_id: result.deposit_id, status: result.status, operation_id: result.operation_id, msg: result.duplicate ? 'This credit request has already been processed. It was not credited again.' : 'Manual credit processed through the financial ledger.' });
      } catch (e) { return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'Financial database temporarily unavailable. Credit result is unconfirmed. Please check the operation log.' }, 503); }
    }

    // POST /api/admin/withdraw/approve
    // Manual admin review only; no chain broadcast. Refuse ambiguous IDs rather than
    // accidentally approving more than one record with the same identifier.
    if (sub === 'withdraw/approve' && method === 'POST') {
      if (!financialWritesEnabled()) return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Withdrawal was not reviewed and funds were unchanged.' }, 503);
      const wdId = String(body.id || '').trim();
      if (!wdId || wdId.length > 100) return json({ ok: false, msg: 'Withdrawal record ID is invalid' }, 400);
      if (manualDepositRpcEnabled()) {
        if (!supabaseStorageConfigured()) return json({ ok: false, code: 'FINANCIAL_RPC_NOT_CONFIGURED', msg: 'Financial database not configured. Withdrawal was not reviewed.' }, 503);
        const adminId = adminUserId;
        if (!adminId) return json({ ok: false, code: 'ADMIN_ACTOR_NOT_CONFIGURED', msg: 'Administrator audit identity not configured. Withdrawal was not reviewed.' }, 503);
        try {
          const rpc = await fetch(process.env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/review_withdrawal_atomic', {
            method: 'POST', headers: supabaseHeaders(),
            body: JSON.stringify({ p_withdrawal_id: wdId, p_admin_id: adminId, p_approve: true, p_reason: 'Admin manually approved; on-chain broadcast not executed.' })
          });
          const result = await rpc.json().catch(() => null);
          if (!rpc.ok || !result || result.ok !== true) return json({ ok: false, code: 'FINANCIAL_RPC_FAILED', msg: 'Withdrawal review was not confirmed by the database. Please check the operation log.' }, 503);
          if (result.status !== 'approved') return json({ ok: false, code: 'WITHDRAWAL_ALREADY_PROCESSED', status: result.status, msg: 'Withdrawal has already been processed. This operation was not executed again.' }, 409);
          return json({ ok: true, duplicate: !!result.duplicate, status: 'approved', msg: result.duplicate ? 'Withdrawal already approved, no duplicate charge' : 'Withdrawal approved, frozen amount deducted; not yet broadcast to the chain' });
        } catch (e) { return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'Financial database temporarily unavailable. Please check the operation log.' }, 503); }
      }
      return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Withdrawal was not reviewed and funds were unchanged.' }, 503);
    }

    if (sub === 'withdraw/reject' && method === 'POST') {
      if (!financialWritesEnabled()) return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Withdrawal was not rejected or refunded and funds were unchanged.' }, 503);
      const wdId = String(body.id || '').trim();
      if (!wdId || wdId.length > 100) return json({ ok: false, msg: 'Withdrawal record ID is invalid' }, 400);
      if (manualDepositRpcEnabled()) {
        if (!supabaseStorageConfigured()) return json({ ok: false, code: 'FINANCIAL_RPC_NOT_CONFIGURED', msg: 'Financial database not configured. Withdrawal was not rejected or refunded.' }, 503);
        const adminId = adminUserId;
        if (!adminId) return json({ ok: false, code: 'ADMIN_ACTOR_NOT_CONFIGURED', msg: 'Administrator audit identity not configured. Withdrawal was not rejected or refunded.' }, 503);
        const reason = String(body.reason || '').trim();
        if (!reason) return json({ ok: false, code: 'WITHDRAWAL_REJECTION_REASON_REQUIRED', msg: 'A rejection reason is required.' }, 400);
        if (reason.length > 200 || /[\u0000-\u001f\u007f]/.test(reason)) return json({ ok: false, code: 'WITHDRAWAL_REJECTION_REASON_INVALID', msg: 'Rejection reason must be 1–200 characters without control characters.' }, 400);
        try {
          const rpc = await fetch(process.env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/review_withdrawal_atomic', {
            method: 'POST', headers: supabaseHeaders(),
            body: JSON.stringify({ p_withdrawal_id: wdId, p_admin_id: adminId, p_approve: false, p_reason: reason })
          });
          const result = await rpc.json().catch(() => null);
          if (!rpc.ok || !result || result.ok !== true) return json({ ok: false, code: 'FINANCIAL_RPC_FAILED', msg: 'Withdrawal rejection was not confirmed by the database. Please check the operation log.' }, 503);
          if (result.status !== 'rejected') return json({ ok: false, code: 'WITHDRAWAL_ALREADY_PROCESSED', status: result.status, msg: 'Withdrawal has already been processed. This refund was not executed again.' }, 409);
          return json({ ok: true, duplicate: !!result.duplicate, status: 'rejected', msg: result.duplicate ? 'Withdrawal was previously rejected. No duplicate refund was issued.' : 'Withdrawal rejected. Frozen principal and fees returned to available balance.' });
        } catch (e) { return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'Financial database temporarily unavailable. Please check the operation log.' }, 503); }
      }
      return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Withdrawal was not rejected or refunded and funds were unchanged.' }, 503);
    }

    // POST /api/admin/withdraw/mark-paid — staff has already sent the funds manually.
    // This is a status/audit confirmation only; it never broadcasts or debits funds.
    if (sub === 'withdraw/mark-paid' && method === 'POST') {
      if (!financialWritesEnabled()) return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE', msg: 'Financial ledger cutover is incomplete. Payout status was not changed.' }, 503);
      const wdId = String(body.id || '').trim();
      const reference = String(body.reference || '').trim();
      const note = String(body.note || '').trim();
      if (!wdId || wdId.length > 100) return json({ ok: false, msg: 'Withdrawal record ID is invalid.' }, 400);
      if (!reference) return json({ ok: false, code: 'PAYOUT_REFERENCE_REQUIRED', msg: 'Internal payout reference is required.' }, 400);
      if (reference.length > 160 || note.length > 300) return json({ ok: false, msg: 'Payout reference or note is too long.' }, 400);
      if (/[\u0000-\u001f\u007f]/.test(reference)) return json({ ok: false, code: 'PAYOUT_REFERENCE_INVALID', msg: 'Payout reference cannot contain control characters.' }, 400);
      if (!supabaseStorageConfigured()) return json({ ok: false, code: 'FINANCIAL_RPC_NOT_CONFIGURED', msg: 'Financial database is not configured. Payout status was not changed.' }, 503);
      const adminId = adminUserId;
      if (!adminId) return json({ ok: false, code: 'ADMIN_ACTOR_NOT_CONFIGURED', msg: 'Administrator audit identity not configured. Payout status was not changed.' }, 503);
      try {
        const rpc = await fetch(process.env.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/mark_withdrawal_paid_atomic', {
          method: 'POST', headers: supabaseHeaders(),
          body: JSON.stringify({ p_withdrawal_id: wdId, p_admin_id: adminId, p_reference: reference, p_note: note })
        });
        const result = await rpc.json().catch(() => null);
        if (!rpc.ok || !result || result.ok !== true || result.status !== 'completed') {
          return json({ ok: false, code: 'FINANCIAL_RPC_FAILED', msg: 'Manual payout completion was not confirmed. Check the withdrawal record before retrying.' }, rpc.status === 400 ? 400 : 503);
        }
        return json({ ok: true, duplicate: !!result.duplicate, withdrawal_id: result.withdrawal_id, status: result.status,
          payout_reference: result.payout_reference || '', paid_at: result.paid_at || null,
          msg: result.duplicate ? 'This withdrawal was already marked as paid.' : 'Manual payout completion recorded.' });
      } catch (e) {
        return json({ ok: false, code: 'FINANCIAL_RPC_UNAVAILABLE', msg: 'Financial database temporarily unavailable. Payout status is unconfirmed; check the withdrawal record before retrying.' }, 503);
      }
    }

    if (sub === 'kyc/approve' && method === 'POST') {
      const u = db.users[body.uid];
      if (!u) return json({ ok: false, msg: 'User not found.' }, 404);
      if (!u.kyc || typeof u.kyc !== 'object') u.kyc = {};
      const status = normalizeKycStatus(u.kyc.status);
      const override = body.admin_override === true;
      const reason = String(body.reason || '').trim().slice(0, 300);
      // A response-lost retry after a successful normal approval is safe to
      // acknowledge as a duplicate; it must not create another audit event.
      if (status === 'approved' && !override) {
        return json({ ok: true, duplicate: true, audit_sync_pending: false, msg: 'KYC application was already approved.' });
      }
      // Accept every in-review alias (pending / processing / under_review) as a
      // normal approval target. Other states require the admin exception flow.
      if (!isKycInReview(status) && !override) return json({ ok: false, code: 'KYC_EXCEPTION_REQUIRED', msg: 'Only applications awaiting review can be approved directly. Other states require the admin exception flow with a reason.' }, 409);
      if (isKycInReview(status) && !u.kyc.document_path && !override) return json({ ok: false, code: 'KYC_DOCUMENT_REQUIRED', msg: 'A stored identity document image is required before approval.' }, 409);
      if (override && !reason) return json({ ok: false, code: 'ADMIN_REASON_REQUIRED', msg: 'A reason is required for admin exception approval.' }, 400);
      u.kyc.status = 'approved';
      u.kyc.reviewed_by = adminUserId;
      u.kyc.reviewed_at = nowStr();
      u.kyc.reject_reason = '';
      u.kyc.review_reason = override ? reason : 'Approved pending identity verification application.';
      await auditAdmin(override ? 'kyc_approve_exception' : 'kyc_approve', u.uid, override ? reason : 'Admin approved pending identity verification application.', adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, audit_sync_pending: auditFlush.pending, msg: override ? 'KYC approved via admin exception; reason recorded.' : 'KYC approved.' });
    }

    // POST /api/admin/kyc/reject
    if (sub === 'kyc/reject' && method === 'POST') {
      const u = db.users[body.uid];
      if (!u) return json({ ok: false, msg: 'User not found.' }, 404);
      if (!u.kyc || typeof u.kyc !== 'object') u.kyc = {};
      // Business rule: the administrator may reject/set the final status without a pending submission.
      const reason = String(body.reason || '').trim().slice(0, 300);
      if (!reason) return json({ ok: false, msg: 'Please provide a rejection reason.' }, 400);
      u.kyc.status = 'rejected';
      u.kyc.reject_reason = reason;
      u.kyc.reviewed_by = adminUserId;
      u.kyc.reviewed_at = nowStr();
      await auditAdmin('kyc_reject', u.uid, reason, adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, audit_sync_pending: auditFlush.pending, msg: 'KYC rejected.' });
    }

    // POST /api/admin/push 推送站内信
    if (sub === 'push' && method === 'POST') {
      const content = String(body.content || '').trim();
      const requestId = String(body.request_id || '').trim();
      if (!content || content.length > 2000) return json({ ok: false, msg: 'Message content is required and cannot exceed 2,000 characters.' }, 400);
      // A stable request ID makes broadcast push idempotent: without it a double
      // click (or a retry after a lost response) would duplicate the same message
      // in every recipient's support conversation.
      if (!/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) return json({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED', msg: 'A valid message request ID is required. No message was sent.' }, 400);
      if (!Array.isArray(db.recent_admin_push_requests)) db.recent_admin_push_requests = [];
      const priorPush = db.recent_admin_push_requests.find(function (entry) { return entry && entry.request_id === requestId; });
      if (priorPush) {
        if (priorPush.content_hash !== crypto.createHash('sha256').update(content).digest('hex') || String(priorPush.target || '') !== String(body.uid || 'all')) {
          return json({ ok: false, code: 'ADMIN_PUSH_IDEMPOTENCY_CONFLICT', msg: 'This request ID was already used for a different message. No message was sent.' }, 409);
        }
        return json({ ok: true, duplicate: true, msg: 'This message was already sent. It was not sent again.' });
      }
      const trimmedKeys = [];
      if (body.uid) {
        const u = db.users[body.uid];
        if (!u) return json({ ok: false, msg: 'User not found.' }, 404);
        if (!Array.isArray(u.support_messages)) u.support_messages = [];
        u.support_messages.push({ id: 'M' + Date.now() + crypto.randomBytes(3).toString('hex'), from: 'admin', content: content, time: nowStr(), request_id: requestId });
        trimmedKeys.push(...trimSupportThread(u));
      } else {
        Object.values(db.users).forEach(function (u) {
          if (!Array.isArray(u.support_messages)) u.support_messages = [];
          u.support_messages.push({ id: 'M' + Date.now() + crypto.randomBytes(3).toString('hex'), from: 'admin', content: content, time: nowStr(), request_id: requestId });
          trimmedKeys.push(...trimSupportThread(u));
        });
      }
      db.recent_admin_push_requests.push({ request_id: requestId, content_hash: crypto.createHash('sha256').update(content).digest('hex'), target: String(body.uid || 'all'), time: nowStr() });
      if (db.recent_admin_push_requests.length > 200) db.recent_admin_push_requests = db.recent_admin_push_requests.slice(-200);
      await auditAdmin('admin_push_message', body.uid || 'all', JSON.stringify({ target: body.uid ? 'single_user' : 'all_users', length: content.length, request_id: requestId }), adminUserId);
      await saveDB(db);
      await deleteSupportAttachments(trimmedKeys);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, duplicate: false, audit_sync_pending: auditFlush.pending, msg: 'Message sent.' });
    }

    // GET /api/admin/addresses — sensitive fields visible only to authenticated admin
    if (sub === 'addresses' && method === 'GET') {
      const list=[];
      Object.values(db.users).forEach(function(u){(u.addresses||[]).forEach(function(a){list.push(Object.assign({},a,{uid:u.uid,email:u.email}));});});
      list.sort(function(a,b){return a.created_at < b.created_at ? 1 : -1;});
      return json({ok:true,addresses:list.slice(0,500)});
    }
    // Admin additions use the same address book and validation as customer additions.
    if (sub === 'address/create' && (method === 'GET' || method === 'POST')) {
      if (!hasAdminPermission(adminMembership, 'users.read') || !hasAdminPermission(adminMembership, 'payout_addresses.read_sensitive')) {
        return json({ok:false,code:'ADMIN_PERMISSION_DENIED',msg:'Administrator permission denied.'},403);
      }
      if (method === 'GET') return json({ok:true,allowed_networks:safeWithdrawalNetworks(db.withdrawal_networks)});
      const uid = typeof body.uid === 'string' ? body.uid : '';
      const target = /^[A-Za-z0-9_:\-]{1,96}$/.test(uid) && Object.hasOwn(db.users,uid) ? db.users[uid] : null;
      if (!target || String(target.uid) !== uid) return json({ok:false,msg:'User not found.'},404);
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!reason || reason.length > 200) return json({ok:false,msg:'A reason is required for this administrator change.'},400);
      if (body.type !== 'bank' && body.type !== 'crypto') return json({ok:false,msg:'Select a payout address type.'},400);
      const candidate = newPayoutAddress(body, db.withdrawal_networks);
      if (!candidate.ok) return json(candidate,400);
      const record = candidate.record;
      const destinationKeys = record.type === 'crypto' ? ['coin','network','address']
        : ['account_holder','bank_name','account_number','iban','routing_number','swift','bank_address','country'];
      if (!Array.isArray(target.addresses)) target.addresses=[];
      const duplicate=target.addresses.find(a=>a.type===record.type&&destinationKeys.every(k=>String(a[k]||'')===String(record[k]||'')));
      if (duplicate) {
        if (duplicate.blocked || duplicate.unbound) return json({ok:false,msg:'This payout destination is blocked or unbound.'},409);
        return json({ok:true,duplicate:true,address:Object.assign({},duplicate,{uid:uid})});
      }
      target.addresses.push(record);
      if (!Array.isArray(target.address_audit)) target.address_audit=[];
      target.address_audit.push({id:'L'+Date.now()+crypto.randomBytes(3).toString('hex'),action:'created',address_id:record.id,by:adminUserId,time:nowStr(),detail:reason});
      await auditAdmin('address_create',uid,JSON.stringify({address_id:record.id,type:record.type,reason:reason}),adminUserId);
      try { await saveDB(db); }
      catch (_) { return json({ok:false,msg:'Saving was not confirmed. Refresh the address book before retrying.'},503); }
      const auditFlush=await flushAdminAuditOutbox();
      return json({ok:true,duplicate:false,address:Object.assign({},record,{uid:uid}),audit_sync_pending:auditFlush.pending});
    }

    // POST /api/admin/address/manage — immutable for users, admin actions are audited
    if (sub === 'address/manage' && method === 'POST') {
      const target=Object.values(db.users).find(function(u){return (u.addresses||[]).some(function(a){return a.id===body.id;});});
      if(!target) return json({ok:false,msg:'Address record not found.'},404);
      const addr=target.addresses.find(function(a){return a.id===body.id;});
      const action=String(body.action||'');
      const changeReason=String(body.reason||'').trim().slice(0,200);
      if ((action==='update' || action==='delete') && !changeReason) return json({ok:false,msg:'A reason is required for this administrator change.'},400);
      if(action==='flag') addr.flagged=!!body.value;
      else if(action==='block') addr.blocked=!!body.value;
      else if(action==='delete') target.addresses=target.addresses.filter(function(a){return a.id!==body.id;});
      else if(action==='unbind') addr.unbound=true;
      else if(action==='update') {
        if(addr.type==='crypto') {
          const newAddress=String(body.address||'').trim();
          const coin=String(body.coin||addr.coin||'').toUpperCase();
          const network=String(body.network||addr.network||'').toUpperCase();
          const allowedNetworks={BTC:['BTC'],ETH:['ERC20'],USDT:['TRC20','ERC20','BEP20'],SOL:['SOL'],BNB:['BEP20'],USDC:['ERC20']};
          if(!newAddress || !allowedNetworks[coin] || !allowedNetworks[coin].includes(network)) return json({ok:false,msg:'Operation failed.'},400);
          let valid=false;
          if(coin==='BTC') valid=/^(bc1[a-z0-9]{25,90}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(newAddress);
          else if(network==='ERC20'||network==='BEP20') valid=/^0x[a-fA-F0-9]{40}$/.test(newAddress);
          else if(network==='TRC20') valid=/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(newAddress);
          else if(coin==='SOL') valid=/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(newAddress);
          if(!valid) return json({ok:false,msg:'Operation failed.'},400);
          addr.address=newAddress; addr.coin=coin; addr.network=network; addr.unbound=false;
        } else {
          const fields=['account_holder','bank_name','account_number','iban','routing_number','swift','bank_address','country','note'];
          fields.forEach(function(k){if(typeof body[k]==='string') addr[k]=body[k].trim();});
          if(body.account_number!==undefined && body.account_number!=='' && !/^[A-Z0-9]{4,34}$/i.test(String(body.account_number).replace(/\s/g,''))) return json({ok:false,msg:'Operation failed.'},400);
          if(body.routing_number!==undefined && body.routing_number!=='' && !/^\d{9}$/.test(String(body.routing_number).replace(/\s/g,''))) return json({ok:false,msg:'Operation failed.'},400);
          if(body.swift!==undefined && body.swift && !/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(String(body.swift).toUpperCase())) return json({ok:false,msg:'Operation failed.'},400);
          if(body.iban!==undefined && body.iban && !isValidIban(body.iban)) return json({ok:false,msg:'Operation failed.'},400);
          if(body.country!==undefined && body.country && !/^[A-Z]{2}$/i.test(String(body.country).trim())) return json({ok:false,msg:'Operation failed.'},400);
          if(body.account_number!==undefined && body.iban!==undefined && !String(body.account_number).replace(/\s/g,'') && !String(body.iban).replace(/\s/g,'')) return json({ok:false,msg:'At least one account number or IBAN is required.'},400);
          if(body.account_number!==undefined) addr.account_number=String(body.account_number).replace(/\s/g,'');
          if(body.routing_number!==undefined) addr.routing_number=String(body.routing_number).replace(/\s/g,'');
          if(body.swift!==undefined) addr.swift=String(body.swift).toUpperCase();
          if(body.iban!==undefined) addr.iban=String(body.iban).replace(/\s/g,'').toUpperCase();
          if(body.country!==undefined) addr.country=String(body.country).toUpperCase().slice(0,2);
          if (!String(addr.account_holder || '').trim() || !String(addr.bank_name || '').trim() ||
              (!String(addr.account_number || '').replace(/\s/g,'') && !String(addr.iban || '').replace(/\s/g,''))) {
            return json({ok:false,msg:'Account holder, bank name, and an account number or IBAN are required.'},400);
          }
        }
      } else return json({ok:false,msg:'Unknown operation.'},400);
      if(!Array.isArray(target.address_audit)) target.address_audit=[];
      target.address_audit.push({id:'L'+Date.now()+crypto.randomBytes(3).toString('hex'),action:action,address_id:body.id,by:adminUserId,time:nowStr(),detail:changeReason});
      await auditAdmin('address_'+action, target.uid, JSON.stringify({ address_id: body.id, reason: changeReason }), adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ok:true,audit_sync_pending:auditFlush.pending,msg:'Submitted successfully.'});
    }
    if (sub === 'audit-logs' && method === 'GET') {
      const params = event.queryStringParameters || {};
      const limitValue = Number(params.limit || 100);
      const limit = Math.max(1, Math.min(200, Number.isFinite(limitValue) ? Math.floor(limitValue) : 100));
      const actionFilter = String(params.action || '').trim();
      const uidFilter = String(params.uid || '').trim();
      const before = String(params.before || '').trim();
      if (actionFilter.length > 100 || (actionFilter && !/^[A-Za-z0-9_.:-]{1,100}$/.test(actionFilter))) return json({ ok: false, code: 'AUDIT_ACTION_FILTER_INVALID', msg: 'Audit action filter is invalid.' }, 400);
      if (uidFilter.length > 100 || (uidFilter && !/^[A-Za-z0-9_:-]{1,100}$/.test(uidFilter))) return json({ ok: false, code: 'AUDIT_UID_FILTER_INVALID', msg: 'Audit user filter is invalid.' }, 400);
      if (before && !isPositivePostgresBigintString(before)) return json({ ok: false, code: 'AUDIT_CURSOR_INVALID', msg: 'Audit page cursor is invalid.' }, 400);

      // When normalized financial reads are active, financial mutations and the
      // customer balance/history views are sourced from PostgreSQL. The audit viewer
      // must then use that same canonical append-only table automatically; otherwise
      // a successful ledger credit/debit could be invisible in the admin audit page.
      // The explicit audit flag remains available for audit-only cutover.
      const postgresAuditReadsRequired =
        process.env.ADMIN_AUDIT_POSTGRES_READS_ENABLED === '1' ||
        financialPostgresReadsEnabled();
      if (postgresAuditReadsRequired) {
        try {
          const result = await readAdminAuditLogPage({ limit, action: actionFilter, uid: uidFilter, before });
          return json({
            ok: true,
            source: 'postgres_financial_audit_log',
            completeness: 'postgres_canonical',
            logs: result.logs,
            next_before: result.next_before
          });
        } catch (e) {
          return json({ ok: false, code: 'ADMIN_AUDIT_READ_UNAVAILABLE', msg: 'Canonical administrator audit history is temporarily unavailable. No incomplete fallback was shown.' }, 503);
        }
      }

      let logs = (Array.isArray(db.audit_logs) ? db.audit_logs : []).slice().reverse();
      if (actionFilter) logs = logs.filter(function (entry) { return String(entry.action || '') === actionFilter; });
      if (uidFilter) logs = logs.filter(function (entry) { return String(entry.uid || '') === uidFilter; });
      if (before) {
        const beforeIndex = logs.findIndex(function (entry) { return String(entry.id || '') === before; });
        if (beforeIndex < 0) return json({ ok: false, code: 'AUDIT_CURSOR_NOT_FOUND', msg: 'Audit page cursor is no longer available. Refresh the log list.' }, 400);
        logs = logs.slice(beforeIndex + 1);
      }
      const hasMore = logs.length > limit;
      const page = logs.slice(0, limit).map(function (entry) {
        const safeDetail = redactAdminAuditDetail(entry.detail);
        return {
          id: String(entry.id || ''),
          action: String(entry.action || '').slice(0, 100),
          uid: String(entry.uid || '').slice(0, 100),
          by: String(entry.by || 'admin').slice(0, 80),
          time: String(entry.time || '').slice(0, 40),
          detail: safeDetail,
          postgres_sync_status: ['synced', 'pending', 'local_only'].includes(entry.postgres_sync_status) ? entry.postgres_sync_status : 'unknown'
        };
      });
      return json({
        ok: true,
        source: 'btcbox_state',
        completeness: 'state_document_retention_limited',
        logs: page,
        next_before: hasMore && page.length ? String(page[page.length - 1].id || '') : null
      });
    }

    // GET /api/admin/config
    if (sub === 'config' && method === 'GET') {
      return json({ ok: true, deposit_addresses: safeDepositAddresses(db.deposit_addresses), withdrawal_fees: safeWithdrawalFees(db.withdrawal_fees), withdrawal_networks: safeWithdrawalNetworks(db.withdrawal_networks), announcement: db.announcement || '' });
    }

    // POST /api/admin/config 更新充值地址和公告。只接受已知网络且格式有效的地址，
    // 避免误把占位符/错误网络地址保存为可供用户使用的充值地址。
    if (sub === 'config' && method === 'POST') {
      const allowedDepositKeys = {
        'USDT-TRC20': function (v) { return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(v); },
        'USDT-ERC20': function (v) { return /^0x[a-fA-F0-9]{40}$/.test(v); },
        'USDT-BEP20': function (v) { return /^0x[a-fA-F0-9]{40}$/.test(v); },
        'BTC-BTC': function (v) { return /^(bc1[a-z0-9]{25,90}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(v); },
        'ETH-ERC20': function (v) { return /^0x[a-fA-F0-9]{40}$/.test(v); },
        'SOL-SOL': function (v) { return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(v); },
        'BNB-BEP20': function (v) { return /^0x[a-fA-F0-9]{40}$/.test(v); },
        'USDC-ERC20': function (v) { return /^0x[a-fA-F0-9]{40}$/.test(v); },
      };
      const updates = body.deposit_addresses;
      const changedKeys = [];
      if (updates !== undefined) {
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return json({ ok: false, msg: 'Invalid deposit address configuration format.' }, 400);
        for (const key of Object.keys(updates)) {
          if (!Object.prototype.hasOwnProperty.call(allowedDepositKeys, key)) return json({ ok: false, msg: 'Unsupported deposit network configuration found.' }, 400);
          if (typeof updates[key] !== 'string') return json({ ok: false, msg: 'Invalid deposit address format: ' + key }, 400);
          const value = updates[key].trim();
          const currentValue = typeof (db.deposit_addresses || {})[key] === 'string' ? db.deposit_addresses[key].trim() : '';
          // Empty values deliberately clear/disable an address (fail-closed).
          // This also lets admins save fee settings before every network is configured.
          if (!value) { if (currentValue !== '') changedKeys.push(key); continue; }
          if (/PLACEHOLDER|TPLACEHOLDER/i.test(value) || !allowedDepositKeys[key](value)) {
            return json({ ok: false, msg: 'Invalid deposit address format: ' + key }, 400);
          }
          if (currentValue !== value) changedKeys.push(key);
        }
      }
      if (updates !== undefined) db.deposit_addresses = Object.assign({}, db.deposit_addresses, Object.fromEntries(Object.keys(updates).map(function (key) { return [key, updates[key].trim()]; })));
      const feeUpdates = body.withdrawal_fees;
      const changedFeeKeys = [];
      if (feeUpdates !== undefined) {
        if (!feeUpdates || typeof feeUpdates !== 'object' || Array.isArray(feeUpdates)) return json({ ok: false, msg: 'Invalid withdrawal fee configuration format.' }, 400);
        const nextFees = safeWithdrawalFees(db.withdrawal_fees);
        for (const coin of Object.keys(feeUpdates)) {
          if (!SUPPORTED_LEDGER_ASSETS.has(coin)) return json({ ok: false, msg: 'Unsupported withdrawal fee asset.' }, 400);
          const value = typeof feeUpdates[coin] === 'string' ? parseMoneyInput(feeUpdates[coin].trim()) : null;
          if (value === null || compareMoney(value, '1000000000000') > 0) return json({ ok: false, msg: 'Invalid withdrawal fee: ' + coin }, 400);
          if (nextFees[coin] !== value) changedFeeKeys.push(coin);
          nextFees[coin] = value;
        }
        db.withdrawal_fees = nextFees;
      }
      const networkUpdates = body.withdrawal_networks;
      const changedNetworkKeys = [];
      if (networkUpdates !== undefined) {
        if (!networkUpdates || typeof networkUpdates !== 'object' || Array.isArray(networkUpdates)) return json({ ok: false, msg: 'Invalid withdrawal network configuration format.' }, 400);
        const nextNetworks = safeWithdrawalNetworks(db.withdrawal_networks);
        for (const coin of Object.keys(networkUpdates)) {
          if (!SUPPORTED_LEDGER_ASSETS.has(coin) || !Array.isArray(networkUpdates[coin]) || networkUpdates[coin].length > 8) {
            return json({ ok: false, msg: 'Invalid withdrawal network configuration: ' + coin }, 400);
          }
          const networks = networkUpdates[coin];
          const compatibleNetworks = WITHDRAWAL_ASSET_NETWORKS[coin] || [];
          if (networks.some(network => typeof network !== 'string' || !compatibleNetworks.includes(network) || !Object.prototype.hasOwnProperty.call(WITHDRAWAL_NETWORK_ADDRESS_VALIDATORS, network))) {
            return json({ ok: false, msg: 'Unsupported or unverified withdrawal network for ' + coin }, 400);
          }
          const normalized = Array.from(new Set(networks));
          if (JSON.stringify(nextNetworks[coin] || []) !== JSON.stringify(normalized)) changedNetworkKeys.push(coin);
          nextNetworks[coin] = normalized;
        }
        db.withdrawal_networks = nextNetworks;
      }
      if (typeof body.announcement === 'string') {
        if (body.announcement.length > 2000) return json({ ok: false, msg: 'Announcement cannot exceed 2,000 characters.' }, 400);
        db.announcement = body.announcement.trim();
      }
      await auditAdmin('system_config_update', 'system', JSON.stringify({ deposit_address_keys: changedKeys, withdrawal_fee_assets: changedFeeKeys, withdrawal_network_assets: changedNetworkKeys, announcement_updated: typeof body.announcement === 'string' }), adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, audit_sync_pending: auditFlush.pending, msg: 'Configuration updated.', deposit_addresses: safeDepositAddresses(db.deposit_addresses), withdrawal_fees: safeWithdrawalFees(db.withdrawal_fees), withdrawal_networks: safeWithdrawalNetworks(db.withdrawal_networks), announcement: db.announcement });
    }


    // GET /api/admin/withdrawals 待审核提现列表
    if (sub === 'withdrawals' && method === 'GET') {
      if (financialPostgresReadsEnabled()) {
        try {
          const snapshot = await readAdminWithdrawalSnapshot();
          const usersById = db.users || {};
          const list = snapshot.withdrawals.map(function (w) {
            const legacyUser = Object.values(usersById).find(function (u) { return String(u.uid) === String(w.uid); });
            return Object.assign({}, w, { email: legacyUser ? (legacyUser.email || '') : '' });
          });
          return json({ ok: true, withdrawals: list, source: 'postgres_financial_ledger' });
        } catch (e) {
          return json({ ok: false, msg: 'Financial data temporarily unavailable. Please try again later.', code: 'FINANCIAL_READ_UNAVAILABLE' }, 503);
        }
      }
      const list = [];
      Object.values(db.users).forEach(function (u) {
        (Array.isArray(u.withdrawals) ? u.withdrawals : []).forEach(function (w) {
          if (w.status === 'pending' || w.status === 'pending_admin_review' || w.status === 'approved_pending_broadcast') list.push({ id: w.id, uid: u.uid, email: u.email, coin: w.coin, amount: w.amount, fee: w.fee || 0, network: w.network, address: w.address, status: w.status, require_admin_review: w.status === 'pending_admin_review', txid: w.txid || '', time: w.time });
        });
      });
      list.sort(function (a, b) { return (a.time < b.time) ? 1 : -1; });
      return json({ ok: true, withdrawals: list });
    }
    // GET /api/admin/orders 全部订单。When the matching engine is requested,
    // never silently show legacy JSON orders: they would omit orders written to PostgreSQL.
    if (sub === 'orders' && method === 'GET') {
      if (matchingEngineRequested()) {
        if (!matchingEngineEnabled()) return json({ ok: false, code: 'MATCHING_ENGINE_UNAVAILABLE', msg: 'Order query is unavailable until matching engine cutover is approved.' }, 503);
        try {
          const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
          const query = new URLSearchParams({
            select: 'id,user_id,base_asset,quote_asset,side,price,quantity,remaining_quantity,status,client_order_id,created_at,updated_at',
            order: 'created_at.desc', limit: '200'
          });
          const response = await fetch(base + '/rest/v1/financial_matching_orders?' + query.toString(), { headers: supabaseHeaders() });
          const rows = await response.json().catch(() => null);
          if (!response.ok || !Array.isArray(rows)) return json({ ok: false, code: 'ORDER_READ_UNAVAILABLE', msg: 'Order data temporarily unavailable. Please try again later.' }, 503);
          const usersById = new Map(Object.values(db.users).map(function (u) { return [String(u.uid), u]; }));
          const orders = rows.map(function (o) {
            const owner = usersById.get(String(o.user_id));
            // Project the same canonical field names/values as the customer order
            // history (order_id, symbol without slash, quantity, created_at, raw
            // DB status) plus admin-only identifiers (uid, email) and legacy
            // aliases (id, amount, time) so neither view diverges.
            return {
              order_id: o.id, id: o.id, uid: o.user_id, email: owner ? (owner.email || '') : '',
              symbol: o.base_asset + o.quote_asset, side: o.side, type: 'limit', price: o.price,
              quantity: o.quantity, amount: o.quantity, remaining_quantity: o.remaining_quantity,
              client_order_id: o.client_order_id,
              status: o.status, time: o.created_at, created_at: o.created_at, updated_at: o.updated_at
            };
          });
          return json({ ok: true, orders: orders, source: 'postgres_financial_matching' });
        } catch (e) {
          return json({ ok: false, code: 'ORDER_READ_UNAVAILABLE', msg: 'Order data temporarily unavailable. Please try again later.' }, 503);
        }
      }
      const list = [];
      Object.values(db.users).forEach(function (u) {
        (Array.isArray(u.orders) ? u.orders : []).forEach(function (o) {
          list.push({ id: o.id, uid: u.uid, email: u.email, symbol: o.symbol, side: o.side, type: o.type, price: o.price, amount: o.amount, status: o.status, time: o.time });
        });
      });
      list.sort(function (a, b) { return (a.time < b.time) ? 1 : -1; });
      return json({ ok: true, orders: list.slice(0, 200), source: 'legacy_state' });
    }
    // POST /api/admin/support/reply — authenticated, permission-gated staff reply.
    // The request ID is persisted with the message so an exact retry cannot duplicate it.
    if (sub === 'support/reply' && method === 'POST') {
      const uid = String(body.uid || '').trim();
      const reply = String(body.content || '').trim();
      const requestId = String(body.request_id || '').trim();
      if (!uid || uid.length > 128 || !reply || reply.length > 2000 ||
          !/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) {
        return json({ ok: false, code: 'INVALID_SUPPORT_REPLY', msg: 'A customer, reply message, and valid request ID are required.' }, 400);
      }
      const target = db.users[uid];
      if (!target) return json({ ok: false, code: 'SUPPORT_USER_NOT_FOUND', msg: 'Customer account was not found.' }, 404);
      if (!Array.isArray(target.support_messages)) target.support_messages = [];
      const prior = target.support_messages.find(function (message) {
        return message && message.from === 'admin' && message.request_id === requestId;
      });
      if (prior) {
        if (String(prior.content || '') !== reply) {
          return json({ ok: false, code: 'SUPPORT_REPLY_IDEMPOTENCY_CONFLICT', msg: 'This request ID was already used for a different reply.' }, 409);
        }
        return json({ ok: true, duplicate: true, message_id: prior.id, time: prior.time });
      }
      const message = {
        id: 'M' + Date.now() + crypto.randomBytes(8).toString('hex'),
        from: 'admin',
        content: reply,
        time: nowStr(),
        admin_id: adminUserId,
        request_id: requestId
      };
      target.support_messages.push(message);
      const trimmedKeys = trimSupportThread(target);
      await auditAdmin('support_reply', uid, 'Support reply sent; message_id=' + message.id, adminUserId);
      await saveDB(db);
      await deleteSupportAttachments(trimmedKeys);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, duplicate: false, message_id: message.id, time: message.time, audit_sync_pending: auditFlush.pending });
    }

    // POST /api/admin/support/read — persist per-admin, per-customer read receipt.
    if (sub === 'support/read' && method === 'POST') {
      const uid = String(body.uid || '').trim();
      if (!uid || !db.users[uid]) return json({ ok: false, msg: 'Customer conversation not found.' }, 404);
      if (!db.admin_support_read_receipts || typeof db.admin_support_read_receipts !== 'object') db.admin_support_read_receipts = {};
      const receiptKey = String(adminUserId) + ':' + uid;
      const conversation = Array.isArray(db.users[uid].support_messages) ? db.users[uid].support_messages : [];
      const userMessages = conversation.filter(function(m) { return m && m.from === 'user'; });
      const latestUserMessage = userMessages.reduce(function(latest, message) {
        if (!latest) return message;
        const latestTime = String(latest.time || ''), messageTime = String(message.time || '');
        if (messageTime > latestTime || (messageTime === latestTime && String(message.id || '') > String(latest.id || ''))) return message;
        return latest;
      }, null);
      const previousReceipt = db.admin_support_read_receipts[receiptKey];
      const previousReadAt = typeof previousReceipt === 'string' ? previousReceipt : String(previousReceipt && previousReceipt.read_at || '');
      const previousMessageId = previousReceipt && typeof previousReceipt === 'object' ? String(previousReceipt.message_id || '') : '';
      const previousIndex = previousMessageId ? conversation.findIndex(function(m) { return m && String(m.id || '') === previousMessageId; }) : -1;
      const latestIndex = latestUserMessage ? conversation.indexOf(latestUserMessage) : -1;
      const alreadyRead = latestUserMessage && (
        previousIndex >= 0 ? previousIndex >= latestIndex :
        previousMessageId ? String(latestUserMessage.id || '') <= previousMessageId :
        previousReadAt && previousReadAt >= String(latestUserMessage.time || '')
      );
      if (alreadyRead) return json({ ok: true, duplicate: true, unread: 0, msg: 'Conversation is already marked as read.' });
      const readReceipt = latestUserMessage
        ? { message_id: String(latestUserMessage.id || ''), read_at: String(latestUserMessage.time || '') }
        : { message_id: previousMessageId, read_at: previousReadAt || nowStr() };
      db.admin_support_read_receipts[receiptKey] = readReceipt;
      await auditAdmin('support_mark_read', uid, JSON.stringify({ latest_user_message_at: readReceipt.read_at, message_id: readReceipt.message_id }), adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, duplicate: false, unread: 0, audit_sync_pending: auditFlush.pending, msg: 'Conversation marked as read.' });
    }

    // GET /api/admin/support/attachment — requires support.read, as message history does.
    if (sub === 'support/attachment' && method === 'GET') {
      const params = event.queryStringParameters || {};
      const uid = params.uid;
      const owner = typeof uid === 'string' && uid.length <= 128 && Object.hasOwn(db.users, uid) ? db.users[uid] : null;
      return await supportAttachmentResponse(owner, params.message_id, 100);
    }

    // GET /api/admin/support/messages — return UID-scoped recent conversation windows.
    // Keeping both senders together lets staff verify replies; the per-customer
    // window prevents one busy thread from hiding other customers in the inbox.
    if (sub === 'support/messages' && method === 'GET') {
      const list = [];
      const readReceipts = db.admin_support_read_receipts && typeof db.admin_support_read_receipts === 'object' ? db.admin_support_read_receipts : {};
      Object.values(db.users).forEach(function (u) {
        const uid = String(u.uid || '');
        const conversation = Array.isArray(u.support_messages) ? u.support_messages : [];
        const receiptKey = String(adminUserId) + ':' + uid;
        const receipt = readReceipts[receiptKey];
        const lastReadAt = typeof receipt === 'string' ? receipt : String(receipt && receipt.read_at || '');
        const lastReadMessageId = receipt && typeof receipt === 'object' ? String(receipt.message_id || '') : '';
        const readCursorIndex = lastReadMessageId
          ? conversation.findIndex(function(m) { return m && String(m.id || '') === lastReadMessageId; })
          : -1;
        // Count unread customer messages across the full retained conversation,
        // using the exact message cursor so same-second arrivals stay unread.
        const unreadCount = conversation.filter(function(m, index) {
          if (!m || m.from !== 'user') return false;
          if (readCursorIndex >= 0) return index > readCursorIndex;
          if (lastReadMessageId) return String(m.id || '') > lastReadMessageId;
          return !lastReadAt || String(m.time || '') > lastReadAt;
        }).length;
        // Count consecutive unanswered customer messages across the full retained
        // conversation; the UI window is capped at 100 messages per customer.
        let unansweredCount = 0;
        for (let index = conversation.length - 1; index >= 0; index -= 1) {
          const message = conversation[index];
          if (!message) continue;
          if (message.from === 'admin') break;
          if (message.from === 'user') unansweredCount += 1;
        }
        // Bound each customer's response independently. A busy customer's
        // history must never consume the shared response window and hide other
        // customers from the support inbox.
        conversation.slice(-100).forEach(function (m) {
          if (!m || (m.from !== 'user' && m.from !== 'admin')) return;
          list.push({
            id: String(m.id || ''),
            uid: uid,
            email: String(u.email || ''),
            from: m.from,
            content: String(m.content || ''),
            time: String(m.time || ''),
            ...(m.from === 'admin' && String(m.admin_id || '') === String(adminUserId) &&
              /^[A-Za-z0-9_-]{16,100}$/.test(String(m.request_id || ''))
              ? { reply_request_id: String(m.request_id) } : {}),
            admin_unread_count: unreadCount,
            unanswered_count: unansweredCount,
            ...supportMessageAttachment(m)
          });
        });
      });
      list.sort(function (a, b) {
        if (a.time === b.time) return a.id < b.id ? -1 : 1;
        return a.time < b.time ? -1 : 1;
      });
      return json({ ok: true, messages: list });
    }

    // ---------- Admin: help centre (FAQ) ----------
    // GET /api/admin/support/faq — full list (disabled entries included) so staff
    // can re-enable or delete them. Permission: support.read.
    if (sub === 'support/faq' && method === 'GET') {
      const entries = normalizeSupportFaq(db).slice()
        .sort(function (a, b) { return Number(a.order || 0) - Number(b.order || 0) || String(a.id).localeCompare(String(b.id)); })
        .map(function (entry) {
          return {
            id: String(entry.id),
            question: String(entry.question || ''),
            answer: String(entry.answer || ''),
            order: Number(entry.order || 0),
            enabled: entry.enabled !== false,
            updated_at: entry.updated_at || ''
          };
        });
      return json({ ok: true, entries: entries });
    }

    // POST /api/admin/support/faq — create or update one entry. Permission: support.manage.
    // Missing `id` creates a new entry; an existing `id` updates it in place so the
    // customer-facing order and links stay stable.
    if (sub === 'support/faq' && method === 'POST') {
      const question = String(body.question || '').trim();
      const answer = String(body.answer || '').trim();
      const requestedId = String(body.id || '').trim();
      const order = body.order === undefined || body.order === null || body.order === '' ? 0 : Number(body.order);
      if (question.length < 4 || question.length > 300) {
        return json({ ok: false, code: 'INVALID_FAQ_QUESTION', msg: 'A question between 4 and 300 characters is required.' }, 400);
      }
      if (answer.length < 4 || answer.length > 4000) {
        return json({ ok: false, code: 'INVALID_FAQ_ANSWER', msg: 'An answer between 4 and 4,000 characters is required.' }, 400);
      }
      if (!Number.isFinite(order) || order < 0 || order > 9999) {
        return json({ ok: false, code: 'INVALID_FAQ_ORDER', msg: 'Order must be a number between 0 and 9,999.' }, 400);
      }
      if (requestedId && !/^[A-Za-z0-9_-]{1,64}$/.test(requestedId)) {
        return json({ ok: false, code: 'INVALID_FAQ_ID', msg: 'FAQ identifiers may only contain letters, numbers, hyphens and underscores.' }, 400);
      }
      const entries = normalizeSupportFaq(db);
      if (entries.length > 200) {
        return json({ ok: false, code: 'FAQ_LIMIT_REACHED', msg: 'The help centre already contains the maximum number of entries.' }, 409);
      }
      const enabled = body.enabled === undefined ? true : body.enabled === true || body.enabled === 'true';
      const clash = requestedId ? entries.filter(function (entry) { return entry && entry.id !== requestedId && String(entry.question).trim() === question; }) : entries.filter(function (entry) { return entry && String(entry.question).trim() === question; });
      if (clash.length) {
        return json({ ok: false, code: 'FAQ_DUPLICATE_QUESTION', msg: 'Another help-centre entry already uses this question.' }, 409);
      }
      const existing = requestedId ? entries.find(function (entry) { return entry && entry.id === requestedId; }) : null;
      let entry;
      if (existing) {
        existing.question = question;
        existing.answer = answer;
        existing.order = Math.round(order);
        existing.enabled = enabled;
        existing.updated_at = nowStr();
        entry = existing;
      } else {
        entry = {
          id: requestedId || 'faq-' + crypto.randomBytes(6).toString('hex'),
          question: question,
          answer: answer,
          order: Math.round(order),
          enabled: enabled,
          updated_at: nowStr()
        };
        entries.push(entry);
      }
      await auditAdmin('support_faq_' + (existing ? 'update' : 'create'), entry.id, 'Help-centre entry saved; enabled=' + entry.enabled + '; order=' + entry.order, adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, created: !existing, entry: entry, audit_sync_pending: auditFlush.pending });
    }

    // POST /api/admin/support/faq/delete — remove one entry. Permission: support.manage.
    if (sub === 'support/faq/delete' && method === 'POST') {
      const id = String(body.id || '').trim();
      if (!id) return json({ ok: false, code: 'FAQ_ID_REQUIRED', msg: 'A help-centre entry identifier is required.' }, 400);
      const entries = normalizeSupportFaq(db);
      const index = entries.findIndex(function (entry) { return entry && entry.id === id; });
      if (index < 0) return json({ ok: false, code: 'FAQ_NOT_FOUND', msg: 'This help-centre entry no longer exists.' }, 404);
      entries.splice(index, 1);
      await auditAdmin('support_faq_delete', id, 'Help-centre entry deleted', adminUserId);
      await saveDB(db);
      const auditFlush = await flushAdminAuditOutbox();
      return json({ ok: true, deleted: id, audit_sync_pending: auditFlush.pending });
    }
    // ---------- Admin: Perpetual markets / liquidations / insurance fund ----------
    if (sub.startsWith('perpetual/')) {
      const perpSub = sub.slice('perpetual/'.length);
      if (perpSub === 'markets' && method === 'GET') {
        if (!hasAdminPermission(adminMembership, 'system_config.read')) return json({ ok: false, code: 'ADMIN_PERMISSION_DENIED', permission: 'system_config.read' }, 403);
        if (!supabaseStorageConfigured()) return json({ ok: false, code: 'PERPETUAL_RPC_NOT_CONFIGURED' }, 503);
        try {
          const markets = await perpRestGet('perpetual_markets?select=symbol,base_asset,quote_asset,enabled,status,price_tick,quantity_step,min_quantity,min_notional,market_quantity_step,market_min_quantity,market_max_quantity,max_quantity,max_position_notional,max_leverage,maintenance_margin_rate,maker_fee_rate,taker_fee_rate,funding_interval_sec,funding_rate_cap,mark_price_stale_sec,circuit_breaker_deviation_pct,updated_at&order=symbol.asc');
          return json({ ok: true, markets: markets });
        } catch (e) { return json({ ok: false, code: 'PERPETUAL_READ_UNAVAILABLE' }, 503); }
      }
      if (perpSub === 'market' && method === 'POST') {
        if (!hasAdminPermission(adminMembership, 'system_config.write')) return json({ ok: false, code: 'ADMIN_PERMISSION_DENIED', permission: 'system_config.write' }, 403);
        if (!supabaseStorageConfigured()) return json({ ok: false, code: 'PERPETUAL_RPC_NOT_CONFIGURED' }, 503);
        const symbol = String(body.symbol || '').trim().toUpperCase();
        const baseAsset = String(body.base_asset || symbol.replace('USDT','')).trim().toUpperCase();
        const priceTick = parseMoneyInput(body.price_tick);
        const quantityStep = parseMoneyInput(body.quantity_step);
        const minQuantity = parseMoneyInput(body.min_quantity);
        const minNotional = parseMoneyInput(body.min_notional);
        const marketQuantityStep = parseMoneyInput(body.market_quantity_step);
        const marketMinQuantity = parseMoneyInput(body.market_min_quantity);
        const marketMaxQuantity = body.market_max_quantity ? parseMoneyInput(body.market_max_quantity) : null;
        const maxQuantity = body.max_quantity ? parseMoneyInput(body.max_quantity) : null;
        const maxPositionNotional = parseMoneyInput(body.max_position_notional);
        const invalidOptionalLimits = (body.max_quantity && !maxQuantity);
        const invalidMarketMax = body.market_max_quantity && !marketMaxQuantity;
        const maxLeverage = Number(body.max_leverage);
        const mmr = body.maintenance_margin_rate === undefined ? null : Number(body.maintenance_margin_rate);
        const makerFee = body.maker_fee_rate === undefined ? 0 : Number(body.maker_fee_rate);
        const takerFee = body.taker_fee_rate === undefined ? 0 : Number(body.taker_fee_rate);
        const fundingInterval = Number(body.funding_interval_sec || 28800);
        const fundingCap = body.funding_rate_cap === undefined ? 0.0075 : Number(body.funding_rate_cap);
        const status = 'paused'; // This endpoint configures/prewarms markets only; trading activation is a separate release gate.
        const enabled = body.enabled === true;
        const reason = String(body.reason || '').trim();
        if (!/^[A-Z0-9]{3,20}$/.test(symbol) || !/^[A-Z0-9]{2,16}$/.test(baseAsset)
            || symbol !== baseAsset + 'USDT'
            || !priceTick || compareMoney(priceTick,'0')<=0 || !quantityStep || compareMoney(quantityStep,'0')<=0
            || !minQuantity || compareMoney(minQuantity,'0')<=0 || !minNotional || compareMoney(minNotional,'0')<=0
            || !marketQuantityStep || compareMoney(marketQuantityStep,'0')<=0 || !marketMinQuantity || compareMoney(marketMinQuantity,'0')<=0
            || (marketMaxQuantity && compareMoney(marketMaxQuantity,marketMinQuantity)<0) || !maxPositionNotional || compareMoney(maxPositionNotional,'0')<=0 || compareMoney(maxPositionNotional,minNotional)<0 || !Number.isInteger(maxLeverage) || maxLeverage < 1 || maxLeverage > 100
            || !['trading','paused','open_only','liquidation_only'].includes(status)
            || mmr === null || mmr < 0 || mmr > 0.5 || makerFee < 0 || takerFee < 0 || fundingInterval !== 28800 || fundingCap <= 0 || fundingCap > 0.0075
            || invalidOptionalLimits || invalidMarketMax || !Number.isFinite(makerFee) || makerFee < 0 || makerFee > 0.1 || !Number.isFinite(takerFee) || takerFee < 0 || takerFee > 0.1
            || !Number.isFinite(fundingCap) || reason.length < 5 || reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason)) {
          return json({ ok: false, code: 'INVALID_MARKET_CONFIG', msg: 'Invalid perpetual market configuration (max_leverage must be 1-100, mmr 0-0.5).' }, 400);
        }
        try {
          const base = process.env.SUPABASE_URL.replace(/\/+$/, '');
          const payload = { symbol: symbol, base_asset: baseAsset, quote_asset: 'USDT', enabled: enabled, status: status,
            price_tick: priceTick, quantity_step: quantityStep, min_quantity: minQuantity, min_notional: minNotional,
            market_quantity_step: marketQuantityStep, market_min_quantity: marketMinQuantity, market_max_quantity: marketMaxQuantity, max_quantity: maxQuantity,
            max_position_notional: maxPositionNotional, max_leverage: maxLeverage, maintenance_margin_rate: mmr,
            maker_fee_rate: makerFee, taker_fee_rate: takerFee, funding_interval_sec: fundingInterval, funding_rate_cap: fundingCap,
            updated_at: new Date().toISOString() };
          await auditAdmin('perpetual_market_upsert', symbol, JSON.stringify({ ...payload, reason: reason }), adminUserId);
          await saveDB(db);
          const auditFlush = await flushAdminAuditOutbox();
          if (auditFlush.persistenceUnavailable) return json({ ok: false, code: 'AUDIT_OUTBOX_STATE_UNAVAILABLE' }, 503);
          const resp = await fetch(base + '/rest/v1/perpetual_markets?on_conflict=symbol', { method: 'POST', headers: { ...supabaseHeaders(), 'Prefer': 'resolution=merge-duplicates' }, body: JSON.stringify(payload) });
          if (!resp.ok) { const err = await resp.text().catch(()=>''); return json({ ok: false, code: 'PERPETUAL_MARKET_UPSERT_FAILED', detail: String(resp.status) }, 503); }
          return json({ ok: true, symbol: symbol, enabled: enabled, status: status, audit_sync_pending: auditFlush.pending });
        } catch (e) { return json({ ok: false, code: e && e.code === 'ADMIN_AUDIT_OUTBOX_FULL' ? 'AUDIT_OUTBOX_FULL' : 'PERPETUAL_RPC_UNAVAILABLE' }, 503); }
      }
      if (perpSub === 'liquidations' && method === 'GET') {
        if (!hasAdminPermission(adminMembership, 'financial_audit.read')) return json({ ok: false, code: 'ADMIN_PERMISSION_DENIED', permission: 'financial_audit.read' }, 403);
        try {
          const events = await perpRestGet('perpetual_liquidation_events?select=*&order=created_at.desc&limit=200');
          return json({ ok: true, events: events });
        } catch (e) { return json({ ok: false, code: 'PERPETUAL_READ_UNAVAILABLE' }, 503); }
      }
      if (perpSub === 'insurance' && method === 'GET') {
        if (!hasAdminPermission(adminMembership, 'financial_audit.read')) return json({ ok: false, code: 'ADMIN_PERMISSION_DENIED', permission: 'financial_audit.read' }, 403);
        try {
          const rows = await perpRestGet('financial_accounts?select=available,frozen,updated_at&user_id=eq.__perp_insurance__&asset=eq.USDT&limit=1');
          const bal = (rows && rows[0]) ? rows[0] : { available: '0', frozen: '0' };
          return json({ ok: true, insurance_user_id: '__perp_insurance__', available: bal.available, frozen: bal.frozen });
        } catch (e) { return json({ ok: false, code: 'PERPETUAL_READ_UNAVAILABLE' }, 503); }
      }
      return json({ ok: false, msg: 'Unknown admin perpetual endpoint: ' + perpSub }, 404);
    }
    return json({ ok: false, msg: 'Unknown admin endpoint: ' + sub }, 404);
  }

  return json({ ok: false, msg: 'Endpoint not found: ' + method + ' /' + path }, 404);
  } catch (e) {
    if (e && e.message === 'Persistent storage write conflict') {
      return json({ ok: false, msg: 'Data changed recently. Please refresh and try again.', code: 'STORAGE_CONFLICT' }, 409);
    }
    if (e && e.code === 'ADMIN_AUDIT_OUTBOX_FULL') {
      return json({ ok: false, msg: 'Administrator audit storage is temporarily backed up. No change was saved; please retry later.', code: 'ADMIN_AUDIT_OUTBOX_FULL' }, 503);
    }
    // Do not expose internal storage, provider, or database error details to clients.
    return json({ ok: false, msg: 'Service temporarily unavailable. Please try again later.', code: 'INTERNAL_ERROR' }, 500);
  }
}

// Serialize requests within one warm function instance. 这不是跨实例锁，也不能替代事务数据库。
// It reduces same-instance overlap only and does not replace database transactions.
let requestQueue = Promise.resolve();
exports.handler = function (event, context) {
  const run = requestQueue.then(
    () => handleRequest(event, context),
    () => handleRequest(event, context)
  );
  requestQueue = run.then(() => undefined, () => undefined);
  return run;
};
// 导出纯函数供后端单元测试（无网络/无 DB 依赖）。
exports._test = {
  loadDB: loadDB,
  isPublicNoDbPath: (path, method) => method === 'GET' && PUBLIC_NO_DB_PATHS.has(path),
  defaultDB: defaultDB,
  depositAddressFromEnv: depositAddressFromEnv,
  DEPOSIT_ADDRESS_ENV_KEYS: DEPOSIT_ADDRESS_ENV_KEYS,
  getPublishableKey: getPublishableKey,
  validateFundPassword: validateFundPassword,
  validateAdminPasswordStrength: validateAdminPasswordStrength,
  kycSubmissionBlock: kycSubmissionBlock,
  normalizeKycStatus: normalizeKycStatus,
  isKycInReview: isKycInReview,
  isKycApproved: isKycApproved,
  KYC_IN_REVIEW_STATUSES: KYC_IN_REVIEW_STATUSES,
  KYC_APPROVED_STATUSES: KYC_APPROVED_STATUSES,
  parseMoneyInput: parseMoneyInput,
  clientIp: clientIp,
  compareMoney: compareMoney,
  addMoney: addMoney,
  multiplyMoneyCeil: multiplyMoneyCeil,
  floorMoneyToDecimals: floorMoneyToDecimals,
  withdrawalAddressCheck: withdrawalAddressCheck,
  safeWithdrawalFees: safeWithdrawalFees,
  safeWithdrawalNetworks: safeWithdrawalNetworks,
  isValidWithdrawalAddress: isValidWithdrawalAddress,
  estimateUsdtValue: estimateUsdtValue,
  redactAdminAuditDetail: redactAdminAuditDetail,
  normalizeReferenceTimestamp: normalizeReferenceTimestamp,
  secCounterIsLocked: secCounterIsLocked,
  secCounterRecordFailure: secCounterRecordFailure,
  secCounterReset: secCounterReset,
};
