import { expect, test, type Page } from "@playwright/test";

async function mockAdmin(page: Page, origin: string, permissions?: string[]) {
  await page.addInitScript(() => {
    localStorage.setItem("sb-btcbox-layout-auth-token", JSON.stringify({
      access_token: "layout-mock-token-not-valid-for-production",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: "layout-mock-refresh",
      user: {
        id: "mock-administrator",
        aud: "authenticated",
        role: "authenticated",
        email: "staff@example.invalid",
        app_metadata: { provider: "google", providers: ["google"] },
        user_metadata: {},
      },
    }));
  });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const account = { ok: true, uid: "mock-administrator", email: "staff@example.invalid", has_login_password: true, balances: {}, unpriced_assets: [] };
    const response: Record<string, object> = {
      "/api/auth-client-config": { ok: true, supabase_url: "https://btcbox-layout.invalid", publishable_key: "mock-publishable-key", google_enabled: true },
      "/api/account": account,
      "/api/supabase-login": { ok: true },
      "/api/admin/session": { ok: true, user_id: account.uid, status: "active", is_super_admin: !permissions, permissions: permissions || [] },
      "/api/admin/stats": { ok: true, total_users: 72, pending_withdrawals: 1, pending_admin_review_withdrawals: 1, pending_kyc: 3 },
      "/api/admin/kyc": { ok: true, kycs: [] },
      "/api/admin/withdrawals": {
        ok: true,
        withdrawals: [{
          id: "sample-withdrawal-queue-record", uid: "mock-customer-137", coin: "USDT", network: "TRC20",
          address: "MOCK_EXAMPLE_ONLY_NOT_A_REAL_ADDRESS",
          amount: "102.50", fee: "2.50", status: "pending_admin_review", time: "2026-10-25T11:30:00Z",
        }],
      },
      "/api/admin/orders": {
        ok: true, source: "postgres_financial_matching",
        orders: [{ id: "sample-matching-order-097", uid: "mock-customer-137", symbol: "BTC/USDT", side: "buy", status: "open", created_at: "2026-10-25T11:30:00Z" }],
      },
    };
    if (!url.pathname.startsWith("/api/")) return route.continue();
    if (response[url.pathname] && (route.request().method() === "GET" || url.pathname === "/api/supabase-login")) return route.fulfill({ json: response[url.pathname] });
    return route.fulfill({ status: 404, json: { ok: false } });
  });
}

