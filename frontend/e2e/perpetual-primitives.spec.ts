import { expect, test, type Page } from "@playwright/test";

/**
 * Guards the two primitives that `components/ui` relies on but that only exist as
 * CSS classes: `.field-control` (Input/Select/Textarea) and `.empty-state`
 * (EmptyState).
 *
 * Both were referenced by the components while `index.css` defined neither, so a
 * default Select rendered with no border, height or background — and because it
 * also sets `appearance-none`, with no arrow at all — while every EmptyState on
 * /contract rendered as loose text. A source-level grep cannot catch that
 * regression (the class names would still be in the TSX), so these assertions read
 * the computed styles of the production bundle.
 *
 * The mocks are intentionally minimal and local to this file: the visual QA spec's
 * helper is tuned to its own screenshots, and this test only needs an empty
 * perpetual workspace.
 */
const SURFACE_2 = "rgb(18, 22, 28)"; // --color-brand-surface-2 #12161C
const TEXT = "rgb(255, 255, 255)"; // --color-brand-text #FFFFFF
const TEXT_MUTED = "rgb(166, 176, 189)"; // --color-brand-text-muted #A6B0BD
const ACCENT = "rgb(14, 203, 129)"; // --color-brand-accent #0ECB81

async function mockEmptyPerpetualWorkspace(page: Page, options: { guest?: boolean; nextFundingAt?: string; minQuantity?: string; requests?: Array<Record<string, unknown>>; lostOrderResponse?: boolean; denyFirstRetry?: boolean; actions?: "cancel-timeout" | "close-success" | "close-rejected" | "close-still-open" } = {}) {
  const acceptedOrders = new Set<unknown>();
  let cancelled = false;
  let closeAccepted = false;
  const openOrder = { order_id: "synthetic-open", symbol: "BTCUSDT", type: "limit", side: "buy", price: "65000", quantity: "0.001", status: "open", leverage: 10 };
  const openPosition = { position_id: "synthetic-pos", symbol: "BTCUSDT", side: "long", quantity: "0.001", entry_price: "65000", isolated_margin: "6.5", realized_pnl: "0", leverage: 10 };
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

    if (pathname === "/api/auth-client-config") {
      return json({ ok: true, supabase_url: "https://btcbox-e2e.invalid", publishable_key: "e2e-anon-key-not-valid-for-production", google_enabled: false, wallet_enabled: false });
    }
    if (pathname === "/api/account") {
      if (options.guest) return json({ ok: false, need_login: true }, 401);
      return json({
        ok: true, uid: "perp-primitives", email: "primitives@example.invalid", username: "primitives",
        has_login_password: true,
        balances: { USDT: { free: "5000", frozen: "0", usdt: "5000", valuation_available: true } },
        totalUsdt: "5000", valuation_complete: true, unpriced_assets: [],
        kyc: { status: "approved" }, twofa_enabled: false,
      });
    }
    if (pathname === "/api/perpetual/markets") {
      return json({ ok: true, markets: [{
        symbol: "BTCUSDT", base_asset: "BTC", quote_asset: "USDT", status: "trading", max_leverage: 100,
        price_tick: "0.01", quantity_step: "0.000001", min_quantity: options.minQuantity ?? "0.000001", funding_interval_sec: 28800,
        funding_rate_cap: 0.0075, next_funding_at: options.nextFundingAt, mark_price: "65000", index_price: "65000", min_notional: "5",
      }] });
    }
    if (pathname === "/api/perpetual/order" && route.request().method() === "POST") {
      if (!options.requests) return route.abort();
      const order = route.request().postDataJSON();
      options.requests.push(order);
      if (options.denyFirstRetry && options.requests.length === 2) return json({ ok: false, code: "ACCOUNT_FROZEN" }, 403);
      acceptedOrders.add(order.client_order_id);
      if (options.lostOrderResponse && options.requests.length === 1) return route.abort("timedout");
      return json({ ok: true, order_id: `synthetic-order-${acceptedOrders.size}`, status: "open" });
    }
    if (pathname === "/api/perpetual/order" && route.request().method() === "DELETE" && options.actions === "cancel-timeout") {
      options.requests?.push(route.request().postDataJSON());
      if (options.requests?.length === 1) return route.abort("timedout");
      cancelled = true;
      return json({ ok: true, order_id: openOrder.order_id, status: "cancelled" });
    }
    if (pathname === "/api/perpetual/close-position" && options.actions?.startsWith("close-") && route.request().method() === "POST") {
      options.requests?.push(route.request().postDataJSON());
      if (options.actions === "close-rejected") return json({ ok: false, code: "CLOSE_REJECTED" }, 400);
      closeAccepted = true;
      return json({ ok: true, order_id: "synthetic-close", status: "filled" });
    }
    if (pathname === "/api/perpetual/positions")
      return json({ ok: true, positions: options.actions?.startsWith("close-") && !(closeAccepted && options.actions === "close-success") ? [openPosition] : [] });
    if (pathname === "/api/perpetual/orders")
      return json({ ok: true,
        open: options.actions === "cancel-timeout" && !cancelled ? [openOrder] : [],
        history: cancelled ? [{ ...openOrder, status: "cancelled" }] : closeAccepted ? [{ ...openOrder, order_id: "synthetic-close", type: "market", side: "sell", status: "filled" }] : [],
      });
    if (pathname === "/api/perpetual/funding") return json({ ok: true, funding: [] });
    if (pathname === "/api/depth") {
      return json({
        ok: true, source: "primitives", snapshotTs: Math.floor(Date.now() / 1000),
        bids: Array.from({ length: 8 }, (_, i) => [(64999 - i).toFixed(2), "0.4"]),
        asks: Array.from({ length: 8 }, (_, i) => [(65001 + i).toFixed(2), "0.3"]),
      });
    }
    if (pathname === "/api/market") return json({ ok: true, markets: [], data: {} });
    return json({ ok: false, code: "PRIMITIVES_ISOLATED", msg: "Not part of this fixture." }, 503);
  });
  await page.route("https://btcbox-e2e.invalid/**", (route) => route.abort());
}

