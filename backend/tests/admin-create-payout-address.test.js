'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { handler } = require('../api-core');

test('authorized admin adds to the exact customer address book, without moving funds or duplicating retries', async (t) => {
  const admin = '81887572-d0c2-4b19-a52f-0b7f9bcd147a';
  const a = 'test-customer-a';
  const b = 'test-customer-b';
  const vault = { id: 'existing-b', type: 'bank', account_number: '98765123' };
  let revision = 1;
  let writes = 0;
  const events = [];
  const unexpected = [];
  let permissions = ['users.read','payout_addresses.read_sensitive'];
  let state = {
    users: { [a]: {uid:a, addresses:[]}, [b]: {uid:b, addresses:[vault]} },
    sessions: { 'session-test-a':{uid:a,created_at:Date.now()}, 'session-test-b':{uid:b,created_at:Date.now()} },
    withdrawal_networks: { USDT:['TRC20'] },
  };
  const env = { SUPABASE_URL:'https://payout-test.invalid', SUPABASE_AUTH_URL:'https://payout-test.invalid',
    SUPABASE_SERVICE_ROLE_KEY:'mock-service-key', SUPABASE_AUTH_PUBLISHABLE_KEY:'sb_publishable_mock-key', CONTEXT:'dev' };
  for (const [k,v] of Object.entries(env)) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => { if(old === undefined) delete process.env[k]; else process.env[k] = old; });
  }
  t.mock.method(globalThis,'fetch', async (input, options={}) => {
    const url = new URL(input);
    assert.equal(url.origin, env.SUPABASE_URL);
    const body = JSON.parse(options.body || '{}');
    switch (url.pathname) {
      case '/auth/v1/user': return Response.json({id:admin});
      case '/rest/v1/rpc/admin_get_membership_v1': return Response.json({found:true,active:true,user_id:admin,permissions});
      case '/rest/v1/btcbox_state': return Response.json([{revision,data:state}]);
      case '/rest/v1/rpc/btcbox_save_state':
        assert.equal(body.p_expected_revision,revision);
        state=body.p_data; revision++; writes++;
        return Response.json(true);
      case '/rest/v1/rpc/append_admin_audit_log':
        events.push(body);
        return Response.json(true);
      default: unexpected.push(url.pathname); throw new Error('Unmocked external request');
    }
  });
  const route='/api/admin/address/create';
  const send = async (path, httpMethod, body, headers={authorization:'Bearer synthetic-admin-token-never-valid'}) => {
    const result=await handler({path,httpMethod,headers,body:body && JSON.stringify(body)}, {});
    return [result.statusCode,JSON.parse(result.body)];
  };
  const bank={uid:a,type:'bank',account_holder:'Test Holder',bank_name:'Synthetic Bank',
    account_number:'112233445566',reason:'Customer asked for help with the form'};
  const crypto={uid:a,type:'crypto',coin:'USDT',network:'TRC20',address:'TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE',reason:bank.reason};
  assert.equal((await send(route,'POST',bank,{}))[0],401);
  assert.equal((await send(route,'POST',bank))[0],403);
  permissions=['payout_addresses.manage','users.read'];
  assert.equal((await send(route,'POST',bank))[0],403);
  permissions=['payout_addresses.manage','users.read','payout_addresses.read_sensitive'];
  assert.equal((await send(route,'POST',{...bank,uid:'no-such-customer'}))[0],404);
  assert.equal((await send(route,'POST',{...bank,reason:''}))[0],400);
  assert.equal((await send(route,'POST',{...bank,account_number:''}))[0],400);
  assert.equal((await send(route,'POST',{...crypto,network:'NOT-ENABLED'}))[0],400);
  assert.equal(writes,0);
  assert.deepEqual((await send(route,'GET'))[1].allowed_networks.USDT,['TRC20']);
  const [bankStatus, bankResult]=await send(route,'POST',bank);
  assert.equal(bankStatus,200,JSON.stringify(bankResult));
  assert.equal(bankResult.address.uid,a);
  const [cryptoStatus, cryptoResult]=await send(route,'POST',crypto);
  assert.equal(cryptoStatus,200,JSON.stringify(cryptoResult));
  assert.equal(cryptoResult.address.uid,a);
  const beforeRetry=writes;
  const [, retry]=await send(route,'POST',bank);
  assert.equal(retry.duplicate,true);
  assert.equal(retry.address.id,bankResult.address.id);
  assert.equal(writes,beforeRetry);
  assert.deepEqual(state.users[b].addresses,[vault]);
  assert.equal(events.length,2);
  for(const event of events){
    assert.equal(event.p_uid,a);
    assert.equal(event.p_by,admin);
    assert.equal(event.p_action,'address_create');
    assert.ok(event.p_detail.includes(bank.reason));
    assert.ok(!event.p_detail.includes(bank.account_number));
    assert.ok(!event.p_detail.includes(crypto.address));
  }
  const [ownerStatus, ownerBook]=await send('/api/addresses','GET',undefined,{cookie:'session_token=session-test-a'});
  assert.equal(ownerStatus,200);
  assert.deepEqual(ownerBook.addresses.map(({id})=>id),[bankResult.address.id,cryptoResult.address.id]);
  assert.equal(ownerBook.addresses[0].account_number,'••••5566');
  const [, otherBook]=await send('/api/addresses','GET',undefined,{cookie:'session_token=session-test-b'});
  assert.deepEqual(otherBook.addresses.map(({id})=>id),[vault.id]);
  assert.deepEqual(unexpected,[]);
});