test("admin can add both payout destinations to an empty selected customer book @routing", async ({ page, baseURL }, info) => {
  await mockAdmin(page, new URL(baseURL!).origin);
  const phone=info.project.name==="mobile-chromium";
  if(phone) await page.setViewportSize({width:320,height:720});
  const users=["mock-payout-a","mock-payout-b"].map(uid=>({uid,email:uid+"@example.invalid",frozen:false,balances:{}}));
  const writes: Record<string,string>[]=[];
  const saved: Record<string,string>[]=[];
  await page.route("**/api/admin/users*", route => route.fulfill({json:{ok:true,users}}));
  await page.route("**/api/admin/user?*", route => route.fulfill({json:{ok:true,user:users.find(user=>user.uid===new URL(route.request().url()).searchParams.get("uid"))}}));
  await page.route("**/api/admin/addresses", route => route.fulfill({json:{ok:true,addresses:saved}}));
  await page.route("**/api/admin/support/messages*", route => route.fulfill({json:{ok:true,messages:[]}}));
  await page.route("**/api/admin/address/create", async route => {
    if(route.request().method()==="GET")return route.fulfill({json:{ok:true,allowed_networks:{USDT:["TRC20"],BTC:["BTC"]}}});
    const request=route.request().postDataJSON();
    writes.push(request);
    const address={...request,id:"new-"+request.type,created_at:"2026-11-01"};
    saved.push(address);
    return route.fulfill({json:{ok:true,address,duplicate:false}});
  });
  await page.goto("/admin");
  const nav=page.getByRole("navigation",{name:"管理功能"});
  if(phone)await page.getByRole("button",{name:"管理功能",exact:true}).click();
  await nav.getByRole("button",{name:"用戶管理中心",exact:true}).click();
  const row=(uid:string)=>page.getByRole("row").filter({has:page.getByText(uid,{exact:true})});
  await row(users[0].uid).getByRole("button",{name:"查看"}).click();
  await page.getByRole("button",{name:"新增银行卡"}).click();
  const form=()=>page.locator("form").filter({has:page.getByRole("button",{name:"保存收款资料"})});
  await expect(form().getByText("UID "+users[0].uid)).toBeVisible();
  const bank=form().getByRole("textbox");
  await bank.nth(0).fill("Fake Holder");
  await bank.nth(1).fill("Mock Bank");
  await bank.nth(2).fill("12345678");
  await bank.last().fill("Requested help");
  await form().getByRole("button",{name:"保存收款资料"}).click();
  await expect(page.getByText("Mock Bank · Fake Holder")).toBeVisible();
  await page.getByRole("button",{name:"新增链上地址"}).click();
  await form().getByRole("combobox").nth(0).selectOption("USDT");
  await form().getByRole("combobox").nth(1).selectOption("TRC20");
  await form().getByRole("textbox").first().fill("SYNTHETIC-MOCK-ADDRESS");
  await form().getByRole("textbox").last().fill("Requested help");
  await form().getByRole("button",{name:"保存收款资料"}).click();
  await expect(page.getByText("SYNTHETIC-MOCK-ADDRESS",{exact:true})).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[0]).toMatchObject({uid:users[0].uid,type:"bank",account_number:"12345678"});
  expect(writes[1]).toMatchObject({uid:users[0].uid,type:"crypto",network:"TRC20"});
  await row(users[1].uid).getByRole("button",{name:"查看"}).click();
  await expect(page.getByRole("button",{name:"新增银行卡"})).toBeVisible();
  await expect(page.getByText("SYNTHETIC-MOCK-ADDRESS",{exact:true})).toHaveCount(0);
  await expect(page.getByText("Mock Bank · Fake Holder")).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(phone?320:1440);
});

test("payout details saved by staff use the same checkout defaults as existing destinations @routing", async ({page,baseURL}) => {
  await mockAdmin(page,new URL(baseURL!).origin);
  const bank={id:"saved-bank",type:"bank",bank_name:"Synthetic Bank",account_holder:"Test Holder",account_number:"••••5566"};
  const crypto={id:"saved-crypto",type:"crypto",coin:"USDT",network:"TRC20",address:"TEST-WALLET-••••-246810"};
  const existingBank={...bank,id:"older-bank",account_number:"••••7777"};
  const existingCrypto={...crypto,id:"older-crypto",address:"FIRST-WALLET-••••-135791"};
  let records=[bank,crypto];
  const unexpectedWrites: string[]=[];
  page.on("request",request=>{
    const path=new URL(request.url()).pathname;
    if(request.method()!=="GET"&&(path.includes("withdraw")||path==="/api/addresses"))unexpectedWrites.push(path);
  });
  await page.route("**/api/addresses",route=>route.fulfill({json:{ok:true,addresses:records}}));
  await page.route("**/api/withdrawal/config",route=>route.fulfill({json:{ok:true,actions_enabled:true,fees:{USDT:"1"},allowed_networks:{USDT:["TRC20"]},usdc_usdt_rate:"1"}}));
  const bankPicker=page.getByRole("combobox",{name:"Bank account",exact:true});
  const cryptoPicker=page.locator('button[aria-controls="withdraw-address-options"]');
  const showBank=async()=>{
    const bankLink=page.getByRole("link",{name:"Bank withdrawal",exact:true});
    if(await bankLink.count())await bankLink.click();
  };
  await page.goto("/withdraw");
  await expect(cryptoPicker).toContainText(crypto.address);
  await showBank();
  await expect(bankPicker).toHaveValue(bank.id);
  records=[existingBank,existingCrypto,bank,crypto];
  await page.goto("/withdraw");
  await expect(cryptoPicker).toContainText(existingCrypto.address);
  await showBank();
  await expect(bankPicker).toHaveValue(existingBank.id);
  expect(unexpectedWrites).toEqual([]);
});
