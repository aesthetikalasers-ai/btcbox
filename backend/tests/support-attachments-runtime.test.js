'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { SUPPORT_ATTACHMENT_MAX_BYTES, parseSupportImage } = require('../support-attachments');

const core = path.resolve(__dirname, '../api-core.js');
const source = fs.readFileSync(core, 'utf8');
const localRequire = createRequire(core);
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMBAAX5SwwAAAAASUVORK5CYII=';
const attachment = { mime_type: 'image/png', data_base64: png };
const request_id = 'fixture-request-id-001';
const ownerUid = 'fixture-customer-a';
const otherUid = 'fixture-customer-b';

function setup(options = {}) {
  const env = {
    CONTEXT: 'dev', SUPABASE_URL: options.storage?.origin || 'https://isolated.fixture.test',
    SUPABASE_SECRET_KEY: options.storage?.serviceKey || 'server-only-fixture',
    BTCBOX_SUPPORT_ATTACHMENTS_ENABLED: options.disabled ? '0' : '1',
  };
  let state = {
    users: {
      [ownerUid]: { uid: ownerUid, support_messages: [] },
      [otherUid]: { uid: otherUid, support_messages: [] },
    },
    sessions: {
      owner: { uid: ownerUid, created_at: Date.now() },
      other: { uid: otherUid, created_at: Date.now() },
    },
  };
  let revision = 0;
  const objects = new Map();
  const storage = [];
  const fetchMock = async (input, init = {}) => {
    const url = new URL(input);
    assert.equal(url.origin, env.SUPABASE_URL);
    if (url.pathname === '/rest/v1/btcbox_state') return Response.json([{ revision, data: state }]);
    if (url.pathname === '/rest/v1/rpc/btcbox_save_state') {
      const input = JSON.parse(init.body);
      if (options.conflict) return Response.json(false);
      if (options.ambiguous) return Response.json({ unexpected: true });
      assert.equal(input.p_expected_revision, revision);
      state = input.p_data;
      revision++;
      return Response.json(true);
    }
    const storagePrefix = '/storage/v1/';
    assert.ok(url.pathname.startsWith(storagePrefix), 'unexpected mocked upstream call');
    storage.push([init.method, url.pathname]);
    assert.equal(init.headers.Authorization, 'Bearer ' + env.SUPABASE_SECRET_KEY);
    assert.equal(init.redirect, 'error');
    if (options.storage) return fetch(url, init);
    if (url.pathname === storagePrefix + 'bucket/support-attachments') {
      return Response.json({
        id: 'support-attachments', public: !!options.publicBucket, file_size_limit: SUPPORT_ATTACHMENT_MAX_BYTES,
        allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp'],
      });
    }
    if (init.method === 'DELETE') {
      for (const key of JSON.parse(init.body).prefixes) objects.delete(key);
      return Response.json([]);
    }
    if (init.method === 'POST') {
      assert.equal(init.headers['x-upsert'], 'false');
      assert.equal(init.headers['Content-Type'], 'image/png');
      objects.set(url.pathname.split('/support-attachments/')[1], Buffer.from(init.body));
      return Response.json({ ok: true });
    }
    assert.ok(url.pathname.startsWith(storagePrefix + 'object/authenticated/support-attachments/'));
    const key = url.pathname.split('/support-attachments/')[1];
    const bytes = objects.get(key);
    return bytes ? new Response(bytes) : new Response(null, { status: 404 });
  };
  const customRequire = id => id !== './admin-auth' ? localRequire(id) : {
    authorizeSupabaseAdmin: async ({ authorization }) => {
      if (!authorization) return { ok: false, status: 401 };
      return { ok: true, user: { id: 'fixture-admin' },
        membership: { status: 'active', permissions: authorization === 'Bearer staff' ? ['support.read'] : ['users.read'] } };
    },
  };
  const mod = { exports: {} };
  const factory = vm.runInThisContext('(function(require,module,exports,process,Buffer,fetch,AbortSignal,URL,console){' +
    source + '\nexports.handleSupportTest=handleRequest;\n})');
  factory(customRequire, mod, mod.exports, { env }, Buffer, fetchMock, AbortSignal, URL, { warn() {}, error() {} });
  const run = async (path, { session, staff, body, query } = {}) => {
    const r = await mod.exports.handleSupportTest({
      path: '/api/' + path, httpMethod: body ? 'POST' : 'GET', queryStringParameters: query,
      headers: { cookie: session ? 'session_token=' + session : '', authorization: staff ? 'Bearer ' + staff : '' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }, {});
    return { status: r.statusCode, body: JSON.parse(r.body), headers: r.headers };
  };
  return { env, run, get state() { return state; }, objects, storage };
}

test('support attachment is scoped to the customer and requires support.read for staff', async () => {
  const fx = setup();
  const before = await fx.run('support/messages', { session: 'owner' });
  assert.equal(before.body.attachment_upload_enabled, true);
  assert.equal(before.body.attachment_max_bytes, 700 * 1024);
  const body = { content: '', request_id, attachment };
  const result = await fx.run('support/chat', { session: 'owner', body });
  assert.equal(result.status, 200);
  const id = result.body.message_id;
  const metadata = { mime_type: 'image/png', size_bytes: Buffer.from(png, 'base64').length };
  assert.deepEqual((await fx.run('support/messages', { session: 'owner' })).body.messages[0].attachment, metadata);
  const inbox = await fx.run('admin/support/messages', { staff: 'staff' });
  assert.deepEqual(inbox.body.messages[0].attachment, metadata);
  assert.ok(!JSON.stringify(inbox.body).includes('object_key'));
  assert.ok(!JSON.stringify(fx.state).includes(png));
  const query = { message_id: id };
  const same = await fx.run('support/chat', { session: 'owner', body });
  assert.equal(same.body.message_id, id);
  assert.equal(same.body.duplicate, true);
  assert.equal(fx.objects.size, 1);
  assert.equal((await fx.run('support/chat', { session: 'owner', body: { content: 'changed', request_id } })).status, 409);
  const readsBefore = fx.storage.length;
  assert.equal((await fx.run('support/attachment', { query })).status, 401);
  assert.equal((await fx.run('support/attachment', { session: 'other', query: { ...query, uid: ownerUid } })).status, 404);
  assert.equal((await fx.run('admin/support/attachment', { staff: 'users-only', query: { ...query, uid: ownerUid } })).status, 403);
  assert.equal((await fx.run('admin/support/attachment', { staff: 'staff', query: { ...query, uid: otherUid } })).status, 404);
  assert.equal(fx.storage.length, readsBefore, 'denied lookups never reach object storage');
  fx.env.BTCBOX_SUPPORT_ATTACHMENTS_ENABLED = '0';
  const normalReader = await fx.run('support/attachment', { session: 'owner', query });
  const staffReader = await fx.run('admin/support/attachment', { staff: 'staff', query: { ...query, uid: ownerUid } });
  for (const response of [normalReader, staffReader]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers['Cache-Control'], 'private, no-store');
    assert.deepEqual(response.body.attachment, { ...metadata, data_base64: png });
  }

  const key = [...fx.objects.keys()][0];
  fx.objects.set(key, Buffer.alloc(metadata.size_bytes));
  assert.equal((await fx.run('support/attachment', { session: 'owner', query })).status, 503, 'unmatched digest is not served');
});

