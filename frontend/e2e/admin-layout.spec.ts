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

test("admin workspace keeps the active queue close and usable @routing", async ({ page, baseURL }, info) => {
  const phone = info.project.name === "mobile-chromium";
  if (phone) await page.setViewportSize({ width: 320, height: 720 });
  const origin = new URL(baseURL!).origin;
  await mockAdmin(page, origin);
  const nav = page.getByRole("navigation", { name: "管理功能" });
  const menu = page.getByRole("button", { name: "管理功能" });

  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "概览", level: 2 })).toBeInViewport();
  await expect(page.getByText("72", { exact: true })).toBeInViewport();
  if (process.env.BTCBOX_ADMIN_LAYOUT_SCREENSHOTS) await page.screenshot({ path: info.outputPath("overview.png"), animations: "disabled", scale: "css" });

  if (phone) {
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(nav).toBeHidden();
    await menu.focus();
    await page.keyboard.press("Enter");
    await expect(menu).toHaveAttribute("aria-expanded", "true");
  } else {
    await expect(menu).toBeHidden();
  }
  await expect(nav.getByRole("button", { name: "概览" })).toHaveAttribute("aria-current", "page");
  // Every existing section is still reachable with a full-permission mock.
  await expect(nav.getByRole("button")).toHaveCount(13);
  const search = nav.getByRole("textbox", { name: "搜索后台功能" });
  await search.fill("does-not-exist");
  await expect(nav.getByRole("status")).toHaveText("没有找到匹配的后台功能");
  const clear = nav.getByRole("button", { name: "清除功能搜索" });
  await clear.press("Enter");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  if (phone) {
    await search.press("Escape");
    await expect(nav).toBeHidden();
    await expect(menu).toBeFocused();
    await menu.press("Enter");
  }
  await search.fill("资金中心");
  await expect(nav.getByRole("group", { name: "资金中心" }).getByRole("button")).toHaveCount(3);
  await nav.getByRole("button", { name: "提现", exact: true }).press("Enter");
  const heading = page.getByRole("heading", { name: "提现", exact: true, level: 2 });
  await expect(heading).toBeFocused();
  await expect(page.getByRole("heading", { name: "提现队列" })).toBeInViewport();
  await expect(page.getByText("sample-withdrawal-queue-record", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "批准" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "拒绝", exact: true })).toBeEnabled();
  await expect(page.getByText("待人工审核", { exact: true }).filter({ visible: true })).toBeVisible();
  if (process.env.BTCBOX_ADMIN_LAYOUT_SCREENSHOTS) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath("withdrawals.png"), animations: "disabled", scale: "css" });
  }
  const refreshed = page.waitForResponse(response => response.url() === origin + "/api/admin/withdrawals" && response.request().method() === "GET");
  await page.getByRole("button", { name: "刷新队列" }).press("Enter");
  expect((await refreshed).ok()).toBe(true);
  await expect(page.getByRole("button", { name: "刷新队列" })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(phone ? 320 : 1440);
  if (phone) {
    await expect(nav).toBeHidden();
    await menu.press("Enter");
  }
  await expect(nav.getByRole("button", { name: "提现", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(search).toHaveValue("");
  await nav.getByRole("button", { name: "订单", exact: true }).press("Enter");
  const table = page.getByRole("region", { name: "订单" });
  await expect(table.getByText("sample-matching-order-097")).toBeVisible();
  if (phone) {
    await table.focus();
    await expect(table).toBeFocused();
    await table.press("ArrowRight");
    await expect.poll(() => table.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(phone ? 320 : 1440);
});

test("limited administrators see only assigned sections and can disclose roles @routing", async ({ page, baseURL }, info) => {
  const phone = info.project.name === "mobile-chromium";
  if (phone) await page.setViewportSize({ width: 320, height: 720 });
  await mockAdmin(page, new URL(baseURL!).origin, ["dashboard.read", "withdrawals.read"]);
  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "概览", level: 2 })).toBeVisible();
  await expect(page.getByText("mock-administrator", { exact: true })).toBeHidden();
  await page.getByText("授权管理员", { exact: true }).click();
  await expect(page.getByText("mock-administrator", { exact: true })).toBeVisible();
  await expect(page.getByText("当前权限", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(phone ? 320 : 1440);
  await page.getByText("授权管理员", { exact: true }).click();

  const nav = page.getByRole("navigation", { name: "管理功能" });
  if (phone) await page.getByRole("button", { name: "管理功能" }).click();
  await expect(nav.getByRole("button")).toHaveCount(2);
  await expect(nav.getByRole("button", { name: "管理员", exact: true })).toHaveCount(0);
  await nav.getByRole("button", { name: "提现", exact: true }).click();
  await expect(page.getByRole("button", { name: "批准" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "拒绝", exact: true })).toBeDisabled();
});

test("admin pending KYC overview shortcut opens and focuses the same read-only queue @routing", async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await mockAdmin(page, origin, ["dashboard.read", "kyc.read"]);
  await page.goto("/admin");
  const card = page.getByText("待审核身份认证", { exact: true }).locator("..");
  const fetched = page.waitForResponse(r => r.url() === origin + "/api/admin/kyc" && r.request().method() === "GET");
  await card.getByRole("button").press("Enter");
  expect((await fetched).ok()).toBe(true);
  await expect(page.locator("#admin-section-heading")).toBeFocused();
  await expect(page.getByText("暂无待审核 KYC 申请。")).toBeVisible();
});
