'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const api = fs.readFileSync(path.join(root, 'api-core.js'), 'utf8');
const sql = fs.readFileSync(path.join(root, 'supabase', 'sql', '0055_withdrawal_approval_debit_at_review_v1.sql'), 'utf8');

test('manual payout API requires an internal payout reference and enforces bounded input', () => {
  assert.ok(api.includes("if (!reference) return json({ ok: false, code: 'PAYOUT_REFERENCE_REQUIRED', msg: 'Internal payout reference is required.'"));
  assert.ok(api.includes('reference.length > 160 || note.length > 300'));
  assert.ok(api.includes("PAYOUT_REFERENCE_INVALID"));
  assert.ok(api.includes("/[\\u0000-\\u001f\\u007f]/.test(reference)"));
  assert.ok(api.includes("sub === 'withdraw/mark-paid'"));
});

test('manual payout completion requires the financial cutover and configured service RPC', () => {
  assert.ok(api.includes("if (!financialWritesEnabled()) return json({ ok: false, code: 'FINANCIAL_CUTOVER_INCOMPLETE'"));
  assert.ok(api.includes("mark_withdrawal_paid_atomic"));
  assert.ok(api.includes("p_reference: reference"));
});

test('database RPC independently rejects blank references and permits only approved withdrawals', () => {
  assert.ok(sql.includes("v_ref = '' OR length(coalesce(p_reference, '')) > 160"));
  assert.ok(sql.includes("coalesce(p_reference, '') ~ '[[:cntrl:]]'"));
  assert.ok(sql.includes("IF v_w.status <> 'approved' THEN"));
  assert.ok(sql.includes("withdrawal must be approved before manual payout completion"));
});

test('manual payout exact retries are idempotent and conflicting references fail', () => {
  assert.ok(sql.includes("IF v_w.status = 'completed' THEN"));
  assert.ok(sql.includes("coalesce(v_w.payout_reference, '') <> v_ref"));
  assert.ok(sql.includes("'duplicate', true"));
});

test('manual payout completion is audit/status-only and does not apply another ledger debit', () => {
  assert.ok(sql.includes("'withdrawal_manual_payout_completed'"));
  assert.ok(sql.includes("'internal_payout_reference', v_ref"));
  const paidStart = sql.indexOf('CREATE OR REPLACE FUNCTION public.mark_withdrawal_paid_atomic');
  const paidEnd = sql.indexOf('REVOKE ALL ON FUNCTION public.review_withdrawal_atomic', paidStart);
  assert.ok(paidStart >= 0 && paidEnd > paidStart);
  assert.ok(!sql.slice(paidStart, paidEnd).includes('apply_financial_operation'));
  assert.ok(sql.includes('REVOKE ALL ON FUNCTION public.mark_withdrawal_paid_atomic'));
  assert.ok(sql.includes('TO service_role'));
});


test('React withdrawal intent persists only non-secret request fields and retries with the same ID', () => {
  const pages = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/pages/Pages.tsx'), 'utf8');
  assert.ok(pages.includes('btcbox.withdraw.pending.v1.'));
  const requestIdStart = pages.indexOf('requestId=window.crypto.randomUUID()');
  const intentStart = pages.indexOf('intent={version:1,request_id:requestId', requestIdStart);
  const intentEnd = pages.indexOf('};', intentStart);
  assert.ok(intentStart >= 0 && intentEnd > intentStart);
  const intent = pages.slice(intentStart, intentEnd);
  for (const field of ['request_id','address_id','coin','network','amount','address','created_at']) assert.ok(intent.includes(field));
  assert.ok(!intent.includes('fund_password') && !intent.includes('twofa_code'));
  assert.ok(pages.includes('window.localStorage.setItem(pendingStorageKey,JSON.stringify(intent))'));
  assert.ok(pages.includes('request_id:intent.request_id'));
  assert.ok(pages.indexOf('window.localStorage.setItem(pendingStorageKey,JSON.stringify(intent))') < pages.indexOf('await submitWithdrawal({'));
  assert.ok(pages.includes('A successful POST response already confirms that the server accepted this exact request ID.'));
  assert.ok(pages.includes('try{\n    const latest=await getAccount();\n    setAccount(latest);'));
  assert.ok(!pages.includes('const confirmed=(latest.withdrawals||[]).some(item=>item.id===result.withdrawal_id)'));
  assert.ok(!pages.includes('Your withdrawal status is not yet confirmed. Check withdrawal history before trying again.'));
  assert.ok(pages.includes('fund_password:fundPassword'));
  assert.ok(pages.includes('...(account?.twofa_enabled?{twofa_code:twofaCode}:{})'));
  assert.ok(pages.includes('account?.twofa_enabled'));
  assert.ok(pages.includes('reason.status!==409'));
});


