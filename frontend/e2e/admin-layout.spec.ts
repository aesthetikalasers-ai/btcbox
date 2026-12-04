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

test("admin support inbox keeps customers, conversation, and details separate @routing", async ({ page, baseURL }, info) => {
  const phone = info.project.name === "mobile-chromium";
  if (phone) await page.setViewportSize({ width: 320, height: 760 });
  const origin = new URL(baseURL!).origin;
  await mockAdmin(page, origin);
  const replies: Array<Record<string, unknown>> = [];
  const reads: string[] = [];
  const alpha = "customer-alpha-extra-long-address@example.invalid";
  const beta = "customer-beta@example.invalid";
  const longMessage = "mock-segment".repeat(40);
  const messages = [
    { uid: "uid-beta", email: beta, id: "m1", from: "user", content: "Beta asks about verification", time: "2026-11-04T10:01:00Z", admin_unread_count: 0, unanswered_count: 0 },
    { uid: "uid-beta", email: beta, id: "m2", from: "admin", content: "Beta receives private reply", time: "2026-11-04T10:02:00Z", admin_unread_count: 0, unanswered_count: 0 },
    ...Array.from({ length: 18 }, (_, i) => ({
      uid: "uid-alpha", email: alpha, id: `a${i}`, from: "user",
      content: i === 17 ? longMessage : `Alpha message ${i}`,
      time: `2026-11-04T11:${String(i).padStart(2, "0")}:00Z`, admin_unread_count: 18, unanswered_count: 18,
    })),
  ];
  await page.route("**/api/admin/support/messages", route => route.fulfill({ json: { ok: true, messages } }));
  await page.route("**/api/admin/support/read", route => {
    const body = route.request().postDataJSON();
    reads.push(body.uid);
    messages.forEach(row => { if (row.uid === body.uid) row.admin_unread_count = 0; });
    return route.fulfill({ json: { ok: true } });
  });
  await page.route("**/api/admin/support/reply", route => {
    const body = route.request().postDataJSON();
    replies.push(body);
    messages.push({ uid: body.uid, email: alpha, id: "reply-1", from: "admin", content: body.content, time: "2026-11-04T12:00:00Z", admin_unread_count: 0, unanswered_count: 0 });
    messages.forEach(row => { if (row.uid === body.uid) row.unanswered_count = 0; });
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/admin");
  const nav = page.getByRole("navigation", { name: "管理功能" });
  if (phone) await page.getByRole("button", { name: "管理功能" }).click();
  await nav.getByRole("button", { name: "客服", exact: true }).click();
  const inbox = page.getByTestId("admin-support-inbox");
  const queue = inbox.getByRole("region", { name: "会话", exact: true });
  const chat = inbox.getByRole("region", { name: "当前会话", exact: true });
  await expect(queue.getByRole("button", { name: alpha, exact: true })).toBeVisible();
  const filter = queue.getByRole("group", { name: "会话筛选" });
  await filter.getByRole("button", { name: "待回复", exact: true }).click();
  await expect(queue.getByRole("button", { name: beta, exact: true })).toHaveCount(0);
  await filter.getByRole("button", { name: "未读", exact: true }).click();
  await expect(queue.getByRole("button", { name: beta, exact: true })).toHaveCount(0);
  await filter.getByRole("button", { name: "全部", exact: true }).click();
  const search = queue.getByRole("textbox");
  await search.fill("uid-beta");
  await expect(queue.getByRole("button", { name: alpha, exact: true })).toHaveCount(0);
  await search.clear();
  await queue.getByRole("button", { name: alpha, exact: true }).click();
  const transcript = chat.getByTestId("admin-support-transcript");
  await expect(chat.getByRole("heading", { name: alpha })).toBeFocused();
  await expect(transcript.getByText(longMessage)).toBeVisible();
  await expect(transcript.getByText("Beta receives private reply")).toHaveCount(0);
  await expect.poll(() => transcript.evaluate(el => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop))).toBeLessThanOrEqual(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(phone ? 320 : 1440);
  expect(reads).toEqual([]); // Opening a conversation is read-only until explicitly marked.
  if (phone) await expect(queue).toBeHidden();
  else await expect(queue).toBeVisible();

  await chat.getByRole("button", { name: "客户资料" }).click();
  const details = page.getByRole("dialog", { name: "客户资料" });
  await expect(details.getByText("uid-alpha", { exact: true })).toBeVisible();
  await expect(details.getByText("uid-beta", { exact: true })).toHaveCount(0);
  await details.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(details).toBeHidden();

  const textbox = chat.getByRole("textbox", { name: "回复客户" });
  await expect(chat.getByRole("button", { name: "发送回复" })).toBeInViewport({ ratio: 1 });
  await textbox.fill("Reply for Alpha only");
  await transcript.evaluate(el => { el.scrollTop = 0; });
  await expect.poll(() => transcript.evaluate(el => el.scrollTop)).toBe(0);
  const refreshed = page.waitForResponse(r => r.url() === origin + "/api/admin/support/messages");
  await (phone ? chat : queue).getByRole("button", { name: "刷新队列" }).click();
  expect((await refreshed).ok()).toBe(true);
  await expect(textbox).toHaveValue("Reply for Alpha only");
  await expect.poll(() => transcript.evaluate(el => el.scrollTop)).toBe(0);
  if (phone) await chat.getByRole("button", { name: "返回会话列表" }).click();
  await queue.getByRole("button", { name: beta, exact: true }).click();
  await expect(textbox).toHaveValue("");
  await expect(transcript.getByText("Beta receives private reply")).toBeVisible();
  await expect(transcript.getByText(longMessage)).toHaveCount(0);
  if (phone) await chat.getByRole("button", { name: "返回会话列表" }).click();
  await queue.getByRole("button", { name: alpha, exact: true }).click();
  await expect(textbox).toHaveValue("Reply for Alpha only");
  if (process.env.BTCBOX_ADMIN_LAYOUT_SCREENSHOTS) await page.screenshot({ path: info.outputPath("support.png"), animations: "disabled", scale: "css" });
  await chat.getByRole("button", { name: "发送回复" }).click();
  await expect(transcript.getByText("Reply for Alpha only")).toBeVisible();
  await expect(textbox).toHaveValue("");
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ uid: "uid-alpha", content: "Reply for Alpha only", request_id: expect.any(String) });
  expect(reads).toEqual(["uid-alpha"]);
});