test("perpetual form controls and empty states keep their primitive styles", async ({ page }) => {
  await mockEmptyPerpetualWorkspace(page);

  // --- .field-control: a Select must look like a control, not bare text ---
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/contract", { waitUntil: "domcontentloaded" });
  const select = page.getByTestId("perp-mobile-workspace").getByLabel("Order type");
  await expect(select).toBeVisible();

  // Mobile stays on its own compact workspace: six visible levels per side,
  // and the desktop terminal must remain absent at phone widths.
  const mobileWorkspace = page.getByTestId("perp-mobile-workspace");
  await expect(mobileWorkspace).toBeVisible();
  await expect(page.getByTestId("perp-desktop-terminal")).toBeHidden();
  await expect(mobileWorkspace.locator('[data-side="ask"]')).toHaveCount(6);
  await expect(mobileWorkspace.locator('[data-side="bid"]')).toHaveCount(6);

  const control = await select.evaluate((el) => {
    const s = getComputedStyle(el);
    return {
      height: s.height,
      borderTopWidth: s.borderTopWidth,
      backgroundColor: s.backgroundColor,
      backgroundImage: s.backgroundImage,
      paddingRight: s.paddingRight,
    };
  });
  expect(control.height).toBe("36px");
  expect(control.borderTopWidth).toBe("1px");
  expect(control.backgroundColor).toBe(SURFACE_2);
  // appearance-none removes the native indicator, so the arrow has to be drawn.
  expect(control.backgroundImage).toContain("url(");
  // The arrow needs its reserved gutter (36px, matching the component's `pr-9`);
  // a caller using `px-*` instead of `pl-*` would erase it.
  expect(control.paddingRight).toBe("36px");

  // --- .empty-state: a styled block instead of a loose paragraph ---
  // Mobile panels use BottomPanelEmpty, so the shared primitive is asserted on the
  // desktop terminal that actually renders <EmptyState>.
  await page.setViewportSize({ width: 1440, height: 1000 });
  const desktopTerminal = page.getByTestId("perp-desktop-terminal");
  await expect(desktopTerminal).toBeVisible();
  await expect(page.getByTestId("perp-mobile-workspace")).toBeHidden();
  // Eight levels per side are reserved for the desktop book.
  await expect(desktopTerminal.locator('[data-depth-side="ask"]')).toHaveCount(8);
  await expect(desktopTerminal.locator('[data-depth-side="bid"]')).toHaveCount(8);

  const empty = desktopTerminal.locator(".empty-state").first();
  await expect(empty).toBeVisible();
  const block = await empty.evaluate((el) => {
    const s = getComputedStyle(el);
    const icon = el.querySelector(".empty-state-icon");
    const title = el.querySelector(".empty-state-title");
    const hint = el.querySelector(".empty-state-hint");
    return {
      display: s.display,
      padding: s.padding,
      borderTopWidth: s.borderTopWidth,
      iconWidth: icon ? getComputedStyle(icon).width : "",
      iconColor: icon ? getComputedStyle(icon).color : "",
      titleColor: title ? getComputedStyle(title).color : "",
      titleSize: title ? getComputedStyle(title).fontSize : "",
      hintColor: hint ? getComputedStyle(hint).color : "",
    };
  });
  expect(block.display).toBe("flex");
  expect(block.padding).toBe("28px 16px");
  // Borderless on purpose: these render inside panels that already carry a border.
  expect(block.borderTopWidth).toBe("0px");
  expect(block.iconWidth).toBe("40px");
  expect(block.iconColor).toBe(ACCENT);
  expect(block.titleColor).toBe(TEXT);
  expect(block.titleSize).toBe("14px");
  expect(block.hintColor).toBe(TEXT_MUTED);
});