test('invalid or unavailable images fail before storing files, and text sends are independent', async () => {
  for (const options of [{ disabled: true }, { publicBucket: true }]) {
    const fx = setup(options);
    assert.equal((await fx.run('support/messages', { session: 'owner' })).body.attachment_upload_enabled, false);
    const body = { request_id, attachment };
    assert.equal((await fx.run('support/chat', { session: 'owner', body })).status, 503);
    assert.equal((await fx.run('support/chat', { session: 'owner', body: { request_id, content: 'Hello' } })).status, 200);
    assert.ok(!fx.storage.some(([method]) => method === 'POST'));
  }
  const fx = setup();
  const query = { request_id, attachment: { ...attachment, mime_type: 'image/webp' } };
  assert.equal((await fx.run('support/chat', { session: 'owner', body: query })).status, 400);
  assert.equal(fx.storage.length, 0, 'invalid MIME/data never leaves the API');
  const maximumEnvelope = JSON.stringify({ request_id: 'x'.repeat(100), content: '图'.repeat(2000),
    attachment: { mime_type: 'image/png', data_base64: Buffer.alloc(SUPPORT_ATTACHMENT_MAX_BYTES).toString('base64') } });
  assert.ok(Buffer.byteLength(maximumEnvelope, 'utf8') < 1024 * 1024);
  assert.equal(parseSupportImage({ ...attachment, data_base64: png.replace(/I=$/, 'J=') }), null);
  const excessive = Buffer.from(png, 'base64');
  excessive.writeUInt32BE(4097, 16);
  assert.equal(parseSupportImage({ ...attachment, data_base64: excessive.toString('base64') }), null);
});

test('explicit compare-and-swap conflict cleans up a private object without treating ambiguous persistence as failure to commit', async () => {
  for (const options of [{ conflict: true }, { ambiguous: true }]) {
    const fx = setup(options);
    const result = await fx.run('support/chat', { session: 'owner', body: { request_id, attachment } });
    assert.equal(result.status, options.conflict ? 409 : 500);
    assert.equal(fx.objects.size, options.conflict ? 0 : 1);
    assert.equal(fx.state.users[ownerUid].support_messages.length, 0);
  }
});