test("admin support read-only role has no reply or customer profile action @routing", async ({ page, baseURL }, info) => {
  await mockAdmin(page, new URL(baseURL!).origin, ["support.read"]);
  await page.route("**/api/admin/support/messages", route => route.fulfill({ json: { ok: true, messages: [{
    id: "role-mock", uid: "limited-customer", email: "limited@example.invalid", from: "user", content: "Read only fixture", time: "2026-11-24T09:00:00Z",
  }] } }));
  if (info.project.name === "mobile-chromium") await page.setViewportSize({ width: 320, height: 760 });
  await page.goto("/admin");
  const inbox = page.getByTestId("admin-support-inbox");
  await inbox.getByRole("button", { name: "limited@example.invalid", exact: true }).click();
  await expect(inbox.getByRole("textbox", { name: "回复客户" })).toHaveCount(0);
  await inbox.getByRole("button", { name: "客户资料" }).click();
  const details = page.getByRole("dialog", { name: "客户资料" });
  await expect(details.getByText("limited-customer", { exact: true })).toBeVisible();
  await expect(details.getByRole("button", { name: /用[户戶].*[檔档]/ })).toHaveCount(0);
});

for (const receiptOnReload of [false, true]) {
  test(`admin support preserves an uncertain request after reload (receipt visible: ${receiptOnReload}) @routing`, async ({ page, baseURL }, info) => {
    const phone = info.project.name === "mobile-chromium";
    if (phone) await page.setViewportSize({ width: 320, height: 760 });
    await mockAdmin(page, new URL(baseURL!).origin);
    const replies: Array<Record<string, string>> = [];
    const accepted = new Map<string, Record<string, string>>();
    let queueCanSeeReceipt = false;
    const customer = "restored@example.invalid";
    const other = "other@example.invalid";
    await page.route("**/api/admin/support/messages", route => route.fulfill({ json: { ok: true, messages: [
      { id: "fixture-one", uid: "restored-customer", email: customer, from: "user", content: "Synthetic customer question", time: "2026-11-04T12:00:00Z" },
      { id: "fixture-two", uid: "other-customer", email: other, from: "user", content: "Unrelated synthetic conversation", time: "2026-11-04T11:00:00Z" },
      ...(queueCanSeeReceipt ? [...accepted].map(([id, row]) => ({
        id: "sent-" + id, uid: row.uid, email: customer, from: "admin",
        content: row.content, time: "2026-11-04T13:00:00Z", reply_request_id: id,
      })) : []),
    ] } }));
    await page.route("**/api/admin/support/read", route => route.fulfill({ json: { ok: true } }));
    await page.route("**/api/admin/support/reply", route => {
      const body = route.request().postDataJSON() as Record<string, string>;
      replies.push(body);
      if (!accepted.has(body.request_id)) accepted.set(body.request_id, body);
      if (replies.length === 1) return route.abort("timedout");
      queueCanSeeReceipt = true;
      return route.fulfill({ json: { ok: true, duplicate: true } });
    });
    const inbox = page.getByTestId("admin-support-inbox");
    const queue = inbox.getByRole("region", { name: "会话", exact: true });
    const chat = inbox.getByRole("region", { name: "当前会话", exact: true });
    const field = chat.getByRole("textbox", { name: "回复客户" });
    const retry = chat.getByRole("button", { name: "重试原回复", exact: true });
    const openInbox = async () => {
      const nav = page.getByRole("navigation", { name: "管理功能" });
      if (phone) await page.getByRole("button", { name: "管理功能" }).click();
      await nav.getByRole("button", { name: "客服", exact: true }).click();
    };
    const choose = async (email: string) => {
      const back = chat.getByRole("button", { name: "返回会话列表" });
      if (phone && await back.isVisible()) await back.click();
      await queue.getByRole("button", { name: email, exact: true }).click();
    };

    await page.goto("/admin");
    await openInbox();
    await choose(customer);
    await field.fill("Synthetic reply kept across the reload");
    await chat.getByRole("button", { name: "发送回复", exact: true }).click();
    await expect(retry).toBeEnabled();
    await expect(field).toHaveAttribute("readonly", "");
    expect(replies).toHaveLength(1);

    queueCanSeeReceipt = receiptOnReload;
    await page.reload();
    await openInbox();
    await choose(other);
    await expect(field).toHaveValue("");
    await choose(customer);
    expect(replies).toHaveLength(1); // Reload and selecting a customer never send.
    if (receiptOnReload) {
      await expect(field).toHaveValue("");
      await expect(retry).toHaveCount(0);
    } else {
      await expect(field).toHaveValue("Synthetic reply kept across the reload");
      await expect(field).toHaveAttribute("readonly", "");
      await retry.click();
      await expect(field).toHaveValue("");
      expect(replies).toHaveLength(2);
      expect(replies[1]).toEqual(replies[0]);
    }
    await expect(chat.getByTestId("admin-support-transcript").getByText("Synthetic reply kept across the reload", { exact: true })).toHaveCount(1);
    expect(accepted.size).toBe(1);
  });
}

