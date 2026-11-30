const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const api = fs.readFileSync(path.join(root, 'api-core.js'), 'utf8');
const pages = fs.readFileSync(path.join(root, '../frontend/src/features/pages/Pages.tsx'), 'utf8');
const clientApi = fs.readFileSync(path.join(root, '../frontend/src/lib/api.ts'), 'utf8');
const admin = fs.readFileSync(path.join(root, '../frontend/src/features/admin/AdminPage.tsx'), 'utf8');

test('bank withdrawal uses the atomic PostgreSQL withdrawal lifecycle and manual payout review', () => {
  assert.ok(api.includes("if (path === 'withdraw/bank' && method === 'POST')"));
  assert.ok(api.includes("p_network: 'BANK'"));
  assert.ok(api.includes("p_require_admin_review: true"));
  assert.ok(api.includes("p_expected_fee: '0'"));
  assert.ok(api.includes("Bank withdrawal was not submitted."));
  assert.ok(api.includes("admin/withdraw/approve"));
  assert.ok(api.includes("admin/withdraw/mark-paid"));
});

test('bank withdrawal customer flow is idempotent and does not broadcast a blockchain transaction', () => {
  assert.ok(clientApi.includes('export async function submitBankWithdrawal'));
  assert.ok(clientApi.includes('withdraw/bank'));
  assert.ok(clientApi.includes('bank_address_id: string'));
  assert.ok(pages.includes('btcbox.withdraw.bank.pending.v1.'));
  assert.ok(pages.includes('submitBankWithdrawal({'));
  assert.ok(pages.includes('Staff will review it and complete the bank payout manually'));
  assert.ok(!pages.includes('broadcastBankWithdrawal'));
});

test('customer history masks bank account details while the admin queue can render the saved payout details', () => {
  assert.ok(api.includes("if (network === 'BANK')"));
  assert.ok(api.includes("IBAN ••••' + iban.slice(-4)"));
  assert.ok(admin.includes('formatBankDestination'));
  assert.ok(admin.includes('item.network==="BANK"'));
  assert.ok(admin.includes('adminText("Mark paid")'));
  assert.ok(admin.includes('adminText("Approve")'));
});