test('image uploads are bounded per account without disabling text', async () => {
  const fx = setup();
  fx.state.users[ownerUid].support_attachment_window = { started_at: Date.now(), count: 30 };
  assert.equal((await fx.run('support/chat', { session: 'owner', body: { request_id, attachment } })).status, 429);
  assert.equal((await fx.run('support/chat', { session: 'owner', body: { request_id, content: 'Hi' } })).status, 200);
  assert.equal(fx.storage.length, 0);
});

const localStorageUrl = process.env.BTCBOX_TEST_SUPPORT_STORAGE_URL;
test('local Supabase stores support images privately and never blocks text chat', { skip: !localStorageUrl }, async t => {
  const local = new URL(localStorageUrl);
  assert.equal(local.protocol, 'http:');
  assert.equal(local.hostname, '127.0.0.1', 'only a disposable loopback stack is allowed');
  assert.equal(local.href, local.origin + '/');
  const serviceKey = process.env.BTCBOX_TEST_SUPPORT_SERVICE_KEY;
  const anonKey = process.env.BTCBOX_TEST_SUPPORT_ANON_KEY;
  const userJwt = process.env.BTCBOX_TEST_SUPPORT_AUTHENTICATED_JWT;
  assert.ok(serviceKey && anonKey && userJwt, 'local test credentials are required');
  assert.notEqual(serviceKey, anonKey);
  assert.notEqual(serviceKey, userJwt);
  const storage = { origin: local.origin, serviceKey };
  const fx = setup({ storage });
  assert.equal((await fx.run('support/messages', { session: 'owner' })).body.attachment_upload_enabled, true);
  const firstText = await fx.run('support/chat', { session: 'owner', body: { request_id: 'fixture-text-before', content: 'Local test message' } });
  assert.equal(firstText.status, 200);

  const uploaded = await fx.run('support/chat', { session: 'owner', body: { request_id, attachment } });
  assert.equal(uploaded.status, 200);
  const query = { message_id: uploaded.body.message_id };
  const key = fx.state.users[ownerUid].support_messages.find(row => row.id === query.message_id).attachment.object_key;
  const base = local.origin + '/storage/v1';
  const objectUrl = base + '/object/authenticated/support-attachments/' + key;
  const request = (url, credentials, init = {}) => fetch(url, {
    ...init, headers: { apikey: credentials.key, Authorization: 'Bearer ' + credentials.jwt, ...init.headers },
    redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  t.after(async () => {
    const removed = await request(base + '/object/support-attachments', { key: serviceKey, jwt: serviceKey }, {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [key] }),
    });
    assert.ok(removed.ok, 'the synthetic object is removed after testing');
  });
  const owner = await fx.run('support/attachment', { session: 'owner', query });
  const staff = await fx.run('admin/support/attachment', { staff: 'staff', query: { ...query, uid: ownerUid } });
  for (const result of [owner, staff]) {
    assert.equal(result.status, 200);
    assert.equal(result.body.attachment.data_base64, png);
    assert.equal(result.headers['Cache-Control'], 'private, no-store');
  }
  const unauthenticated = await fx.run('support/attachment', { query });
  const otherCustomer = await fx.run('support/attachment', { session: 'other', query: { ...query, uid: ownerUid } });
  const restrictedStaff = await fx.run('admin/support/attachment', { staff: 'users-only', query: { ...query, uid: ownerUid } });
  assert.deepEqual([unauthenticated.status, otherCustomer.status, restrictedStaff.status], [401, 404, 403]);

  const publicRead = await fetch(base + '/object/public/support-attachments/' + key, {
    redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  assert.ok([400, 401, 403, 404].includes(publicRead.status), 'no public URL can serve the synthetic object');
  for (const jwt of [anonKey, userJwt]) {
    const credentials = { key: anonKey, jwt };
    const denied = await request(objectUrl, credentials);
    assert.ok([400, 403, 404].includes(denied.status), 'direct Storage reads are denied to regular roles');
    assert.match(await denied.text(), /not found|permission denied|access denied|forbidden/i);
    const blockedUpload = await request(base + '/object/support-attachments/' + key, credentials, {
      method: 'POST', headers: { 'Content-Type': 'image/png', 'x-upsert': 'true' }, body: Buffer.from(png, 'base64'),
    });
    assert.ok([400, 403, 404].includes(blockedUpload.status), 'direct Storage writes are denied to regular roles');
    assert.match(await blockedUpload.text(), /row-level security|permission denied|access denied|forbidden/i);
  }
  fx.env.BTCBOX_SUPPORT_ATTACHMENTS_ENABLED = '0';
  assert.equal((await fx.run('support/messages', { session: 'owner' })).body.attachment_upload_enabled, false);
  assert.equal((await fx.run('support/chat', { session: 'owner', body: { request_id: 'fixture-text-after', content: 'Text still works' } })).status, 200);
  assert.equal((await fx.run('support/attachment', { session: 'owner', query })).status, 200);
});