test("admin cannot send support reply if the tab cannot save its pending request @routing", async ({ page, baseURL }, info) => {
  const phone = info.project.name === "mobile-chromium";
  if (phone) await page.setViewportSize({ width: 320, height: 760 });
  await mockAdmin(page, new URL(baseURL!).origin, ["support.read", "support.reply"]);
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("btcbox.admin.support-pending.")) throw new DOMException("Test storage access denied", "SecurityError");
      return write.apply(this, [key, value]);
    };
  });
  await page.route("**/api/admin/support/messages", route => route.fulfill({ json: { ok: true, messages: [{
    id: "blocked-fixture", uid: "blocked-customer", email: "blocked@example.invalid", from: "user",
    content: "Synthetic storage test", time: "2026-11-04T12:00:00Z",
  }] } }));
  let sends = 0;
  await page.route("**/api/admin/support/reply", route => { sends += 1; return route.abort(); });
  await page.goto("/admin");
  const inbox = page.getByTestId("admin-support-inbox");
  await inbox.getByRole("button", { name: "blocked@example.invalid", exact: true }).click();
  await inbox.getByRole("textbox", { name: "回复客户" }).fill("Never send without a saved request");
  await inbox.getByRole("button", { name: "发送回复", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("无法安全保存待发回复，未发送。");
  expect(sends).toBe(0);
});
