'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..', 'frontend', 'src');
const auth = fs.readFileSync(path.join(root, 'lib', 'auth.tsx'), 'utf8');
const api = fs.readFileSync(path.join(root, 'lib', 'api.ts'), 'utf8');
const page = fs.readFileSync(path.join(root, 'features', 'account', 'AccountSecurityPage.tsx'), 'utf8');

test('identity linking requires source reauthentication before target proof', () => {
  assert.ok(auth.includes('flow=link-reauth'));
  assert.ok(auth.includes('flow=link-target'));
  assert.ok(auth.includes('reauthenticateIdentityForLinkRequest(data.session.access_token)'));
  assert.ok(auth.includes('await linkIdentityRequest(data.session.access_token)'));
  assert.ok(auth.includes('First verify a sign-in method already connected to this BTCBOX account.'));
  assert.ok(page.includes('Step 1 · Verify an existing method'));
  assert.ok(page.includes('Step 2 · Verify the new method'));
  assert.ok(page.includes('!identityLinkSourceVerified'));
});

test('source identity proof supports verified Email/Google and Web3 wallet methods with account TOTP', () => {
  assert.ok(auth.includes('identityLinkNeedsTwoFactor'));
  assert.ok(auth.includes('pendingIdentityLinkToken'));
  assert.ok(auth.includes('completeIdentityLinkReauthTwoFactor'));
  assert.ok(auth.includes('reauthenticateIdentityLinkWithWeb3'));
  const backend = fs.readFileSync(path.join(__dirname, '..', 'api-core.js'), 'utf8');
  assert.ok(backend.includes("!['google', 'email', 'web3'].includes(provider)"));
  assert.ok(backend.includes("(provider === 'google' || provider === 'email') && (!confirmed || !isValidAuthEmail(email))"));
  assert.ok(auth.includes('Reverify my existing BTCBOX sign-in identity'));
  assert.ok(page.includes('Confirm existing identity'));
  assert.ok(page.includes('Authenticator code (required when account 2FA is enabled)'));
});

test('identity link API calls are cookie-bound and do not expose reauth marker or tokens in URL', () => {
  assert.ok(api.includes('/auth/link-identity/reauth'));
  assert.ok(api.includes('/auth/link-identity'));
  assert.ok(api.includes('credentials: "include"'));
  assert.equal(auth.includes('localStorage.setItem("identity_link'), false);
  assert.equal(auth.includes('sessionStorage.setItem("identity_link'), false);
  assert.equal(auth.includes('flow=link-target&token='), false);
});


test('frontend auth clears expired 2FA challenge state and resets account-scoped transient state on sign out', () => {
  const auth = fs.readFileSync(path.join(__dirname, '../../frontend/src/lib/auth.tsx'), 'utf8');
  assert.match(auth, /\["TWOFA_CHALLENGE_EXPIRED", "TWOFA_NOT_ENABLED", "USER_NOT_FOUND", "ACCOUNT_FROZEN"\]\.includes\(failureCode\)/);
  assert.match(auth, /setTempToken\(""\);\s*setEmail\(""\);\s*setAccountUid\(""\);\s*setNeedsCredentials\(false\);\s*setStatus\("anonymous"\)/);
  assert.match(auth, /setIdentityLinkSourceVerified\(false\);\s*setPendingIdentityLinkToken\(""\);\s*setIdentityLinkNeedsTwoFactor\(false\)/);
  assert.match(auth, /setCredentialRecoveryReady\(false\);\s*setCredentialRecoveryNeedsTwoFactor\(false\);\s*setPendingCredentialRecoveryToken\(""\)/);
});


test('identity-link and credential-recovery 2FA clear terminal reauthentication tokens but retain retryable failures', () => {
  assert.match(auth, /\["RECENT_REAUTH_REQUIRED", "IDENTITY_NOT_LINKED", "INVALID_SUPABASE_IDENTITY", "ACCOUNT_FROZEN"\]\.includes\(failureCode\)[\s\S]{0,220}setPendingIdentityLinkToken\(""\);\s*setIdentityLinkNeedsTwoFactor\(false\)/);
  assert.match(auth, /\["RECENT_REAUTH_REQUIRED", "IDENTITY_NOT_LINKED", "INVALID_SUPABASE_IDENTITY", "ACCOUNT_FROZEN"\]\.includes\(failureCode\)[\s\S]{0,220}setPendingCredentialRecoveryToken\(""\);\s*setCredentialRecoveryNeedsTwoFactor\(false\)/);
});


test('OAuth reauthentication callbacks replace stale challenges and clear failed account recovery state', () => {
  assert.match(auth, /setPendingCredentialRecoveryToken\(""\);\s*setCredentialRecoveryNeedsTwoFactor\(false\);\s*setCredentialRecoveryReady\(true\)/);
  assert.match(auth, /setPendingCredentialRecoveryToken\(data\.session\.access_token\);\s*setCredentialRecoveryReady\(false\);\s*setCredentialRecoveryNeedsTwoFactor\(true\)/);
  assert.match(auth, /setPendingIdentityLinkToken\(""\);\s*setIdentityLinkNeedsTwoFactor\(false\);\s*setIdentityLinkSourceVerified\(true\)/);
  assert.match(auth, /setPendingIdentityLinkToken\(data\.session\.access_token\);\s*setIdentityLinkSourceVerified\(false\);\s*setIdentityLinkNeedsTwoFactor\(true\)/);
  assert.match(auth, /if \(failedFlow === "link-reauth"\) \{\s*setPendingIdentityLinkToken\(""\);\s*setIdentityLinkNeedsTwoFactor\(false\);\s*setIdentityLinkSourceVerified\(false\);/);
  assert.match(auth, /if \(failedFlow === "credential-recovery"\) \{\s*setPendingCredentialRecoveryToken\(""\);\s*setCredentialRecoveryNeedsTwoFactor\(false\);\s*setCredentialRecoveryReady\(false\);/);
});


test('successful Google and Web3 identity linking clear the consumed source proof before Supabase cleanup', () => {
  const oauthStart = auth.indexOf('if (url.searchParams.get("flow") === "link-target")');
  const oauthEnd = auth.indexOf('await acceptSupabaseSession(data.session.access_token)', oauthStart);
  const oauth = auth.slice(oauthStart, oauthEnd);
  assert.ok(oauth.indexOf('await linkIdentityRequest(data.session.access_token)') < oauth.indexOf('setIdentityLinkSourceVerified(false)'));
  assert.ok(oauth.indexOf('setIdentityLinkSourceVerified(false)') < oauth.indexOf('await client.auth.signOut()'));
  assert.ok(oauth.includes('setPendingIdentityLinkToken("")'));
  assert.ok(oauth.includes('setIdentityLinkNeedsTwoFactor(false)'));

  const web3Start = auth.indexOf('const linkWeb3Identity = useCallback');
  const web3End = auth.indexOf('const signInWithGoogle = useCallback', web3Start);
  const web3 = auth.slice(web3Start, web3End);
  assert.ok(web3.indexOf('await linkIdentityRequest(data.session.access_token)') < web3.indexOf('setIdentityLinkSourceVerified(false)'));
  assert.ok(web3.indexOf('setIdentityLinkSourceVerified(false)') < web3.indexOf('await clientRef.current.auth.signOut()'));
  assert.ok(web3.includes('setPendingIdentityLinkToken("")'));
  assert.ok(web3.includes('setIdentityLinkNeedsTwoFactor(false)'));
});