test('admin withdrawal mutations preserve confirmed UI state when queue refresh fails', () => {
  const pages = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/admin/AdminPage.tsx'), 'utf8');
  const start = pages.indexOf('const refreshWithdrawalQueue = async (confirmedAction: string)');
  const end = pages.indexOf('const replySupport = async', start);
  assert.ok(start >= 0 && end > start);
  const handlers = pages.slice(start, end);
  assert.match(handlers, /setWithdrawals\(current => current\.map\(item => item\.id === id \? \{ \.\.\.item, status: "approved" \} : item\)\);[\s\S]*?await refreshWithdrawalQueue\("Withdrawal approval confirmed\."\)/);
  assert.match(handlers, /setWithdrawals\(current => current\.filter\(item => item\.id !== target\.id\)\);[\s\S]*?await refreshWithdrawalQueue\("Withdrawal rejection and refund confirmed\."\)/);
  assert.match(handlers, /setNotice\(result\.duplicate[\s\S]*?await refreshWithdrawalQueue\("Manual payout completion confirmed\."\)/);
  assert.match(handlers, /const refreshWithdrawalQueue = async \(confirmedAction: string\)[\s\S]*?setError\(confirmedAction \+ " The queue could not refresh/);
});

test('manual payout audit binds the verified actor, withdrawal subject and payout reference exactly once', () => {
  const completedBranchStart = sql.indexOf("IF v_w.status = 'completed' THEN");
  const approvedGuard = sql.indexOf("IF v_w.status <> 'approved' THEN", completedBranchStart);
  assert.ok(completedBranchStart >= 0 && approvedGuard > completedBranchStart);
  const retryBranch = sql.slice(completedBranchStart, approvedGuard);
  assert.ok(retryBranch.includes("'duplicate', true"));
  assert.ok(!retryBranch.includes('financial_audit_log'), 'an exact retry must not append a second audit event');

  const paidFunctionStart = sql.indexOf('CREATE OR REPLACE FUNCTION public.mark_withdrawal_paid_atomic');
  const updateAt = sql.indexOf("UPDATE public.withdrawal_requests", paidFunctionStart);
  const auditAt = sql.indexOf("INSERT INTO public.financial_audit_log(", updateAt);
  const auditEnd = sql.indexOf("RETURN jsonb_build_object(", auditAt);
  assert.ok(updateAt >= 0 && auditAt > updateAt && auditEnd > auditAt);
  const auditInsert = sql.slice(auditAt, auditEnd);
  for (const fragment of [
    'actor_id, subject_user_id, action, object_type, object_id, reason, metadata',
    'p_admin_id, v_w.user_id',
    "'withdrawal_manual_payout_completed'",
    "'withdrawal', v_w.id, v_note",
    "'asset', v_w.asset",
    "'amount', v_w.amount",
    "'internal_payout_reference', v_ref",
  ]) assert.ok(auditInsert.includes(fragment), 'audit insert must include ' + fragment);
  assert.ok(sql.includes('paid_by = p_admin_id'));
  assert.ok(sql.includes('paid_at = v_paid_at'));
});

test('admin manual payout handler blocks concurrent duplicate submissions synchronously', () => {
  const admin = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/admin/AdminPage.tsx'), 'utf8');
  assert.ok(admin.includes('const payoutSubmitLockRef = useRef(false)'));
  assert.ok(admin.includes('if (!token || payoutSubmitLockRef.current) return;'));
  assert.ok(admin.includes('payoutSubmitLockRef.current = true;'));
  assert.ok(admin.includes('finally { payoutSubmitLockRef.current = false; setBusy(false); }'));
});

test('admin manual credit uses a per-asset synchronous lock and fails closed without secure request IDs', () => {
  const admin = fs.readFileSync(path.resolve(__dirname, '../../frontend/src/features/admin/AdminPage.tsx'), 'utf8');
  const start = admin.indexOf('const manualCredit = async');
  const end = admin.indexOf('const refreshWithdrawalQueue', start);
  const handler = admin.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes('manualCreditLocksRef.current[coin]'));
  assert.ok(handler.includes('manualCreditLocksRef.current[coin] = true'));
  assert.ok(handler.includes('window.crypto.randomUUID()'));
  assert.ok(handler.includes('Secure manual-credit request IDs are unavailable in this browser.'));
  assert.ok(handler.includes('finally { manualCreditLocksRef.current[coin] = false; setBusy(false); }'));
});


test('customer account API exposes only public withdrawal fields and never manual payout metadata', () => {
  const start = api.indexOf("if (path === 'account' && method === 'GET')");
  const end = api.indexOf("// ---------- GET /api/addresses", start);
  assert.ok(start >= 0 && end > start);
  const route = api.slice(start, end);
  assert.ok(route.includes("withdrawals: (financialSnapshot ? financialSnapshot.withdrawals : user.withdrawals.slice(-20)).map"));
  for (const field of ['payout_reference', 'payout_note', 'paid_by', 'paid_at', 'txid', 'payout_operation_id']) {
    assert.doesNotMatch(route, new RegExp(field));
  }
  for (const field of ['id:', 'coin:', 'amount:', 'fee:', 'network:', 'address:', 'status:', 'time:']) {
    assert.ok(route.includes(field), 'public withdrawal field missing: ' + field);
  }
});

test('withdrawal application number is generated server-side and displayed as a copyable application ID', () => {
  const pages = fs.readFileSync(path.resolve(root, '../frontend/src/features/pages/Pages.tsx'), 'utf8');
  assert.ok(api.includes("const withdrawalId = 'W' + Date.now() + crypto.randomBytes(8).toString('hex');"));
  assert.ok(pages.includes('t("Application ID")'));
  assert.ok(pages.includes('getWithdrawalHistoryPage'), 'customer history must use the cursor-paginated endpoint');
  assert.ok(pages.includes('t("Load more")'), 'customer history must allow loading the next page');
  assert.ok(pages.includes('navigator.clipboard?.writeText(item.id)'));
  const historyStart = pages.indexOf('const [historyFilter', pages.indexOf('export function WithdrawPage'));
  const historyEnd = pages.indexOf('</PageFrame>;', historyStart);
  assert.ok(historyStart >= 0 && historyEnd > historyStart);
  const history = pages.slice(historyStart, historyEnd);
  for (const field of ['item.txid', 'item.payout_reference', 'item.paid_at']) {
    assert.ok(!history.includes(field), 'customer history must not display ' + field);
  }
});


test('manual payout references remain admin-internal and are never described as blockchain TXIDs', () => {
  const admin = fs.readFileSync(path.resolve(root, '../frontend/src/features/admin/AdminPage.tsx'), 'utf8');
  const queueStart = admin.indexOf('!loading && tab === "withdrawals"');
  const queueEnd = admin.indexOf('!loading && tab === "kyc"', queueStart);
  assert.ok(queueStart >= 0 && queueEnd > queueStart);
  const queue = admin.slice(queueStart, queueEnd);
  assert.ok(queue.includes('adminText("Manual payout reference (internal)")'));
  assert.doesNotMatch(queue, /TxID|transaction hash/i);
  assert.ok(admin.includes('adminText("Internal payout reference")'));
  assert.ok(!admin.includes('adminText("TxID / reference")'), 'admin withdrawal history must not label manual references as chain TXIDs');
  assert.ok(admin.includes('Enter a valid internal payout reference (1–160 characters).'));
  const customerHistoryStart = fs.readFileSync(path.resolve(root, '../frontend/src/features/pages/Pages.tsx'), 'utf8');
  const withdrawStart = customerHistoryStart.indexOf('export function WithdrawPage');
  const withdrawEnd = customerHistoryStart.indexOf('</PageFrame>;', withdrawStart);
  const customer = customerHistoryStart.slice(withdrawStart, withdrawEnd);
  assert.doesNotMatch(customer, /txid|payout_reference|payout_note|paid_by|paid_at/i);
});

test('an unconfirmed idempotent retry is not blocked by a refreshed USDC quote', () => {
  const pages = fs.readFileSync(path.resolve(root, '../frontend/src/features/pages/Pages.tsx'), 'utf8');
  assert.ok(pages.includes('(!!pendingIntent||(estimatedSettlement!==null&&settlementWithinBalance))'));
  assert.ok(pages.includes('conversionVerified||!!pendingIntent'));
  assert.ok(pages.includes('expected_fee:String(config?.fees[selectedAddress.coin]??"")'), 'new request intent must persist its original fee quote');
  assert.ok(pages.includes('expected_fee:intent.expected_fee'), 'retry must reuse the original fee quote');
  assert.ok(pages.includes('(!!pendingIntent||(available!==null&&Number.isFinite(available)&&available>=0&&feeVerified))'), 'retry must not depend on a refreshed balance or fee snapshot');
  const settlementPanel = '{item.settlement_asset&&item.settlement_asset!==item.coin?<div className="min-w-0 rounded-md bg-brand-surface-2 p-2">';
  assert.equal(pages.split(settlementPanel).length - 1, 1, 'customer history should render one settlement debit panel');
});