test("trade interaction QA perpetual guests can view reference data without seeing active order controls", async ({ page }) => {
  const writes: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/perpetual/") && request.method() !== "GET") writes.push(request.url());
  });
  await mockEmptyPerpetualWorkspace(page, { guest: true });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/contract");
  const workspace = page.getByTestId("perp-mobile-workspace");
  const entry = workspace.getByRole("button", { name: "Sign in to trade", exact: true });
  await expect(entry).toBeVisible();
  await expect(workspace.locator("form")).toHaveCount(0);
  await expect(workspace.getByText("Spot reference only — not the perpetual execution book.")).toHaveCount(0);
  await expect(workspace.locator('[data-side="ask"]').first()).toBeVisible();
  await expect(page.getByText("Please sign in to view your account data", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await entry.click();
  const dialog = page.getByRole("dialog", { name: "Sign in", exact: true });
  await expect(dialog.getByRole("heading", { name: "Welcome back" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(entry).toBeFocused();
  await expect(page).toHaveURL(/\/contract$/);
  await page.setViewportSize({ width: 1440, height: 900 });
  const desktop = page.getByTestId("perp-desktop-terminal");
  await expect(desktop.getByRole("button", { name: "Sign in to trade", exact: true })).toBeVisible();
  await expect(desktop.locator("form")).toHaveCount(0);
  await expect(desktop.locator('[data-depth-side="ask"]').first()).toBeVisible();
  expect(writes).toEqual([]);
});

test("trade interaction QA perpetual mobile sends the side on the chosen button", async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  await mockEmptyPerpetualWorkspace(page, { requests });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/contract");
  const form = page.getByTestId("perp-mobile-workspace").locator("form");
  const price = form.getByRole("textbox", { name: "Price", exact: true });
  const qty = form.getByRole("textbox", { name: "Quantity", exact: true });
  await price.fill("65000");
  await qty.fill("0.001");
  await form.getByRole("button", { name: "Open short", exact: true }).click();
  await expect(form.getByText(/Order submitted/)).toBeVisible();
  expect(requests[0]).toMatchObject({ side: "sell", symbol: "BTCUSDT", reduce_only: false, close_position: false });
  await form.getByRole("button", { name: "Close position", exact: true }).click();
  await price.fill("65000");
  await qty.fill("0.0004");
  await form.getByRole("button", { name: "Close short", exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).toMatchObject({ side: "buy", symbol: "BTCUSDT", quantity: "0.0004", reduce_only: true, close_position: false });
});

test("trade interaction QA compact perpetual validates minimum quantity and opening notional before sending", async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  await mockEmptyPerpetualWorkspace(page, { requests, minQuantity: "0.0003" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/contract");
  const form = page.getByTestId("perp-mobile-workspace").locator("form");
  const price = form.getByRole("textbox", { name: "Price", exact: true });
  const qty = form.getByRole("textbox", { name: "Quantity", exact: true });
  const open = form.getByRole("button", { name: "Open long", exact: true });
  await price.fill("65000");
  await qty.fill("0.0001");
  await open.click();
  await expect(form.getByRole("alert")).toContainText("Quantity is below the market minimum.");
  expect(requests).toHaveLength(0);
  await qty.fill("0.0003");
  await price.fill("1000");
  await open.click();
  await expect(form.getByRole("alert")).toContainText("Order notional is below the market minimum.");
  expect(requests).toHaveLength(0);
  await price.fill("65000");
  await open.click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toMatchObject({ quantity: "0.0003", reduce_only: false, close_position: false });
});

test("trade interaction QA perpetual cancellation times out, then retry retains the request across refresh", async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  await mockEmptyPerpetualWorkspace(page, { requests, actions: "cancel-timeout" });
  await page.goto("/contract");
  const openTab = page.getByRole("tab", { name: /^Open orders/ }).filter({ visible: true });
  await openTab.click();
  const cancel = page.getByRole("button", { name: "Cancel", exact: true }).filter({ visible: true });
  await cancel.click();
  await expect(page.getByText("Perpetual cancel result is unconfirmed. Check open orders before retrying.").filter({ visible: true })).toBeVisible();
  await page.reload();
  await openTab.click();
  await cancel.click();
  await expect(page.getByText("Order cancellation confirmed in order history.").filter({ visible: true })).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
});

for (const scenario of ["close-success", "close-rejected", "close-still-open"] as const) {
  test(`trade interaction QA perpetual close reports ${scenario}`, async ({ page }) => {
    const requests: Array<Record<string, unknown>> = [];
    await mockEmptyPerpetualWorkspace(page, { requests, actions: scenario });
    await page.goto("/contract");
    await page.getByRole("tab", { name: /^Positions/ }).filter({ visible: true }).click();
    const close = page.getByTestId("perp-position-close").filter({ visible: true });
    await close.click();
    const text = scenario === "close-success" ? "Position closed." :
      scenario === "close-rejected" ? "Close request was rejected. Check your positions." :
      "Close order filled, but a position remains. Check Positions.";
    await expect(page.getByText(text, { exact: true }).filter({ visible: true })).toBeVisible();
    expect(requests).toHaveLength(1);
    expect(requests[0].symbol).toBe("BTCUSDT");
  });
}

for (const denyFirstRetry of [false, true]) {
  test(`trade interaction QA perpetual open timeout retains one order after refresh (retry denied: ${denyFirstRetry})`, async ({ page }) => {
    const requests: Array<Record<string, unknown>> = [];
    await mockEmptyPerpetualWorkspace(page, { requests, lostOrderResponse: true, denyFirstRetry });
    const phone = test.info().project.name === "mobile-chromium";
    await page.setViewportSize({ width: phone ? 390 : 1440, height: 844 });
    await page.goto("/contract");
    const workspace = page.getByTestId(phone ? "perp-mobile-workspace" : "perp-desktop-terminal");
    const form = workspace.locator("form");
    await form.getByRole("textbox", { name: "Price", exact: true }).fill("64999");
    await form.getByRole("textbox", { name: "Quantity", exact: true }).fill("0.001");
    await form.getByRole("button", { name: phone ? "Open long" : "Long", exact: true }).last().click();
    const pending = workspace.getByTestId("perp-pending-order");
    await expect(pending.getByRole("alert")).toContainText("We couldn't confirm whether this order was accepted");
    await expect(form).toHaveCount(0);
    expect(requests).toHaveLength(1);
    await page.reload();
    await expect(pending).toContainText("0.001 @ 64999");
    const retry = pending.getByRole("button", { name: "Retry same order" });
    await retry.click();
    if (denyFirstRetry) {
      await expect(retry).toBeEnabled();
      await expect(pending.getByRole("alert")).toContainText("We couldn't confirm whether this order was accepted");
      await retry.click();
    }
    await expect(workspace.getByText("Order submitted — synthetic-or")).toBeVisible();
    expect(requests).toEqual(Array.from({length: denyFirstRetry ? 3 : 2}, () => requests[0]));
    await expect(pending).toHaveCount(0);
    await page.reload();
    await expect(form.getByRole("textbox", { name: "Quantity", exact: true })).toBeVisible();
    await expect(pending).toHaveCount(0);
  });
}

test("mobile compact controls keep real order options and remove the market price placeholder", async ({ page }) => {
  test.skip(test.info().project.name !== "mobile-chromium");
  await mockEmptyPerpetualWorkspace(page);
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 734 });
    await page.goto("/contract");
    const form = page.getByTestId("perp-mobile-workspace").locator("form");
    const leverage = form.getByRole("combobox", { name: "Leverage" });
    await expect(leverage).toBeVisible();
    const openTab = form.getByRole("button", { name: "Open position", exact: true });
    await expect(openTab).toBeVisible();
    expect((await openTab.boundingBox())!.height).toBe(32);
    expect((await leverage.boundingBox())!.height).toBe(32);
    await expect(form.getByRole("button", { name: "Cross", exact: true })).toHaveCount(0);
    await leverage.selectOption("20");
    await expect(leverage).toHaveValue("20");
    const type = form.getByRole("combobox", { name: "Order type" });
    await type.selectOption("market");
    await expect(form.getByRole("textbox", { name: "Price", exact: true })).toHaveCount(0);
    await expect(form.getByRole("textbox", { name: "Initial margin", exact: true })).toBeVisible();
    await expect(form.getByRole("textbox", { name: "Quantity", exact: true })).toBeVisible();
    const long = await form.getByRole("button", { name: "Open long", exact: true }).boundingBox();
    const short = await form.getByRole("button", { name: "Open short", exact: true }).boundingBox();
    expect(long!.width).toBe(short!.width);
    expect(long!.y + long!.height).toBeLessThan(short!.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await type.selectOption("limit");
    await expect(form.getByRole("textbox", { name: "Price", exact: true })).toBeVisible();
  }
});

for (const funding of ["missing", "expired", "future"] as const) {
  test(`mobile funding shows only a real future settlement: ${funding}`, async ({ page }) => {
    test.skip(test.info().project.name !== "mobile-chromium");
    const nextFundingAt = funding === "missing" ? undefined :
      new Date(Date.now() + (funding === "future" ? 3_600_000 : -60_000)).toISOString();
    await mockEmptyPerpetualWorkspace(page, { nextFundingAt });
    await page.addInitScript(() => localStorage.setItem("btcbox-language", "zh-CN"));
    await page.setViewportSize({width:390, height:734});
    await page.goto("/contract");
    const work = page.getByTestId("perp-mobile-workspace");
    const select = work.locator("#mobile-order-type");
    await expect(select).toBeVisible();
    await expect(select.locator('option[value="market"]')).toHaveText("市价");
    await expect(work.getByText("逐仓",{exact:true})).toBeVisible();
    await expect(work.getByText("全仓",{exact:true})).toHaveCount(0);
    await work.getByRole("button",{name:"平仓",exact:true}).click();
    await expect(work.getByRole("button",{name:"平多",exact:true})).toBeVisible();
    await expect(work.getByRole("button",{name:"平空",exact:true})).toBeVisible();
    const countdown = work.getByTestId("perp-next-funding");
    if (funding === "future") await expect(countdown).toHaveText(/\d{2}:\d{2}:\d{2}/);
    else await expect(countdown).toHaveCount(0);
    await expect(work.getByText("0.7500%", {exact: false})).toHaveCount(0);
  });
}
