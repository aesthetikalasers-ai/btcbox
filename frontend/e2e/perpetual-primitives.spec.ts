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
const ACCENT = "rgb(14, 203, 129)"; // --color-brand-accent #0ECB81

async function mockEmptyPerpetualWorkspace(page: Page, options: { guest?: boolean; maxLeverage?: number; holdingSide?: "long" | "short"; requests?: Array<Record<string, unknown>>; lostOrderResponse?: boolean; denyFirstRetry?: boolean; actions?: "cancel-timeout" | "close-success" | "close-rejected" | "close-still-open" } = {}) {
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
        symbol: "BTCUSDT", base_asset: "BTC", quote_asset: "USDT", status: "trading", max_leverage: options.maxLeverage ?? 100,
        price_tick: "0.01", quantity_step: "0.000001", min_quantity: "0.000001", funding_interval_sec: 28800,
        market_quantity_step: "0.0003", market_min_quantity: "0.0003", taker_fee_rate: "0.001",
        funding_rate_cap: 0.0075, mark_price: "65000", index_price: "65000", min_notional: "5",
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
      return json({ ok: true, positions: options.holdingSide ? [{ ...openPosition, side: options.holdingSide }] : options.actions?.startsWith("close-") && !(closeAccepted && options.actions === "close-success") ? [openPosition] : [] });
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
  expect(control.height).toBe("40px");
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
  expect(block.hintColor).toBe("");
  await expect(empty.getByText("No open orders", { exact: true })).toBeVisible();
  await expect(desktopTerminal.getByText("Open orders will appear here once submitted and before they fill.")).toHaveCount(0);
  await expect(page.getByTestId("perp-position-risk")).toHaveCount(0);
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

test("trade interaction QA perpetual low-priced depth preserves neighboring levels", async ({ page }) => {
  await mockEmptyPerpetualWorkspace(page);
  await page.route("**/api/perpetual/markets", route => route.fulfill({ json: { ok: true, markets: [{
    symbol: "ADAUSDT", base_asset: "ADA", quote_asset: "USDT", status: "trading", max_leverage: 50,
    price_tick: "0.0001", quantity_step: "1", min_quantity: "1", funding_interval_sec: 28800,
    funding_rate_cap: 0.0075, mark_price: "0.1400", index_price: "0.1400",
  }] } }));
  await page.route("**/api/depth**", route => route.fulfill({ json: {
    ok: true, source: "layout-fixture", snapshotTs: Math.floor(Date.now() / 1000),
    asks: [["0.1401", "10"], ["0.1402", "20"]], bids: [["0.1399", "11"], ["0.1398", "21"]],
  } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/contract");
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const book = page.getByRole("region", { name: "Reference depth" }).filter({ visible: true });
    await expect(book.getByRole("button", { name: "Sell 0.1401", exact: true })).toBeVisible();
    await expect(book.getByRole("button", { name: "Sell 0.1402", exact: true })).toBeVisible();
    await expect(book.getByRole("button", { name: "Buy 0.1399", exact: true })).toBeVisible();
  }
});

test("trade interaction QA perpetual risk belongs to its holding on both layouts", async ({ page }) => {
  await mockEmptyPerpetualWorkspace(page);
  await page.route("**/api/perpetual/positions", (route) => route.fulfill({ json: {
    ok: true, positions: [
      { position_id: "test-long", symbol: "BTCUSDT", side: "long", quantity: "0.001", entry_price: "64000", mark_price: "65000", liquidation_price: "60000", isolated_margin: "6.5", unrealized_pnl: "1", realized_pnl: "0", leverage: 10 },
      { position_id: "test-short", symbol: "ETHUSDT", side: "short", quantity: "0.1", entry_price: "2000", mark_price: "2200", liquidation_price: "2100", isolated_margin: "20", realized_pnl: "0" },
      { position_id: "test-long-crossed", symbol: "ADAUSDT", side: "long", quantity: "50", entry_price: "1", mark_price: "0.89", liquidation_price: "0.90", isolated_margin: "5", realized_pnl: "0", leverage: 0 },
      { position_id: "test-missing", symbol: "SOLUSDT", side: "short", quantity: "1", entry_price: "100", mark_price: null, liquidation_price: null, isolated_margin: "20", realized_pnl: "0", leverage: -1 },
    ],
  } }));
  const writes: string[] = [];
  page.on("request", r => {
    if (new URL(r.url()).pathname.startsWith("/api/perpetual/") && r.method() !== "GET") writes.push(r.method());
  });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/contract");
  await page.getByTestId("perp-mobile-leverage").click();
  const picker = page.getByRole("dialog", { name: "Leverage", exact: true });
  await picker.getByRole("button", { name: "20×", exact: true }).click();
  await picker.getByRole("button", { name: "Apply leverage", exact: true }).click();
  await expect(page.getByTestId("perp-mobile-leverage")).toHaveText("20×");
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const positions = page.getByRole("tab", { name: /^Positions/ }).filter({ visible: true });
    await positions.click();
    const risks = page.getByTestId("perp-position-risk").filter({ visible: true });
    await expect(risks).toHaveCount(4);
    await expect(page.getByTestId("perp-position-leverage").filter({ visible: true })).toHaveText(["10×"]);
    const fields = page.getByTestId("perp-position-fields").filter({ visible: true }).first();
    const boxes = await fields.locator(":scope > div").evaluateAll((cells) => cells.map((cell) => {
      const box = cell.getBoundingClientRect();
      const value = cell.lastElementChild!.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, valueY: value.y };
    }));
    expect(boxes).toHaveLength(5);
    if (width < 1280) {
      expect(boxes.slice(0, 3).map((box) => box.y)).toEqual(Array(3).fill(boxes[0].y));
      expect(boxes.slice(0, 3).map((box) => box.valueY)).toEqual(Array(3).fill(boxes[0].valueY));
      expect(boxes[3].y).toBeGreaterThan(boxes[0].y);
      expect(boxes[4].y).toBe(boxes[3].y);
      expect(boxes[4].width).toBeCloseTo(boxes[3].width, 1);
      const riskCells = await risks.first().locator(":scope > div").evaluateAll((cells) =>
        cells.map((cell) => cell.getBoundingClientRect().x));
      expect(riskCells).toEqual(boxes.slice(3).map((box) => box.x));
    } else {
      expect(boxes.map((box) => box.y)).toEqual(Array(5).fill(boxes[0].y));
    }
    await expect(risks.nth(0)).toContainText("7.69%");
    await expect(risks.nth(1).getByText("0%", { exact: true })).toBeVisible();
    await expect(risks.nth(2).getByText("0%", { exact: true })).toBeVisible();
    await expect(risks.nth(3)).toContainText("—");
    await expect(page.getByText("Margin ratio", { exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByRole("tab", { name: /^Open orders/ }).filter({ visible: true }).click();
    await expect(risks).toHaveCount(0);
  }
  expect(writes).toEqual([]);
});

test("trade interaction QA perpetual chart dock snaps by touch without resetting the form", async ({ page }, info) => {
  test.skip(info.project.name !== "mobile-chromium", "Exercise a real touch gesture in mobile Chromium.");
  await mockEmptyPerpetualWorkspace(page, { actions: "close-still-open" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/contract");
  const form = page.getByTestId("perp-mobile-workspace").locator("form");
  const price = form.getByRole("textbox", { name: "Price", exact: true });
  await price.fill("65001");
  await price.blur();
  const dock = page.locator(".trade-drawer-root--perpetual");
  const panel = dock.locator(".trade-drawer-panel");
  const toggle = dock.locator(".trade-drawer-handle");
  const client = await page.context().newCDPSession(page);
  const swipe = async (delta: number) => {
    const box = (await toggle.boundingBox())!;
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (const progress of [.25, .5, .75, 1]) {
      await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: Math.round(y + delta * progress) }] });
    }
    await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await swipe(-165);
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect.poll(async () => Math.round((await panel.boundingBox())!.height)).toBe(194);
  // At the bottom of the page the last holding action must scroll clear of the dock.
  const close = page.getByTestId("perp-position-close").filter({ visible: true });
  await expect(close).toBeVisible();
  await close.evaluate((button) => { const main = button.closest("main"); if (main) main.scrollTop = main.scrollHeight; });
  const [last, chart] = await Promise.all([close.boundingBox(), panel.boundingBox()]);
  expect(last!.y + last!.height).toBeLessThan(chart!.y);
  await swipe(165);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect.poll(async () => Math.round((await panel.boundingBox())!.height)).toBe(44);
  await expect(price).toHaveValue("65001");
  await toggle.tap();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.tap();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(dock).toBeHidden();
  await expect(page.getByTestId("perp-desktop-terminal").getByRole("region", { name: "Chart", exact: true })).toBeVisible();
});

test("trade interaction QA perpetual phone market-close and holdings stay above the chart dock", async ({ page }) => {
  await mockEmptyPerpetualWorkspace(page, { holdingSide: "long" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/contract");
  const work = page.getByTestId("perp-mobile-workspace");
  await work.getByRole("group", { name: "Position intent" }).getByRole("button", { name: "Close position" }).click();
  await work.getByRole("combobox", { name: "Order type" }).selectOption("market");
  await expect(work.getByRole("textbox", { name: "Price", exact: true })).toHaveCount(0);
  await expect(work.getByRole("textbox", { name: "Quantity", exact: true })).toBeVisible();
  await expect(work.getByRole("textbox", { name: "Initial margin", exact: true })).toHaveCount(0);
  await expect(work.getByText("Open margin", { exact: true })).toHaveCount(0);
  await expect(work.getByText("Available", { exact: true })).toHaveCount(0);
  await expect(work.getByRole("button", { name: "Cross", exact: true })).toHaveCount(0);
  await expect(work.getByTestId("perp-held-long")).toHaveText("0.001 BTC");
  await expect(work.getByTestId("perp-held-short")).toHaveText("0 BTC");
  const longs = work.getByRole("button", { name: "Close long", exact: true });
  const shorts = work.getByRole("button", { name: "Close short", exact: true });
  await expect(longs).toBeVisible();
  await expect(shorts).toBeVisible();
  const qty = work.getByRole("textbox", { name: "Quantity", exact: true });
  await qty.fill("0.002");
  await expect(longs).toBeDisabled();
  await qty.fill("0.001");
  await expect(longs).toBeEnabled();
  await expect(shorts).toBeDisabled();
  const dock = page.locator(".trade-drawer-root--perpetual");
  await dock.getByRole("button", { name: "Expand chart" }).click();
  await expect(dock.getByRole("button", { name: "Collapse chart" })).toBeVisible();
  await expect.poll(async () => Math.round((await dock.locator(".trade-drawer-panel").boundingBox())!.height)).toBe(194);
  const tabs = page.getByRole("tablist", { name: "Orders and history", exact: true }).filter({ visible: true });
  const [long, short, panel, tabStrip, main] = await Promise.all([
    longs.boundingBox(), shorts.boundingBox(), dock.boundingBox(), tabs.boundingBox(), page.locator("main").boundingBox(),
  ]);
  expect(Math.abs(main!.y + main!.height - panel!.y)).toBeLessThanOrEqual(1);
  expect(tabStrip!.y + tabStrip!.height).toBeLessThanOrEqual(panel!.y);
  expect(long!.width).toBeGreaterThan(140);
  expect(short!.width).toBe(long!.width);
  expect(long!.y + long!.height).toBeLessThan(short!.y);
  expect(short!.y + short!.height).toBeLessThan(panel!.y);
  for (const button of [longs, shorts]) {
    expect(await button.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
  }
});

test("trade interaction QA perpetual close treats unread holdings as unavailable", async ({ page }) => {
  await mockEmptyPerpetualWorkspace(page);
  await page.route("**/api/perpetual/positions", r => r.fulfill({ status: 503, json: { ok: false, code: "PERPETUAL_READ_UNAVAILABLE" } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/contract");
  const work = page.getByTestId("perp-mobile-workspace");
  await work.getByRole("group", { name: "Position intent" }).getByRole("button", { name: "Close position" }).click();
  await work.getByRole("textbox", { name: "Quantity", exact: true }).fill("0.001");
  await expect(page.getByText("Unable to load positions. Refresh to try again.").filter({ visible: true })).toBeVisible();
  await expect(work.getByTestId("perp-held-long")).toHaveText("—");
  await expect(work.getByTestId("perp-held-short")).toHaveText("—");
  await expect(work.getByRole("button", { name: "Close long", exact: true })).toBeDisabled();
  await expect(work.getByRole("button", { name: "Close short", exact: true })).toBeDisabled();
});

test("trade interaction QA perpetual mobile sends the side on the chosen button", async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  await mockEmptyPerpetualWorkspace(page, { requests, holdingSide: "short" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/contract");
  const form = page.getByTestId("perp-mobile-workspace").locator("form");
  const price = form.getByRole("textbox", { name: "Price", exact: true });
  const qty = form.getByRole("textbox", { name: "Quantity", exact: true });
  await price.fill("65000");
  await qty.fill("0.001");
  await form.getByRole("button", { name: "Sell", exact: true }).click();
  await expect(form.getByText(/Order submitted/)).toBeVisible();
  expect(requests[0]).toMatchObject({ side: "sell", symbol: "BTCUSDT", reduce_only: false, close_position: false });
  await form.getByRole("button", { name: "Close position", exact: true }).click();
  await price.fill("65000");
  await qty.fill("0.001");
  await form.getByRole("button", { name: "Close short", exact: true }).click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1]).toMatchObject({ side: "buy", symbol: "BTCUSDT", quantity: "0.001", reduce_only: true, close_position: false });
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
    await form.getByRole("button", { name: phone ? "Buy" : "Long", exact: true }).last().click();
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

test("perpetual phone market opens size once, honor fees and lot steps, and send the chosen side", async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  await mockEmptyPerpetualWorkspace(page, { requests });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/contract");
  const work = page.getByTestId("perp-mobile-workspace");
  const type = work.getByRole("combobox", { name: "Order type" });
  const qty = work.getByRole("textbox", { name: "Quantity", exact: true });
  await qty.fill("0.2");
  await type.selectOption("market");
  const margin = work.getByRole("textbox", { name: "Initial margin", exact: true });
  const slider = work.getByRole("slider", { name: "Margin allocation" });
  const derived = work.getByTestId("perp-market-quantity");
  const long = work.getByRole("button", { name: "Open long", exact: true });
  const short = work.getByRole("button", { name: "Open short", exact: true });
  await expect(qty).toHaveCount(0);
  await expect(margin).toHaveValue("");
  await expect(derived).toHaveText("—");
  await expect(work.getByText("Openable", { exact: true })).toHaveCount(0);
  await expect(slider).toBeEnabled();
  const leverage = work.getByTestId("perp-mobile-leverage");
  const picker = page.getByRole("dialog", { name: "Leverage", exact: true });
  await leverage.click();
  await picker.getByRole("button", { name: "10×", exact: true }).click();
  await picker.getByRole("button", { name: "Apply leverage", exact: true }).click();
  await slider.press("End");
  await expect(slider).toHaveValue("100");
  await expect(margin).toHaveValue("4950.49");
  await slider.press("Home");
  await expect(margin).toHaveValue("");
  await margin.fill("0.01");
  await long.click();
  await expect(work.getByRole("alert")).toHaveText("Quantity is below the market minimum.");
  await margin.fill("9999");
  await long.click();
  await expect(work.getByRole("alert")).toHaveText("Insufficient available USDT balance.");
  await margin.fill("100");
  await margin.press("Enter");
  expect(requests).toHaveLength(0);
  await expect(derived).toHaveText("0.0153 BTC");
  await leverage.click();
  await picker.getByRole("button", { name: "20×", exact: true }).click();
  await expect(derived).toHaveText("0.0153 BTC");
  await picker.getByRole("button", { name: "Close", exact: true }).click();
  await expect(leverage).toHaveText("10×");
  await expect(leverage).toBeFocused();
  await leverage.click();
  await expect(picker.getByRole("slider")).toHaveValue("10");
  await picker.getByRole("button", { name: "20×", exact: true }).click();
  await picker.getByRole("button", { name: "Apply leverage", exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(leverage).toHaveText("20×");
  await expect(derived).toHaveText("0.0306 BTC");
  await expect.poll(async () => (await long.boundingBox())!.y + (await long.boundingBox())!.height)
    .toBeLessThan((await short.boundingBox())!.y);
  await long.click();
  await expect.poll(() => requests.length).toBe(1);
  await expect(margin).toHaveValue("");
  await expect(slider).toBeEnabled();
  await margin.fill("50");
  await short.click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests).toMatchObject([
    { type: "market", side: "buy", quantity: "0.0306", leverage: 20, reduce_only: false, close_position: false },
    { type: "market", side: "sell", quantity: "0.0153", leverage: 20, reduce_only: false, close_position: false },
  ]);
  expect(requests.every((order) => !("price" in order))).toBe(true);
});

test("perpetual phone amount-based partial close never sends the close-all flag", async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  await mockEmptyPerpetualWorkspace(page, { requests, holdingSide: "long" });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/contract");
  const work = page.getByTestId("perp-mobile-workspace");
  await work.getByRole("group", { name: "Position intent" }).getByRole("button", { name: "Close position" }).click();
  await work.getByRole("combobox", { name: "Order type" }).selectOption("market");
  await work.getByRole("textbox", { name: "Quantity", exact: true }).fill("0.0004");
  await expect(work.getByRole("button", { name: "Close short", exact: true })).toBeDisabled();
  await work.getByRole("button", { name: "Close long", exact: true }).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toMatchObject({
    type: "market", side: "sell", quantity: "0.0004", reduce_only: true, close_position: false,
  });
});

test("perpetual phone market open doesn't size or send against an index-only market", async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  await mockEmptyPerpetualWorkspace(page, { requests });
  await page.route("**/api/perpetual/markets", route => route.fulfill({ json: { ok: true, markets: [{
    symbol: "BTCUSDT", base_asset: "BTC", quote_asset: "USDT", status: "trading", max_leverage: 100,
    price_tick: "0.01", quantity_step: "0.000001", min_quantity: "0.000001", market_quantity_step: "0.0003",
    market_min_quantity: "0.0003", taker_fee_rate: "0.001", funding_interval_sec: 28800,
    mark_price: null, index_price: "65000", mark_price_status: "bootstrap", min_notional: "5",
  }] } }));
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/contract");
  const work = page.getByTestId("perp-mobile-workspace");
  await work.getByRole("combobox", { name: "Order type" }).selectOption("market");
  await work.getByRole("textbox", { name: "Initial margin", exact: true }).fill("100");
  await expect(work.getByTestId("perp-market-quantity")).toHaveText("—");
  await work.getByRole("button", { name: "Open long", exact: true }).click();
  await expect(work.getByRole("alert")).toHaveText("Live perpetual market data is unavailable. No order was sent.");
  expect(requests).toHaveLength(0);
});

test("perpetual phone leverage drawer is limited to the market and closes on desktop", async ({ page }) => {
  const requests: Array<Record<string, unknown>> = [];
  await mockEmptyPerpetualWorkspace(page, { maxLeverage: 12, requests });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/contract");
  const mobile = page.getByTestId("perp-mobile-workspace");
  const trigger = mobile.getByTestId("perp-mobile-leverage");
  const dialog = page.getByRole("dialog", { name: "Leverage", exact: true });
  await trigger.click();
  const range = dialog.getByRole("slider", { name: "Leverage", exact: true });
  await expect(range).toHaveAttribute("max", "12");
  await expect(dialog.getByRole("button", { name: "20×", exact: true })).toHaveCount(0);
  await range.press("End");
  await expect(dialog.getByTestId("perp-leverage-draft")).toHaveText("12×");
  await dialog.getByRole("button", { name: "Apply leverage", exact: true }).click();
  await expect(trigger).toHaveText("12×");
  await trigger.click();
  await expect(dialog).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId("perp-desktop-terminal")).toBeVisible();
  await expect(mobile).toBeHidden();
  expect(requests).toHaveLength(0);
});
