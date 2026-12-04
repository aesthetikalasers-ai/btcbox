import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const fixedWidths = [768, 1024, 1279, 1280, 1366, 1440, 1920];
const mobileWidths = [320, 360, 375, 390, 414, 430, 600];
const continuityWidths = [
  320, 360, 375, 390, 414, 430, 480, 540, 600, 680, 767, 768, 820, 860,
  899, 900, 960, 1023, 1024, 1100, 1180, 1279, 1280, 1366, 1440, 1536,
  1680, 1920,
];
const routes = [
  { path: "/login", heading: "Welcome back" },
  { path: "/register", heading: "Create your BTCBOX account" },
  { path: "/home", heading: "Digital asset exchange" },
  { path: "/markets", heading: "Markets" },
  { path: "/trade/BTCUSDT", heading: "BTCUSDT" },
  { path: "/trade-hub", heading: "Choose your trading mode" },
  { path: "/assets", heading: "Assets" },
  { path: "/funds", heading: "Funds" },
  { path: "/me", heading: "My account" },
  { path: "/settings", heading: "Security settings" },
  { path: "/support", heading: "Customer support" },
  { path: "/orders", heading: "Orders" },
  { path: "/deposit", heading: "Deposit" },
  { path: "/withdraw", heading: "Withdraw" },
  { path: "/convert", heading: "Convert" },
  { path: "/earn", heading: "Earn" },
  { path: "/kyc", heading: "Identity verification" },
  { path: "/rewards", heading: "Rewards & referrals" },
  { path: "/address-book", heading: "Address book" },
  { path: "/fund-password", heading: "Fund password" },
  { path: "/contract", heading: "Perpetual" },
  { path: "/seconds", heading: "Seconds contracts" },
];

async function installVisualApiMocks(page: Page) {
  await page.route("**/api/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/api/auth-client-config") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          supabase_url: "https://btcbox-e2e.invalid",
          publishable_key: "e2e-anon-key-not-valid-for-production",
          google_enabled: false,
          wallet_enabled: false,
        }),
      });
      return;
    }
    if (pathname === "/api/account") {
      const currentPath = new URL(page.url()).pathname;
      if (["/login", "/register"].includes(currentPath)) {
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ ok: false, need_login: true }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            uid: "visual-qa-user",
            email: "visual@example.invalid",
            username: "visual_qa",
            has_login_password: true,
            balances: {
              BTC: { free: "0.125", frozen: "0.025", usdt: "8125", valuation_available: true },
              ETH: { free: "1.5", frozen: "0.1", usdt: "4800", valuation_available: true },
              USDT: { free: "2500", frozen: "100", usdt: "2600", valuation_available: true },
            },
            totalUsdt: "15525",
            valuation_complete: true,
            unpriced_assets: [],
            kyc: { status: "not_submitted" },
            twofa_enabled: false,
          }),
        });
      }
      return;
    }
    if (pathname === "/api/deposit" && route.request().method() === "POST") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, address: "TQ9xE2EVisualFixtureAddress000000000000" }),
      });
      return;
    }
    if (pathname === "/api/addresses" && route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          addresses: [{
            id: "visual-qa-withdrawal-address",
            type: "crypto",
            coin: "USDT",
            network: "TRC20",
            address: "TQ9xE2EVisualFixtureAddress000000000000",
            blocked: false,
            unbound: false,
          }, {
            id: "visual-qa-withdrawal-address-2",
            type: "crypto",
            coin: "USDT",
            network: "TRC20",
            address: "TQ9xE2EVisualFixtureAddress111111111111",
            blocked: false,
            unbound: false,
          }],
        }),
      });
      return;
    }
    if (pathname === "/api/addresses/select") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          address: "TQ9xE2EVisualFixtureAddress000000000000",
          coin: "USDT",
          network: "TRC20",
        }),
      });
      return;
    }
    if (pathname === "/api/withdrawal/config") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          actions_enabled: true,
          fees: { USDT: "1", USDC: "1" },
          allowed_networks: { USDT: ["TRC20"], USDC: ["ERC20"] },
          usdc_usdt_rate: "1",
        }),
      });
      return;
    }
    if (pathname === "/api/withdrawal/history") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, withdrawals: [], has_more: false, next_cursor: null }),
      });
      return;
    }
    if (pathname === "/api/perpetual/markets") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, markets: [{ symbol: "BTCUSDT", base_asset: "BTC", quote_asset: "USDT", status: "trading", max_leverage: 100, price_tick: "0.01", quantity_step: "0.000001", min_quantity: "0.000001", funding_interval_sec: 28800, funding_rate_cap: 0.0075, mark_price: "65000", index_price: "65000" }] }) });
      return;
    }
    if (pathname === "/api/perpetual/positions") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, positions: [] }),
      });
      return;
    }
    if (pathname === "/api/perpetual/orders") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, orders: [] }),
      });
      return;
    }
    if (pathname === "/api/perpetual/funding") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, funding: [] }),
      });
      return;
    }
    if (pathname === "/api/depth") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          source: "visual-qa",
          snapshotTs: Math.floor(Date.now() / 1000),
          bids: [["64999.00", "0.25"], ["64998.00", "0.40"]],
          asks: [["65001.00", "0.20"], ["65002.00", "0.35"]],
        }),
      });
      return;
    }
    if (pathname === "/api/market" || pathname === "/api/market/pairs") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, markets: [], data: {} }),
      });
      return;
    }
    if (pathname === "/api/kline") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, klines: [] }),
      });
      return;
    }
    if (pathname === "/api/support/messages") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, messages: [] }),
      });
      return;
    }
    if (pathname === "/api/orders") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, orders: [] }),
      });
      return;
    }
    if (pathname === "/api/trading/status") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          spot_order_entry_enabled: false,
          spot_cancel_enabled: false,
          supported_order_types: [],
        }),
      });
      return;
    }
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({
        ok: false,
        code: "VISUAL_QA_ISOLATED",
        msg: "This service is temporarily unavailable.",
      }),
    });
  });
  await page.route("https://btcbox-e2e.invalid/**", (route) => route.abort());
}

async function installInteractiveTradeApiMocks(page: Page) {
  const now = Math.floor(Date.now() / 1000);
  const bases = [
    { base_asset: "BTC", quote_asset: "USDT", enabled: true },
    { base_asset: "ETH", quote_asset: "USDT", enabled: true },
    { base_asset: "SOL", quote_asset: "USDT", enabled: true },
  ];
  const markets = [
    { sym: "BTC", price: 65000, chg: 1.2, high: 66000, low: 64000, vol: "100", source: "e2e" },
    { sym: "ETH", price: 3200, chg: 0.8, high: 3300, low: 3100, vol: "200", source: "e2e" },
    { sym: "SOL", price: 150, chg: -0.4, high: 155, low: 145, vol: "300", source: "e2e" },
  ];
  const pairRules = bases.map((pair) => ({
    ...pair,
    price_tick: "0.01",
    quantity_step: "0.000001",
    min_quantity: "0.000001",
    min_notional: "1",
    min_limit_price: null,
    max_limit_price: null,
  }));
  await page.route("**/api/market/pairs", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true, markets: pairRules, source: "e2e" }),
  }));
  await page.route("**/api/market", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true,
      markets,
      data: Object.fromEntries(markets.map((market) => [market.sym, {
        ts: now,
        providerTs: now,
        source: "e2e",
      }])),
    }),
  }));
  await page.route(/\/api\/depth(?:\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true,
      source: "e2e",
      snapshotTs: now,
      providerTs: now,
      asks: [["65001.00", "0.20"], ["65002.00", "0.35"]],
      bids: [["64999.00", "0.25"], ["64998.00", "0.40"]],
    }),
  }));
  // Chart rendering checks require verified candle data. The isolated
  // visual fixture intentionally returns empty klines; override it here for
  // interactive trading QA so lightweight-charts can mount a real canvas.
  await page.route("**/api/kline**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true,
      source: "e2e",
      klines: [
        { time: now - 7200, open: 64900, high: 65020, low: 64880, close: 64980, volume: 12, source: "e2e" },
        { time: now - 3600, open: 64980, high: 65080, low: 64950, close: 65030, volume: 18, source: "e2e" },
        { time: now, open: 65030, high: 65100, low: 65000, close: 65060, volume: 15, source: "e2e" },
      ],
    }),
  }));
  await page.route("**/api/trading/status**", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true,
      spot_order_entry_enabled: true,
      spot_cancel_enabled: true,
      supported_order_types: ["limit", "market"],
    }),
  }));
}

async function assertPageAtWidth(
  page: Page,
  route: (typeof routes)[number],
  width: number,
  output: string,
  projectName: string,
) {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(route.path, { waitUntil: "domcontentloaded" });
  await expect(page.locator("#root")).not.toBeEmpty();
  expect(new URL(page.url()).pathname).toBe(route.path);
  if (route.path === "/trade/BTCUSDT" && width >= 1280) {
    // The locked desktop terminal intentionally hides the duplicate page H1;
    // the ticker header's market selector is its visible pair identifier.
    await expect(page.locator(".term-top-pair")).toBeVisible({ timeout: 15000 });
  } else {
    await expect(page.locator("h1").filter({ hasText: route.heading })).toBeVisible({ timeout: 15000 });
  }

  if (["/home", "/markets", "/trade/BTCUSDT", "/trade-hub", "/assets", "/me"].includes(route.path)) {
    const mobileNavigation = page.locator(".bf-bottom-nav");
    const desktopProducts = page.locator('header nav[aria-label="Trade products"]');
    const desktopAssets = page.locator('header:has(nav[aria-label="Trade products"]) a[href="/assets"][aria-label="Assets"]');
    if (width < 768) {
      await expect(mobileNavigation, "Phone pages must use the five-item bottom navigation.").toBeVisible();
      await expect(desktopProducts, "Desktop product navigation must stay hidden on phones.").toBeHidden();
    } else {
      await expect(mobileNavigation, "The bottom navigation must not duplicate desktop navigation.").toBeHidden();
      await expect(desktopProducts, "Desktop product navigation must appear from 768px.").toBeVisible();
      await expect(desktopAssets.first(), "Assets must remain directly reachable from the desktop header.").toBeVisible();
    }
  }

  // Standalone history pages intentionally use their own compact secondary
  // navigation instead of the application shell. Only shell routes own the
  // BTCBOX home logo.
  if (["/home", "/markets", "/trade/BTCUSDT", "/trade-hub", "/assets", "/me", "/contract", "/seconds"].includes(route.path) && width <= 480) {
    await expect(
      page.getByRole("link", { name: "BTCBOX home" }).getByRole("img", { name: "BTCBOX" }),
    ).toBeVisible();
  }
  if (["/settings", "/support", "/earn", "/kyc", "/rewards", "/address-book", "/fund-password"].includes(route.path)) {
    await expect(
      page.locator('a[aria-label="Back"], button[aria-label="Back"]'),
      route.path + " must expose a visible in-app return control.",
    ).toBeVisible();
  }

  if (["/funds", "/deposit", "/withdraw", "/convert"].includes(route.path)) {
    await expect(page.locator(".bf-bottom-nav"), "Funds workflows must hide the global mobile tab bar.").toBeHidden();
    await expect(page.getByRole("link", { name: "BTCBOX home" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Back" })).toBeVisible();
  }

  if (route.path === "/contract" && width < 360) {
    const productNav = page.locator('nav[aria-label="Trade products"]:visible');
    await expect(productNav, "Narrow phones must show the product navigation.").toHaveCount(1);
    const links = productNav.locator(":scope > div > a");
    await expect(links, "All four trading products must remain reachable on narrow phones.").toHaveCount(4);
    const bounds = await links.evaluateAll((items) => {
      const nav = items[0]?.closest("nav")?.getBoundingClientRect();
      return items.map((item) => {
        const rect = item.getBoundingClientRect();
        return { left: rect.left, right: rect.right, navLeft: nav?.left ?? 0, navRight: nav?.right ?? 0 };
      });
    });
    for (const item of bounds) {
      expect(item.left, "Product navigation item must not be clipped on the left.").toBeGreaterThanOrEqual(item.navLeft - 1);
      expect(item.right, "Product navigation item must fit fully inside the visible navigation width.").toBeLessThanOrEqual(item.navRight + 1);
    }
  }

  if (route.path === "/markets") {
    await expect(page.getByRole("heading", {
      name: "Explore the market. Trade with confidence.",
      exact: true,
    })).toHaveCount(0);
  }
  if (route.path === "/home") {
    // The market feed can be live, unavailable, or preview-backed; the quick
    // access block is stable and is the home layout region this check targets.
    await expect(page.getByRole("region", { name: "Quick access" })).toBeVisible();
  }
  if (route.path === "/markets") {
    // This visual fixture has no valid market snapshot, not a verified empty category.
    await expect(page.getByText("Market unavailable", { exact: true })).toBeVisible();
  }
  if (route.path === "/assets") {
    const list = page.getByTestId("asset-balance-list");
    await expect(list).toBeVisible();
    await expect(list.locator(":scope > div > div")).toHaveCount(3);
    for (const coin of ["BTC", "ETH", "USDT"]) await expect(list.getByRole("paragraph").filter({ hasText: new RegExp("^"+coin+"$") })).toBeVisible();
    const actions = page.getByTestId("asset-primary-actions");
    await expect(actions).toBeVisible();
    const actionMetrics = await actions.evaluate((element) => {
      const columns = getComputedStyle(element).gridTemplateColumns.split(" ").length;
      const links = Array.from(element.querySelectorAll("a"));
      const labels = links.map((link) => {
        const label = link.querySelector("[data-asset-action-label]");
        const linkRect = link.getBoundingClientRect();
        const gridRect = element.getBoundingClientRect();
        return {
          text: label?.textContent?.trim() ?? "",
          fits: !!label && label.scrollWidth <= label.clientWidth + 1,
          insideGrid: linkRect.left >= gridRect.left - 2 && linkRect.right <= gridRect.right + 2,
        };
      });
      return { columns, labels };
    });
    expect(actionMetrics.columns, "Asset actions must use two columns below 400px and four columns from 400px.").toBe(width < 400 ? 2 : 4);
    expect(actionMetrics.labels.every((label) => label.fits && label.insideGrid), `Asset action labels and hit areas must remain inside the grid without clipping: ${JSON.stringify(actionMetrics.labels)}`).toBe(true);
    await expect(page.getByText(/— USDT \(—%\)/)).toHaveCount(0);
    const style = await list.evaluate((element) => {
      const css = getComputedStyle(element);
      return { borderWidth: css.borderTopWidth, background: css.backgroundColor, shadow: css.boxShadow, radius: css.borderRadius };
    });
    expect(style.borderWidth, "Asset rows must not be wrapped in a visible card border.").toBe("0px");
    expect(style.background, "Asset list must blend into the page background.").toBe("rgba(0, 0, 0, 0)");
    expect(style.shadow, "Asset list must not cast a card shadow.").toBe("none");
    expect(style.radius, "Asset list must not have a card radius.").toBe("0px");
  }
  if (route.path === "/trade/BTCUSDT") {
    await expect(page.getByText(/^(Latest trades|Recent trades)$/i)).toHaveCount(0);
  }
  if (route.path === "/contract" && width >= 1280) {
    const terminal = page.getByTestId("perp-desktop-terminal");
    await expect(terminal, "Desktop perpetual terminal must use the spot-style three-panel workspace.").toBeVisible();
    await expect(page.getByTestId("perp-mobile-workspace")).toBeHidden();
    const panels = terminal.locator(":scope > section");
    await expect(panels).toHaveCount(3);
    const [chartBox, bookBox, entryBox, columns] = await Promise.all([
      panels.nth(0).boundingBox(),
      panels.nth(1).boundingBox(),
      panels.nth(2).boundingBox(),
      terminal.evaluate((element) => getComputedStyle(element).gridTemplateColumns.trim().split(/\s+/).length),
    ]);
    expect(chartBox, "Perpetual chart must have a rendered layout box.").not.toBeNull();
    expect(bookBox, "Perpetual order book must have a rendered layout box.").not.toBeNull();
    expect(entryBox, "Perpetual order entry must have a rendered layout box.").not.toBeNull();
    expect(columns, "Perpetual desktop must keep chart, order book and order entry in three columns.").toBe(3);
    expect(chartBox!.x).toBeLessThan(bookBox!.x);
    expect(bookBox!.x).toBeLessThan(entryBox!.x);
    expect(chartBox!.width).toBeGreaterThan(300);
    expect(bookBox!.width).toBeGreaterThanOrEqual(240);
    expect(entryBox!.width).toBeGreaterThanOrEqual(280);
    const chartCanvas = panels.nth(0).locator("canvas").first();
    await expect.poll(async () => {
      const box = await chartCanvas.boundingBox();
      return box ? box.width * box.height : 0;
    }, { message: "Desktop perpetual chart canvas must have non-zero dimensions." }).toBeGreaterThan(0);
  }

  if (route.path === "/contract" && width < 1280) {
    const workspace = page.getByTestId("perp-mobile-workspace");
    await expect(workspace).toBeVisible();
    const entry = workspace.locator(":scope > div").first();
    const book = workspace.locator(":scope > div").nth(1);
    await expect(entry).toBeVisible();
    await expect(book).toBeVisible();
    const [entryBox, bookBox] = await Promise.all([entry.boundingBox(), book.boundingBox()]);
    expect(entryBox).not.toBeNull();
    expect(bookBox).not.toBeNull();
    const entryShare = entryBox!.width / (entryBox!.width + bookBox!.width);
    expect(Math.abs(entryShare - 0.5), "Perpetual responsive columns must be balanced at approximately 50:50.").toBeLessThanOrEqual(0.015);
    expect(Math.abs(entryBox!.y - bookBox!.y), "Perpetual entry and depth must stay on the same row.").toBeLessThanOrEqual(8);
    expect(Math.abs((entryBox!.y + entryBox!.height) - (bookBox!.y + bookBox!.height)), "Perpetual entry and depth columns must finish at the same bottom edge.").toBeLessThanOrEqual(2);
    if (width >= 600) {
      const workspaceBox = await workspace.boundingBox();
      expect(workspaceBox, "Perpetual tablet workspace must have a layout box.").not.toBeNull();
      expect(workspaceBox!.width, "Perpetual tablet must use available page width, not a 430px phone container.").toBeGreaterThan(width * 0.85);
    }
    await expect(workspace.getByTestId("perp-mobile-leverage")).toBeVisible();
    const chartDrawer = page.locator(".trade-drawer-root");
    await expect(chartDrawer, "Perpetual chart drawer must remain available below 1024px.").toBeVisible();
    if (width >= 600) {
      const drawerBox = await chartDrawer.locator(".trade-drawer-panel").boundingBox();
      expect(drawerBox, "Tablet chart drawer must have a layout box.").not.toBeNull();
      expect(drawerBox!.width, "Tablet chart drawer must use the available page width.").toBeGreaterThan(width * 0.85);
    }
    await chartDrawer.getByRole("button", { name: "Expand chart" }).click();
    await expect(chartDrawer.getByRole("button", { name: "Collapse chart" }).first()).toBeVisible();
    const chartBody = chartDrawer.locator(".trade-drawer-panel > .relative.min-h-0.flex-1");
    await expect(chartBody, "Expanded perpetual chart body must be visible.").toBeVisible();
    await expect.poll(async () => {
      const box = await chartBody.boundingBox();
      return box ? box.width * box.height : 0;
    }, { message: "Expanded perpetual chart container must have non-zero width and height." }).toBeGreaterThan(0);
    const chartCanvas = chartBody.locator("canvas").first();
    await expect.poll(
      () => chartBody.locator("canvas").count(),
      { message: "Perpetual lightweight-charts must mount a canvas inside the expanded drawer." },
    ).toBeGreaterThan(0);
    await expect.poll(async () => {
      const box = await chartCanvas.boundingBox();
      return box ? box.width * box.height : 0;
    }, { message: "Perpetual chart canvas must have non-zero rendered dimensions." }).toBeGreaterThan(0);
    await chartDrawer.getByRole("button", { name: "Collapse chart" }).first().click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText("Order book is temporarily unavailable.", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/^(Latest trades|Recent trades)$/i)).toHaveCount(0);
  }

  if (route.path === "/trade-hub") {
    await expect(page.getByTestId("spot-availability")).toHaveText("Unavailable");
  }
  if (route.path === "/trade/BTCUSDT" && width >= 1280) {
    // Wide desktop uses the dedicated terminal: market rail + chart/orders +
    // order book + order entry. The three trading work areas must all remain
    // independently visible and ordered left-to-right.
    const terminal = page.locator(".spot-terminal--pro");
    const layout = terminal.locator(".term-layout");
    const chartColumn = layout.locator(":scope > .term-col--main");
    const bookColumn = layout.locator(":scope > .term-col--book");
    const entryColumn = layout.locator(":scope > .term-col--entry");
    await expect(terminal).toBeVisible();
    await expect(chartColumn).toBeVisible();
    await expect(bookColumn).toBeVisible();
    await expect(entryColumn).toBeVisible();
    const [layoutBox, chartBox, bookBox, entryBox, columnCount] = await Promise.all([
      layout.boundingBox(),
      chartColumn.boundingBox(),
      bookColumn.boundingBox(),
      entryColumn.boundingBox(),
      layout.evaluate((element) => getComputedStyle(element).gridTemplateColumns.trim().split(/\s+/).length),
    ]);
    expect(layoutBox, "Desktop terminal grid must have a layout box.").not.toBeNull();
    expect(chartBox, "Desktop chart column must have a layout box.").not.toBeNull();
    expect(bookBox, "Desktop order book column must have a layout box.").not.toBeNull();
    expect(entryBox, "Desktop order entry column must have a layout box.").not.toBeNull();
    expect(columnCount, "Desktop terminal must retain its market rail and three trading areas.").toBe(4);
    expect(chartBox!.x).toBeLessThan(bookBox!.x);
    expect(bookBox!.x).toBeLessThan(entryBox!.x);
    expect(chartBox!.width).toBeGreaterThan(300);
    expect(bookBox!.width).toBeGreaterThanOrEqual(240);
    expect(entryBox!.width).toBeGreaterThanOrEqual(280);
  }

  if (route.path === "/trade/BTCUSDT" && width >= 768 && width < 1280) {
    // Tablet compact mode moves the chart to its drawer; no empty chart track
    // may remain ahead of the visible order book and order-entry columns.
    const workspace = page.locator(".exchange-workspace");
    const orderbook = workspace.locator(":scope > .exchange-depth");
    const orderForm = workspace.locator(":scope > .exchange-entry");
    const orders = workspace.locator(":scope > .exchange-orders");
    await expect(orderbook).toBeVisible();
    await expect(orderForm).toBeVisible();
    await expect(orders).toBeVisible();
    const [bookBox, formBox, ordersBox, columns] = await Promise.all([
      orderbook.boundingBox(),
      orderForm.boundingBox(),
      orders.boundingBox(),
      workspace.evaluate((element) => {
        const template = getComputedStyle(element).gridTemplateColumns.trim();
        return template.match(/minmax\([^)]*\)|fit-content\([^)]*\)|\S+/g)?.length ?? 0;
      }),
    ]);
    expect(columns, "Tablet compact workspace must use two columns, not reserve an empty chart track.").toBe(2);
    expect(bookBox).not.toBeNull();
    expect(formBox).not.toBeNull();
    expect(ordersBox).not.toBeNull();
    const bookShare = bookBox!.width / (bookBox!.width + formBox!.width);
    expect(Math.abs(bookShare - 0.5), "Rendered tablet columns must be approximately 50:50.").toBeLessThanOrEqual(0.015);
    expect(formBox!.x + formBox!.width).toBeLessThanOrEqual(bookBox!.x + 2);
    expect(Math.abs(bookBox!.y - formBox!.y)).toBeLessThanOrEqual(8);
    if (width < 1024) await expect(page.locator(".trade-drawer-root")).toBeVisible();
    else await expect(page.locator(".trade-drawer-root")).toHaveCount(0);
    expect(ordersBox!.y).toBeGreaterThanOrEqual(Math.max(bookBox!.y + bookBox!.height, formBox!.y + formBox!.height) - 1);
    const chartTrigger = page.locator("#trade-chart-open");
    await expect(chartTrigger).toBeVisible();
    if (width < 1024) {
      const chartDrawer = page.locator(".trade-drawer-root");
      await expect(chartDrawer, "Spot chart drawer must be visible below 1024px.").toBeVisible();
      await chartDrawer.getByRole("button", { name: "Expand chart" }).click();
      await expect(chartDrawer.getByRole("button", { name: "Collapse chart" }).first()).toBeVisible();
      await chartDrawer.getByRole("button", { name: "Collapse chart" }).first().click();
    } else {
      const bodyOverflowBeforeOpen = await page.locator("body").evaluate((node) => (node as HTMLElement).style.overflow);
      await chartTrigger.click();
      const chartDialog = page.locator(".spot-chart-drawer");
      await expect(chartDialog, "Compact desktop chart trigger must open the chart panel.").toBeVisible();
      const chartSurface = chartDialog.locator(".trade-candles");
      await expect(chartSurface).toBeVisible();
      await expect.poll(async () => {
        const box = await chartSurface.boundingBox();
        return box ? box.width * box.height : 0;
      }, { message: "The opened chart surface must have non-zero width and height." }).toBeGreaterThan(0);
      await expect.poll(
        () => chartSurface.locator("canvas").count(),
        { message: "lightweight-charts must mount its canvas inside the visible chart surface." },
      ).toBeGreaterThan(0);
      const chartCanvas = chartSurface.locator("canvas").first();
      await expect.poll(async () => {
        const box = await chartCanvas.boundingBox();
        return box ? box.width * box.height : 0;
      }, { message: "The chart canvas must have non-zero rendered dimensions." }).toBeGreaterThan(0);
      await chartDialog.getByRole("button", { name: "Close chart" }).click();
      await expect(chartDialog).toHaveCount(0);
      await expect(chartTrigger, "Closing the chart must restore focus to its trigger.").toBeFocused();
      await expect.poll(
        () => page.locator("body").evaluate((node) => (node as HTMLElement).style.overflow),
        { message: "Closing the chart must restore the background scroll lock state." },
      ).toBe(bodyOverflowBeforeOpen);
      // Reopen, then dismiss through the backdrop to cover both close paths.
      await chartTrigger.click();
      await expect(chartDialog).toBeVisible();
      await expect.poll(async () => {
        const box = await chartDialog.locator(".trade-candles").boundingBox();
        return box ? box.width * box.height : 0;
      }).toBeGreaterThan(0);
      await chartDialog.locator(".trade-candles").waitFor({ state: "visible" });
      await page.locator(".spot-chart-overlay").click({ position: { x: 8, y: 8 } });
      await expect(chartDialog).toHaveCount(0);
      await expect(chartTrigger, "Backdrop dismissal must restore focus to the chart trigger.").toBeFocused();
      await expect.poll(
        () => page.locator("body").evaluate((node) => (node as HTMLElement).style.overflow),
      ).toBe(bodyOverflowBeforeOpen);
    }
  }

  if (route.path === "/trade/BTCUSDT" && width < 768) {
    // Phone trading deliberately keeps the order form and order book visible
    // together. The orders panel spans the full row below both columns.
    const workspace = page.locator(".exchange-workspace");
    const orderbook = workspace.locator(":scope > .exchange-depth");
    const orderForm = workspace.locator(":scope > .exchange-entry");
    const orders = workspace.locator(":scope > .exchange-orders");
    await expect(orderForm).toBeVisible();
    await expect(orderbook).toBeVisible();
    await expect(orders).toBeVisible();
    const askRows = orderbook.locator('.spot-book-row[data-side="ask"]');
    const bidRows = orderbook.locator('.spot-book-row[data-side="bid"]');
    await expect(askRows).toHaveCount(2);
    await expect(bidRows).toHaveCount(2);
    // The clickable row carries its visible price in its first price cell.
    // Assert that cell rather than a non-existent row title, so the screenshot
    // gate proves that usable ask and bid prices were actually rendered.
    // Asks are shown best-to-worst in the terminal's visual order, which is
    // the reverse of the fixture payload. Check both levels to guard the
    // fixture while retaining that trader-facing order.
    await expect(askRows.first().locator("span").first()).toHaveAttribute("title", "65002.00");
    await expect(askRows.last().locator("span").first()).toHaveAttribute("title", "65001.00");
    await expect(bidRows.first().locator("span").first()).toHaveAttribute("title", "64999.00");
    await expect(page.locator(".spot-mobile-tabs")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Buy", exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Sell", exact: true }).first()).toBeVisible();

    const sideButtons = orderForm.locator(".spot-entry-head .spot-side button");
    await expect(sideButtons).toHaveCount(2);
    for (const button of await sideButtons.all()) {
      const buttonBox = await button.boundingBox();
      expect(buttonBox?.height ?? 0, "Phone Buy/Sell controls must meet a 44px touch target.").toBeGreaterThanOrEqual(44);
    }
    const formControlFontSizes = await orderForm.locator(".spot-order-type select, input").evaluateAll(
      (elements) => elements.map((element) => Number.parseFloat(getComputedStyle(element).fontSize)),
    );
    expect(
      formControlFontSizes.length ? Math.min(...formControlFontSizes) : 0,
      "Phone order inputs and selects must use at least 16px text to avoid iOS focus zoom.",
    ).toBeGreaterThanOrEqual(16);

    const [workspaceBox, formBox, bookBox, ordersBox] = await Promise.all([
      workspace.boundingBox(),
      orderForm.boundingBox(),
      orderbook.boundingBox(),
      orders.boundingBox(),
    ]);
    expect(workspaceBox, "Phone trading workspace must have a layout box.").not.toBeNull();
    expect(formBox, "Phone order entry must have a layout box.").not.toBeNull();
    expect(bookBox, "Phone order book must have a layout box.").not.toBeNull();
    expect(ordersBox, "Phone orders panel must have a layout box.").not.toBeNull();
    const [bookToolbarBox, precisionBox, precisionSelectBox, viewBox] = await Promise.all([
      orderbook.locator(".spot-book-toolbar--top").boundingBox(),
      orderbook.locator(".spot-book-toolbar--top label").boundingBox(),
      orderbook.locator(".spot-book-toolbar--top select").boundingBox(),
      orderbook.locator(".spot-book-toolbar--top .spot-book-view").boundingBox(),
    ]);
    expect(bookToolbarBox).not.toBeNull();
    expect(precisionBox).not.toBeNull();
    expect(precisionSelectBox).not.toBeNull();
    expect(viewBox).not.toBeNull();
    expect(precisionSelectBox!.width, "Phone depth precision must remain readable.").toBeGreaterThanOrEqual(52);
    expect(precisionBox!.x).toBeGreaterThanOrEqual(bookToolbarBox!.x - 1);
    expect(viewBox!.x + viewBox!.width).toBeLessThanOrEqual(bookToolbarBox!.x + bookToolbarBox!.width + 1);
    expect(precisionBox!.x + precisionBox!.width).toBeLessThanOrEqual(viewBox!.x + 1);
    expect(formBox!.width, "Phone order entry must retain usable width.").toBeGreaterThan(120);
    expect(bookBox!.width, "Phone order book must retain usable width.").toBeGreaterThan(100);
    const formShare = formBox!.width / (formBox!.width + bookBox!.width);
    const expectedFormShare = width < 360 ? 0.55 : 0.5;
    expect(Math.abs(formShare - expectedFormShare), "Rendered phone columns must be balanced, with a narrow-phone allowance.").toBeLessThanOrEqual(0.015);
    expect(formBox!.x + formBox!.width, "Order entry must occupy the left column.").toBeLessThanOrEqual(bookBox!.x + 2);
    expect(Math.abs(formBox!.y - bookBox!.y), "Order entry and order book must share the same row.").toBeLessThanOrEqual(8);
    expect(
      ordersBox!.y,
      "Open orders must sit below both trading columns.",
    ).toBeGreaterThanOrEqual(Math.max(formBox!.y + formBox!.height, bookBox!.y + bookBox!.height) - 1);
    expect(
      ordersBox!.width,
      "Open orders must span the trading workspace.",
    ).toBeGreaterThan(workspaceBox!.width - 16);

    const buySide = sideButtons.nth(0);
    const sellSide = sideButtons.nth(1);
    await buySide.click();
    await expect(buySide).toHaveAttribute("aria-pressed", "true");
    await expect(sellSide).toHaveAttribute("aria-pressed", "false");
    await expect(orderForm.locator(".spot-submit")).toContainText("Buy BTC");
    await sellSide.click();
    await expect(sellSide).toHaveAttribute("aria-pressed", "true");
    await expect(buySide).toHaveAttribute("aria-pressed", "false");
    await expect(orderForm.locator(".spot-submit")).toContainText("Sell BTC");

    const chartTrigger = page.getByRole("button", { name: "Price chart", exact: true });
    const bookTrigger = page.getByRole("button", { name: "Order book", exact: true });
    const chartRegion = page.getByRole("region", { name: "Price chart" });
    const quantity = orderForm.getByRole("textbox", { name: "Quantity · BTC" });
    await quantity.fill("0.015");
    for (let pass = 0; pass < 2; pass++) {
      await chartTrigger.click();
      await expect(chartTrigger).toHaveAttribute("aria-pressed", "true");
      await expect(chartRegion).toBeVisible();
      await expect(chartRegion.locator("canvas").first()).toBeVisible();
      await expect(workspace).toBeHidden();
      await expect(page.locator(".trade-drawer-root")).toHaveCount(0);
      await bookTrigger.click();
      await expect(bookTrigger).toHaveAttribute("aria-pressed", "true");
      await expect(chartRegion).toBeHidden();
      await expect(workspace).toBeVisible();
      await expect(sellSide).toHaveAttribute("aria-pressed", "true");
      await expect(quantity).toHaveValue("0.015");
    }
  }

  await page.evaluate(() => document.fonts.ready);
  const dimensions = await page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(
    dimensions.document,
    route.path + " at " + width + "px has document horizontal overflow: " + JSON.stringify(dimensions),
  ).toBeLessThanOrEqual(width);
  expect(
    dimensions.body,
    route.path + " at " + width + "px has body horizontal overflow: " + JSON.stringify(dimensions),
  ).toBeLessThanOrEqual(width);

  // Inspect rendered geometry as well as scrollWidth: global overflow clipping
  // must not make an element outside the viewport look like a passing layout.
  const boundaryViolations = await page.evaluate(() => {
    const selectors = ["main", "header", "h1", ".trade-top", ".trade-top > *", ".ob-card", ".form-card", ".exchange-workspace", ".exchange-depth", ".exchange-entry", ".trade-chart-drawer", "[data-testid]"];
    const elements = Array.from(new Set(selectors.flatMap((selector) =>
      Array.from(document.querySelectorAll<HTMLElement>(selector)),
    )));
    return elements.flatMap((element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0 || rect.width === 0 || rect.height === 0) return [];
      if (rect.left < -1 || rect.right > window.innerWidth + 1) {
        return [{ selector: element.tagName.toLowerCase() + (element.className && typeof element.className === "string" ? "." + element.className.trim().replace(/\\s+/g, ".") : ""), left: Math.round(rect.left), right: Math.round(rect.right), width: Math.round(rect.width) }];
      }
      return [];
    });
  });
  expect(
    boundaryViolations,
    route.path + " at " + width + "px has visible elements outside the viewport",
  ).toEqual([]);

  const slug = route.path.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "root";
  await page.screenshot({
    path: path.join(output, projectName, slug + "-" + width + ".png"),
    fullPage: true,
    animations: "disabled",
  });
}

for (const route of routes) {
  test("responsive visual QA " + route.path + " at V1.0 widths", async ({ page }) => {
    test.setTimeout(240_000);
    const projectName = test.info().project.name;
    const isMobileProject = projectName === "mobile-chromium";
    const widths = isMobileProject ? mobileWidths : fixedWidths;
    const output = path.resolve(process.cwd(), "test-results/visual-qa");
    fs.mkdirSync(path.join(output, projectName), { recursive: true });
    await installVisualApiMocks(page);
    // Trade screenshots must use a deterministic live-like market fixture;
    // empty visual-only market mocks made the order book look broken.
    if (route.path === "/trade/BTCUSDT") {
      await installInteractiveTradeApiMocks(page);
    }

    if (isMobileProject) {
      const touchPoints = await page.evaluate(() => navigator.maxTouchPoints);
      expect(touchPoints, "The mobile project must retain real touch emulation.").toBeGreaterThan(0);
    }

    for (const width of widths) {
      await assertPageAtWidth(page, route, width, output, projectName);
    }
  });
}


async function installPerpetualDepthFixture(page: Page) {
  const asks = Array.from({ length: 8 }, (_, i) => [
    (65001 + i).toFixed(2),
    (0.2 + i * 0.05).toFixed(2),
  ]);
  const bids = Array.from({ length: 8 }, (_, i) => [
    (64999 - i).toFixed(2),
    (0.25 + i * 0.05).toFixed(2),
  ]);
  await page.route("**/api/depth**", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true,
      source: "perpetual-depth-e2e",
      snapshotTs: Math.floor(Date.now() / 1000),
      providerTs: Math.floor(Date.now() / 1000),
      asks,
      bids,
    }),
  }));
}

test("perpetual desktop depth renders eight levels and hands prices to the order form", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop-chromium", "Desktop perpetual interaction QA.");
  await page.setViewportSize({ width: 1440, height: 900 });
  await installVisualApiMocks(page);
  await installPerpetualDepthFixture(page);
  await page.goto("/contract", { waitUntil: "domcontentloaded" });

  const terminal = page.getByTestId("perp-desktop-terminal");
  await expect(terminal).toBeVisible();
  const book = terminal.getByRole("region", { name: "Reference depth" });
  await expect(book.getByText("Spot reference depth")).toHaveCount(0);
  await expect(book.getByRole("heading")).toHaveCount(0);
  await expect(book.getByText("Spot reference only — not the perpetual execution book.")).toHaveCount(0);
  await expect(book.getByText(/^(Mark price|Index price)$/)).toBeVisible();
  const asks = book.locator('button[aria-label^="Sell "]');
  const bids = book.locator('button[aria-label^="Buy "]');
  await expect(asks).toHaveCount(8);
  await expect(bids).toHaveCount(8);

  const entry = terminal.locator('section[aria-label="Place order"]');
  const price = entry.getByRole("textbox", { name: "Price" });
  const long = entry.locator('button[aria-pressed]').filter({ hasText: "Long" });
  const short = entry.locator('button[aria-pressed]').filter({ hasText: "Short" });

  const askLabel = await asks.first().getAttribute("aria-label");
  const askPrice = askLabel?.replace(/^Sell /, "") ?? "";
  expect(askPrice).toMatch(/^65,00[1-8]\.00$/);
  await asks.first().click();
  await expect(price).toHaveValue(String(Number(askPrice.replaceAll(",", ""))));
  await expect(short).toHaveAttribute("aria-pressed", "true");
  await expect(long).toHaveAttribute("aria-pressed", "false");
  await expect(entry.getByRole("button", { name: "Limit", exact: true })).toHaveAttribute("aria-pressed", "true");

  const bidLabel = await bids.first().getAttribute("aria-label");
  const bidPrice = bidLabel?.replace(/^Buy /, "") ?? "";
  expect(bidPrice).toMatch(/^64,99[2-9]\.00$/);
  await bids.first().click();
  await expect(price).toHaveValue(String(Number(bidPrice.replaceAll(",", ""))));
  await expect(long).toHaveAttribute("aria-pressed", "true");
  await expect(short).toHaveAttribute("aria-pressed", "false");

  const midButton = book.getByRole("button", { name: /65,000\.00(?: USDT)?/ });
  await expect(midButton).toBeVisible();
  await midButton.click();
  await expect(price).toHaveValue("65000");
  await expect(long).toHaveAttribute("aria-pressed", "true");
  // This test intentionally never submits an order.
});

test("perpetual mobile depth remains six levels without changing the compact workspace", async ({ page }) => {
  test.skip(test.info().project.name !== "mobile-chromium", "Mobile perpetual layout regression guard.");
  await page.setViewportSize({ width: 390, height: 844 });
  await installVisualApiMocks(page);
  await installPerpetualDepthFixture(page);
  await page.goto("/contract", { waitUntil: "domcontentloaded" });

  const workspace = page.getByTestId("perp-mobile-workspace");
  await expect(workspace).toBeVisible();
  await expect(workspace.getByText("Spot reference only — not the perpetual execution book.")).toHaveCount(0);
  const asks = workspace.locator('[data-side="ask"]');
  const bids = workspace.locator('[data-side="bid"]');
  await expect(asks).toHaveCount(6);
  await expect(bids).toHaveCount(6);
  await expect(workspace.locator('[data-testid="perp-mobile-leverage"]')).toBeVisible();
  const [entryBox, bookBox] = await Promise.all([
    workspace.locator(":scope > div").first().boundingBox(),
    workspace.locator(":scope > div").nth(1).boundingBox(),
  ]);
  expect(entryBox).not.toBeNull();
  expect(bookBox).not.toBeNull();
  expect(Math.abs(entryBox!.y - bookBox!.y)).toBeLessThanOrEqual(8);
  expect(Math.abs((entryBox!.y + entryBox!.height) - (bookBox!.y + bookBox!.height))).toBeLessThanOrEqual(2);
  // No submit action is invoked; mobile order-entry markup and geometry stay untouched.
});

test("order history cursor pagination works on mobile and desktop", async ({ page }) => {
  await installVisualApiMocks(page);
  const orders = Array.from({ length: 75 }, (_, index) => ({
    order_id: "order-" + String(75 - index).padStart(2, "0"),
    symbol: "BTCUSDT",
    side: "buy",
    type: "limit",
    price: "65000",
    quantity: "0.01",
    status: "filled",
    created_at: new Date(Date.UTC(2026, 10, 26, 0, 0, 0) - index * 1000).toISOString(),
  }));
  await page.route("**/api/orders**", route => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    const pageOrders = cursor === "cursor-50" ? orders.slice(50) : orders.slice(0, 50);
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        orders: pageOrders,
        has_more: cursor !== "cursor-50",
        next_cursor: cursor === "cursor-50" ? null : "cursor-50",
      }),
    });
  });

  await page.goto("/orders", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Orders" })).toBeVisible();
  const firstOrderId = page.viewportSize()!.width < 768 ? page.locator(".md\\:hidden").getByText("order-75", { exact: true }) : page.locator("tbody").getByText("order-75", { exact: true });
  await expect(firstOrderId).toBeVisible();
  const nextPageOrderId = page.viewportSize()!.width < 768 ? page.locator(".md\\:hidden").getByText("order-25", { exact: true }) : page.locator("tbody").getByText("order-25", { exact: true });
  await expect(nextPageOrderId).toHaveCount(0);
  await page.getByRole("button", { name: /Show more/ }).click();
  await expect(nextPageOrderId).toBeVisible();
  const lastOrderId = page.viewportSize()!.width < 768 ? page.locator(".md\\:hidden").getByText("order-01", { exact: true }) : page.locator("tbody").getByText("order-01", { exact: true });
  await expect(lastOrderId).toBeVisible();
  await expect(page.getByRole("button", { name: /Show more/ })).toHaveCount(0);
});

test("account and home navigation preserve safe return destinations", async ({ page }) => {
  test.skip(test.info().project.name !== "mobile-chromium", "Navigation handoff QA runs once in the mobile touch project.");
  await page.setViewportSize({ width: 390, height: 844 });
  await installVisualApiMocks(page);

  await page.goto("/me", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "My account" })).toBeVisible();

  await page.locator('a[href="/orders"]').click();
  await expect(page.getByRole("heading", { name: "Orders" })).toBeVisible();
  await page.locator('button[aria-label="Back"]').click();
  await expect(page).toHaveURL(/\/me$/);

  await page.goto("/orders", { waitUntil: "domcontentloaded" });
  await page.locator('button[aria-label="Back"]').click();
  await expect(page).toHaveURL(/\/home$/);

  await page.goto("/me", { waitUntil: "domcontentloaded" });
  await page.locator('a[href="/address-book"]').click();
  await expect(page.getByRole("heading", { name: "Address book" })).toBeVisible();
  await page.locator('a[aria-label="Back"]').click();
  await expect(page).toHaveURL(/\/me$/);

  await page.locator('a[href="/rewards"]').click();
  await expect(page.getByRole("heading", { name: "Rewards & referrals" })).toBeVisible();
  await page.locator('a[aria-label="Back"]').click();
  await expect(page).toHaveURL(/\/me$/);

  await page.getByRole("main").getByRole("link", { name: "Support" }).click();
  await expect(page.getByRole("heading", { name: "Customer support" })).toBeVisible();
  await page.locator('button[aria-label="Back"]').click();
  await expect(page).toHaveURL(/\/me$/);

  await page.goto("/home", { waitUntil: "domcontentloaded" });
  await page.locator('a[href="/rewards"]').click();
  await expect(page.getByRole("heading", { name: "Rewards & referrals" })).toBeVisible();
  await page.locator('a[aria-label="Back"]').click();
  await expect(page).toHaveURL(/\/home$/);

  await page.getByRole("region", { name: "Quick access" }).locator('a[href="/earn"]').click();
  await expect(page.getByRole("heading", { name: "Earn" })).toBeVisible();
  await page.locator('a[aria-label="Back"]').click();
  await expect(page).toHaveURL(/\/home$/);
});

test("independent deposit, withdrawal, and conversion workflows render usable states", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await installVisualApiMocks(page);

  // Asset actions are independent first-level destinations; there is no
  // intermediate combined Funds page.
  await page.goto("/assets", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("link", { name: "Deposit", exact: true })).toHaveAttribute("href", "/deposit");
  await expect(page.getByRole("link", { name: "Withdraw", exact: true })).toHaveAttribute("href", "/withdraw");
  await expect(page.getByRole("link", { name: "Convert", exact: true })).toHaveAttribute("href", "/convert");

  await page.getByRole("link", { name: "Deposit", exact: true }).click();
  await expect(page).toHaveURL(/\/deposit$/);
  await expect(page.getByRole("heading", { name: "Deposit", exact: true })).toBeVisible();
  await expect(page.getByLabel("Asset")).toHaveValue("USDT");
  await expect(page.getByLabel("Network")).toHaveValue("TRC20");
  await expect(page.getByText("TQ9xE2EVisualFixtureAddress000000000000")).toBeVisible();
  const copyButton = page.getByRole("button", { name: "Copy address" });
  await expect(copyButton).toBeEnabled();
  await copyButton.click();
  await expect(page.getByRole("status").filter({ hasText: "Deposit address copied." })).toBeVisible();

  await page.getByRole("link", { name: "Back" }).click();
  await expect(page).toHaveURL(/\/assets$/);
  await page.getByRole("link", { name: "Withdraw", exact: true }).click();
  await expect(page).toHaveURL(/\/withdraw$/);
  await expect(page.getByRole("heading", { name: "Withdraw", exact: true })).toBeVisible();
  await expect(page.getByLabel("Asset")).toHaveValue("USDT");
  const addressTrigger = page.getByRole("button").filter({ hasText: "USDT · TRC20" }).first();
  await expect(addressTrigger).toBeVisible();
  await addressTrigger.click();
  const addressOptions = page.getByRole("group", { name: "Withdrawal address" });
  await expect(addressOptions).toBeVisible();
  await expect(addressOptions.getByText("TQ9xE2EVisualFixtureAddress111111111111")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await addressOptions.getByRole("button").filter({ hasText: "TQ9xE2EVisualFixtureAddress111111111111" }).click();
  await expect(addressOptions).toHaveCount(0);
  await expect(page.getByRole("button").filter({ hasText: "TQ9xE2EVisualFixtureAddress111111111111" }).first()).toBeVisible();
  await expect(page.getByText("Available", { exact: true })).toBeVisible();
  await expect(page.getByText("Withdrawal fee", { exact: true })).toBeVisible();
  const amount = page.getByLabel(/Amount/);
  await amount.fill("10");
  await expect(page.getByText("9 USDT", { exact: true })).toBeVisible();
  await page.getByLabel("Fund password").fill("visual-only-password");
  await expect(page.getByRole("button", { name: "Submit withdrawal" })).toBeVisible();
  // The visual fixture must never submit a financial operation.

  await page.getByRole("link", { name: "Back" }).click();
  await expect(page).toHaveURL(/\/assets$/);
  await page.getByRole("link", { name: "Convert", exact: true }).click();
  await expect(page).toHaveURL(/\/convert$/);
  await expect(page.getByRole("heading", { name: "Convert", exact: true })).toBeVisible();
  await expect(page.getByLabel("From")).toBeVisible();
  await expect(page.getByLabel("To")).toBeVisible();
  await expect(page.getByRole("button", { name: "Swap assets" })).toBeVisible();
});



test("withdrawal history shortcut brings the record list into view without submitting @routing", async ({ page }) => {
  if (test.info().project.name === "mobile-chromium") await page.setViewportSize({ width: 320, height: 640 });
  await installVisualApiMocks(page);
  const writes: string[] = [];
  await page.route("**/api/withdraw", route => {
    writes.push(route.request().method());
    return route.abort();
  });

  await page.goto("/withdraw");
  const shortcut = page.getByRole("link", { name: "Withdrawal history", exact: true });
  const title = page.getByRole("heading", { name: "Withdraw", exact: true });
  await expect(title).toBeInViewport();
  await expect(shortcut).toBeInViewport();
  expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const amount = page.getByLabel(/Amount/);
  await amount.fill("10");
  await shortcut.press("Enter");

  const history = page.getByRole("region", { name: "Withdrawal history" });
  const heading = history.getByRole("heading", { name: "Withdrawal history" });
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport({ ratio: 1 });
  await expect(history.getByText("No withdrawal history yet.", { exact: true })).toBeVisible();
  await expect(amount).toHaveCount(0);
  await expect(page).toHaveURL(/\/withdraw\/history$/);
  expect(writes).toEqual([]);
});

test("withdrawal history distinguishes an unavailable request from a successful empty list @routing", async ({ page }) => {
  await page.clock.install();
  await installVisualApiMocks(page);
  let available = false;
  await page.route("**/api/withdrawal/history", route => available
    ? route.fulfill({ json: { ok: true, withdrawals: [], has_more: false, next_cursor: null } })
    : route.fulfill({ status: 503, json: { ok: false } }));

  await page.goto("/withdraw/history");
  const history = page.getByRole("region", { name: "Withdrawal history" });
  const empty = history.getByText("No withdrawal history yet.", { exact: true });
  const error = history.getByRole("alert");
  await expect(error).toHaveText("Withdrawal history is temporarily unavailable.");
  await expect(empty).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Withdrawal history", exact: true })).toBeEnabled();

  available = true;
  await page.clock.fastForward(5000);
  await expect(empty).toBeVisible();
  await expect(error).toHaveCount(0);
});

test("withdrawal history keeps unmatched filters open to older pages @routing", async ({ page }) => {
  await installVisualApiMocks(page);
  await page.route(/\/api\/withdrawal\/history(?:\?|$)/, route => {
    const next = new URL(route.request().url()).searchParams.has("cursor");
    return route.fulfill({ json: { ok: true, withdrawals: [{
      id: next ? "test-history-completed" : "test-history-pending",
      coin: "USDT", network: "TRC20", amount: next ? "20" : "10", fee: "1",
      status: next ? "completed" : "pending",
    }], has_more: !next, next_cursor: next ? null : "test-cursor" } });
  });
  await page.goto("/withdraw/history");
  const history = page.getByRole("region", { name: "Withdrawal history" });
  await history.getByRole("combobox").selectOption("completed");
  await expect(history.getByText("No withdrawal history yet.", { exact: true })).toHaveCount(0);
  await history.getByRole("button", { name: "Load more" }).click();
  await expect(history.getByText("20 USDT", { exact: true })).toBeVisible();
  await expect(history.getByText("10 USDT", { exact: true })).toHaveCount(0);
});

test("withdrawal asset switch refreshes network, saved addresses, balance and fee", async ({ page }) => {
  test.skip(test.info().project.name !== "mobile-chromium", "Focused withdrawal selector regression runs in the mobile project.");
  await page.setViewportSize({ width: 390, height: 844 });
  await installVisualApiMocks(page);
  await page.route("**/api/account", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      ok: true, uid: "withdraw-asset-switch-user", username: "withdraw_user",
      balances: {
        USDT: { free: "100", frozen: "0" },
        USDC: { free: "250", frozen: "0" },
      },
      unpriced_assets: [], kyc: { status: "not_submitted" }, has_login_password: true,
    }),
  }));
  await page.route("**/api/addresses", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, addresses: [
      { id: "usdt-address-1", type: "crypto", coin: "USDT", network: "TRC20", address: "USDT_TRON_ADDRESS_FIXTURE", blocked: false, unbound: false },
      { id: "usdc-address-1", type: "crypto", coin: "USDC", network: "ERC20", address: "USDC_ETH_ADDRESS_FIXTURE", blocked: false, unbound: false },
    ] }),
  }));
  await page.goto("/withdraw", { waitUntil: "domcontentloaded" });
  const asset = page.getByLabel("Asset");
  await expect(asset).toHaveValue("USDT");
  await page.getByLabel(/Amount/).fill("10");
  await expect(page.getByText("9 USDT", { exact: true })).toBeVisible();

  await asset.selectOption("USDC");
  await expect(asset).toHaveValue("USDC");
  await expect(page.getByLabel(/Amount/)).toHaveValue("");
  // Network is bound to the selected saved address, not a separate dropdown.
  // USDC withdrawals settle against the USDT balance.
  await expect(page.getByText("100 USDT", { exact: true })).toBeVisible();
  await expect(page.getByText("USDT_TRON_ADDRESS_FIXTURE", { exact: true })).toHaveCount(0);

  const addressTrigger = page.getByRole("button").filter({ hasText: "USDC · ERC20" }).first();
  await expect(addressTrigger).toBeVisible();
  await addressTrigger.click();
  const options = page.getByRole("group", { name: "Withdrawal address" });
  await expect(options).toBeVisible();
  await expect(options.getByText("USDC_ETH_ADDRESS_FIXTURE", { exact: true })).toBeVisible();
  await expect(options.getByText("USDT_TRON_ADDRESS_FIXTURE", { exact: true })).toHaveCount(0);
  await options.getByRole("button").filter({ hasText: "USDC_ETH_ADDRESS_FIXTURE" }).click();
  await page.getByLabel(/Amount/).fill("10");
  await expect(page.getByText("9 USDC", { exact: true })).toBeVisible();
  await expect(page.getByText("Withdrawal fee", { exact: true })).toBeVisible();
  // This test deliberately stops before submission; no financial operation is sent.
});

test("@routing ambiguous withdrawal resolves by exact read-only lookup without resubmitting", async ({ page }) => {
  await installVisualApiMocks(page);
  const storageKey = "btcbox.withdraw.pending.v1.visual-qa-user";
  const fixtureAddress = "TQ9xE2EVisualFixtureAddress000000000000";
  let requestId: string | undefined;
  let posts = 0;
  let checks = 0;
  let recorded = false;
  await page.route("**/api/withdraw", async route => {
    posts++;
    expect(route.request().method()).toBe("POST");
    requestId = route.request().postDataJSON().request_id;
    await route.abort("failed");
  });
  await page.route("**/api/withdrawal/status?*", async route => {
    checks++;
    expect(route.request().method()).toBe("GET");
    expect(new URL(route.request().url()).searchParams.get("request_id")).toBe(requestId);
    await route.fulfill({ json: recorded
      ? { ok: true, found: true, withdrawal: { request_id: requestId, withdrawal_id: "fixture-row", coin: "USDT", network: "TRC20", status: "pending" } }
      : { ok: true, found: false, request_id: requestId }
    });
  });
  await page.goto("/withdraw");
  await expect(page.getByText(fixtureAddress, { exact: true })).toBeVisible();
  await page.getByLabel(/Amount/).fill("10");
  await page.getByLabel("Fund password").fill("fixture-not-a-real-password");
  await page.getByRole("button", { name: "Submit withdrawal", exact: true }).click();
  await expect.poll(() => checks).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Retry same request", exact: true })).toBeVisible();
  await expect(page.getByLabel(/Amount/)).toBeDisabled();
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key) || "{}").request_id, storageKey)).toBe(requestId);
  recorded = true;
  await expect(page.getByText("This withdrawal request was already received and confirmed.", { exact: true })).toBeVisible();
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).toBeNull();
  await expect(page.getByLabel("Fund password")).toHaveValue("");
  expect(posts).toBe(1);
});

test("@routing withdrawal retry unlocks an explicitly rejected stale fee quote", async ({ page }) => {
  await installVisualApiMocks(page);
  const key = "btcbox.withdraw.pending.v1.visual-qa-user";
  const ids: string[] = [];
  const fees: string[] = [];
  let displayedFee = "1";
  await page.route("**/api/withdrawal/config", route => route.fulfill({ json: {
    ok: true, actions_enabled: true, fees: { USDT: displayedFee }, allowed_networks: { USDT: ["TRC20"] }, usdc_usdt_rate: "1",
  } }));
  await page.route("**/api/withdrawal/status?*", route => route.fulfill({ status: 503, json: { ok: false } }));
  await page.route("**/api/withdraw", async route => {
    const payload = route.request().postDataJSON();
    ids.push(payload.request_id);
    fees.push(payload.expected_fee);
    if (ids.length === 1) {
      await route.abort("failed");
      return;
    }
    if (ids.length === 2) {
      await route.fulfill({ status: 409, json: { ok: false, code: "FINANCIAL_RPC_FAILED" } });
      return;
    }
    displayedFee = "2";
    await route.fulfill({ status: 409, json: { ok: false, code: "WITHDRAWAL_FEE_CHANGED" } });
  });
  await page.goto("/withdraw");
  await page.getByLabel(/Amount/).fill("10");
  await page.getByLabel("Fund password").fill("fixture-not-a-real-password");
  await page.getByRole("button", { name: "Submit withdrawal", exact: true }).click();
  const retry = page.getByRole("button", { name: "Retry same request", exact: true });
  await retry.click();
  await expect.poll(() => ids.length).toBe(2);
  await expect(retry).toBeEnabled();
  expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k) || "{}").request_id, key)).toBe(ids[0]);
  await retry.click();
  await expect(page.getByRole("alert")).toHaveText("The withdrawal fee has changed. Review the updated fee and submit again.");
  await expect(page.getByText("8 USDT", { exact: true })).toBeVisible();
  await expect(page.getByLabel(/Amount/)).toBeEnabled();
  expect(await page.evaluate(k => localStorage.getItem(k), key)).toBeNull();
  expect(ids).toEqual([ids[0], ids[0], ids[0]]);
  expect(fees).toEqual(["1", "1", "1"]);
});

test("@routing bank withdrawal retains its saved request until a matching record returns", async ({ page }) => {
  await installVisualApiMocks(page);
  const key = "btcbox.withdraw.bank.pending.v1.visual-qa-user";
  const id = "fixture-bank-withdrawal-id";
  const bankId = "fixture-bank-address";
  await page.addInitScript(({ key, id, bankId }) => {
    localStorage.setItem(key, JSON.stringify({ version: 1, request_id: id, bank_address_id: bankId, amount: "10", created_at: Date.now() }));
  }, { key, id, bankId });
  await page.route("**/api/addresses", route => route.fulfill({ json: {
    ok: true, addresses: [{ id: bankId, type: "bank", bank_name: "Fixture Bank", account_holder: "Fixture Holder", account_number: "0000" }],
  } }));
  let exactMatch = false;
  let reads = 0;
  let writes = 0;
  await page.route("**/api/withdraw/bank", async route => { writes++; await route.abort("failed"); });
  await page.route("**/api/withdrawal/status?*", async route => {
    reads++;
    expect(route.request().method()).toBe("GET");
    expect(new URL(route.request().url()).searchParams.get("request_id")).toBe(id);
    await route.fulfill({ json: { ok: true, found: true, withdrawal: {
      request_id: exactMatch ? id : "another-request-id-must-not-confirm",
      withdrawal_id: "fixture-bank-row", coin: "USDT", network: "BANK", status: "pending",
    } } });
  });
  await page.goto("/withdraw/bank");
  await expect.poll(() => reads).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Retry same request", exact: true })).toBeVisible();
  expect(await page.evaluate(k => JSON.parse(localStorage.getItem(k) || "{}").request_id, key)).toBe(id);
  exactMatch = true;
  await expect(page.getByText("This bank withdrawal request was already received and confirmed.", { exact: true })).toBeVisible();
  expect(await page.evaluate(k => localStorage.getItem(k), key)).toBeNull();
  expect(writes).toBe(0);
});

test("assets list can scroll its final row fully above the fixed mobile navigation", async ({ page }) => {
  test.skip(test.info().project.name !== "mobile-chromium", "Bottom-navigation clearance runs in the mobile project.");
  await page.setViewportSize({ width: 390, height: 844 });
  await installVisualApiMocks(page);
  const symbols = ["BTC", "ETH", "USDT", "USDC", "SOL", "BNB", "XRP", "ADA", "AVAX", "LINK", "DOT", "TRX", "LTC", "BCH", "NEAR"];
  const balances = Object.fromEntries(symbols.map((symbol, index) => [
    symbol,
    { free: String(index + 1), frozen: "0", usdt: String((index + 1) * 100), valuation_available: true },
  ]));
  await page.route("**/api/account", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      ok: true, uid: "asset-bottom-scroll-user", username: "asset_scroll_user",
      balances, totalUsdt: "12000", valuation_complete: true, unpriced_assets: [],
      kyc: { status: "not_submitted" }, has_login_password: true,
    }),
  }));
  await page.goto("/assets", { waitUntil: "domcontentloaded" });
  const list = page.getByTestId("asset-balance-list");
  const rows = list.locator(":scope > div > div");
  await expect(rows).toHaveCount(symbols.length);
  await rows.last().scrollIntoViewIfNeeded();
  // Scroll the main content only far enough to clear the fixed navigation.
  // Do not jump to the document's absolute end: the site footer follows the
  // asset list, so that would scroll the final asset row back above the viewport.
  await page.evaluate(() => {
    const main = document.querySelector("main");
    const row = document.querySelector('[data-testid="asset-balance-list"] > div > div:last-child');
    const nav = document.querySelector(".bf-bottom-nav");
    if (!main || !row || !nav) return;
    const rowBox = row.getBoundingClientRect();
    const navBox = nav.getBoundingClientRect();
    const clearance = rowBox.bottom - navBox.top + 8;
    if (clearance > 0) main.scrollTop += clearance;
  });
  const clearanceMetrics = await page.evaluate(() => {
    const row = document.querySelector('[data-testid="asset-balance-list"] > div > div:last-child');
    const nav = document.querySelector(".bf-bottom-nav");
    const main = document.querySelector("main");
    const list = document.querySelector('[data-testid="asset-balance-list"]');
    if (!row || !nav || !main || !list) return { visible: false, reason: "missing layout element" };
    const rowBox = row.getBoundingClientRect();
    const navBox = nav.getBoundingClientRect();
    return {
      visible: rowBox.bottom <= navBox.top - 4 && rowBox.top >= 0,
      row: { top: Math.round(rowBox.top), bottom: Math.round(rowBox.bottom), height: Math.round(rowBox.height) },
      nav: { top: Math.round(navBox.top), bottom: Math.round(navBox.bottom), height: Math.round(navBox.height) },
      main: { top: Math.round(main.getBoundingClientRect().top), bottom: Math.round(main.getBoundingClientRect().bottom), scrollTop: Math.round(main.scrollTop), scrollHeight: main.scrollHeight, clientHeight: main.clientHeight, maxScrollTop: main.scrollHeight - main.clientHeight },
      list: { bottom: Math.round(list.getBoundingClientRect().bottom), scrollHeight: list.scrollHeight, clientHeight: list.clientHeight },
    };
  });
  expect(clearanceMetrics.visible, `Last asset row must clear fixed navigation: ${JSON.stringify(clearanceMetrics)}`).toBe(true);
  await expect(rows.last()).toBeVisible();
  await expect(page.locator(".bf-bottom-nav")).toBeVisible();
  await page.screenshot({ path: path.resolve(process.cwd(), "test-results/visual-qa/assets-bottom-scroll-390.png"), fullPage: false });
});

test("trade interaction QA mobile spot market selection and order-book handoff", async ({ page }) => {
  test.skip(test.info().project.name !== "mobile-chromium", "Trade interaction QA runs in the mobile touch project.");
  await page.setViewportSize({ width: 390, height: 844 });
  await installVisualApiMocks(page);
  await installInteractiveTradeApiMocks(page);
  await page.goto("/trade/BTCUSDT", { waitUntil: "domcontentloaded" });

  const askRow = page.locator('.exchange-depth .spot-book-row[data-side="ask"]').last();
  const bidRow = page.locator('.exchange-depth .spot-book-row[data-side="bid"]').first();
  await expect(askRow).toBeVisible();
  await expect(bidRow).toBeVisible();
  const priceInput = page.getByRole("textbox", { name: "Limit price (USDT)" });
  const buySide = page.locator(".spot-entry-head .spot-side button").nth(0);
  const sellSide = page.locator(".spot-entry-head .spot-side button").nth(1);

  const askPrice = await askRow.locator("span").first().getAttribute("title");
  const selectedAskPrice = askPrice ?? "";
  expect(selectedAskPrice).toMatch(/^6500[12]\.00$/);
  await askRow.click();
  await expect(priceInput).toHaveValue(selectedAskPrice);
  await expect(buySide).toHaveAttribute("aria-pressed", "true");
  await expect(sellSide).toHaveAttribute("aria-pressed", "false");

  const bidPrice = await bidRow.locator("span").first().getAttribute("title");
  const selectedBidPrice = bidPrice ?? "";
  expect(selectedBidPrice).toMatch(/^6499[89]\.00$/);
  await bidRow.click();
  await expect(priceInput).toHaveValue(selectedBidPrice);
  await expect(sellSide).toHaveAttribute("aria-pressed", "true");
  await expect(buySide).toHaveAttribute("aria-pressed", "false");

  await page.getByRole("button", { name: "Select market" }).click();
  const dialog = page.getByRole("dialog", { name: "Select market" });
  const options = dialog.locator(".term-pair-option");
  await expect(options).toHaveCount(3);
  await expect(options.nth(0)).toContainText("BTC/USDT");
  await expect(options.nth(1)).toContainText("ETH/USDT");
  await expect(options.nth(2)).toContainText("SOL/USDT");
  const listedPrices = await options.locator(".term-pair-option__price").allTextContents();
  expect(new Set(listedPrices).size, "Each market option must show its own ticker price, not the active pair price.").toBe(3);
  await expect(options.first().locator(".term-pair-option__volume")).toContainText("USDT");

  const solOption = options.filter({ hasText: "SOL/USDT" });
  const solFavorite = solOption.locator(".term-pair-option__favorite");
  await solFavorite.click();
  await expect(solFavorite).toHaveAttribute("aria-pressed", "true");
  await dialog.getByRole("tab", { name: "Favorites" }).click();
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText("SOL/USDT");
  await dialog.getByRole("tab", { name: "All" }).click();
  await expect(options).toHaveCount(3);

  const search = dialog.getByRole("searchbox", { name: "Search BTCBOX" });
  await search.fill("ETH");
  await expect(options).toHaveCount(1);
  await expect(options.first()).toContainText("ETH/USDT");
  await search.fill("");
  await options.filter({ hasText: "SOL/USDT" }).locator(".term-pair-option__select").click();
  await expect(page).toHaveURL(/\/trade\/SOLUSDT$/);
});

test("trade interaction QA desktop order-book side and price handoff", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop-chromium", "Desktop order-book interaction QA runs in desktop Chromium.");
  await page.setViewportSize({ width: 1366, height: 900 });
  await installVisualApiMocks(page);
  await installInteractiveTradeApiMocks(page);
  await page.goto("/trade/BTCUSDT", { waitUntil: "domcontentloaded" });

  const askRow = page.locator('.term-col--book .spot-book-row[data-side="ask"]').last();
  const bidRow = page.locator('.term-col--book .spot-book-row[data-side="bid"]').first();
  await expect(askRow).toBeVisible();
  await expect(bidRow).toBeVisible();
  const priceInput = page.getByRole("textbox", { name: "Limit price (USDT)" });
  const sideTabs = page.locator('.term-form [role="tab"]');
  const buyTab = sideTabs.nth(0);
  const sellTab = sideTabs.nth(1);

  const askPrice = (await askRow.getAttribute("title") ?? "").split(" · ")[0];
  expect(askPrice).toMatch(/^6500[12]\.00$/);
  await askRow.click();
  await expect(priceInput).toHaveValue(String(Number(askPrice)));
  // A market refresh runs every five seconds. The selected book price must remain manual.
  await page.waitForTimeout(5500);
  await expect(priceInput).toHaveValue(String(Number(askPrice)));
  await expect(buyTab).toHaveAttribute("aria-selected", "true");
  await expect(sellTab).toHaveAttribute("aria-selected", "false");

  const bidPrice = (await bidRow.getAttribute("title") ?? "").split(" · ")[0];
  expect(bidPrice).toMatch(/^6499[89]\.00$/);
  await bidRow.click();
  await expect(priceInput).toHaveValue(String(Number(bidPrice)));
  await expect(sellTab).toHaveAttribute("aria-selected", "true");
  await expect(buyTab).toHaveAttribute("aria-selected", "false");
});

// Dense width sampling checks that layouts transition continuously rather than
// passing only at the seven required snapshot widths. These are desktop-browser
// viewport sweeps; independent touch-device coverage is provided above.
for (const route of routes.filter((item) => [
  "/home", "/markets", "/trade/BTCUSDT", "/trade-hub", "/assets", "/deposit", "/withdraw", "/convert", "/contract",
].includes(item.path))) {
  test("continuous responsive sweep " + route.path, async ({ page }) => {
    test.setTimeout(300_000);
    test.skip(test.info().project.name !== "desktop-chromium", "Dense width sweep runs in desktop Chromium.");
    const output = path.resolve(process.cwd(), "test-results/visual-qa");
    fs.mkdirSync(path.join(output, "continuous"), { recursive: true });
    await installVisualApiMocks(page);
    // The continuous spot sweep also opens the compact chart at 1024–1279px;
    // provide verified candles there instead of the empty visual-only fixture.
    if (route.path === "/trade/BTCUSDT") {
      await installInteractiveTradeApiMocks(page);
    }
    for (const width of continuityWidths) {
      await assertPageAtWidth(page, route, width, output, "continuous");
    }
  });
}

test("My account jumps to withdrawal history after the authenticated page loads @routing", async ({ page }) => {
  await installVisualApiMocks(page);
  const writes:string[]=[];
  page.on("request",request=>{
    if(new URL(request.url()).pathname.startsWith("/api/")&&request.method()!=="GET")writes.push(request.url());
  });
  await page.goto("/me");
  const entry=page.getByRole("main").getByRole("link",{name:"Withdrawal history",exact:true});
  await expect(entry).toHaveAttribute("href","/withdraw/history");
  await entry.click();
  await expect(page).toHaveURL(/\/withdraw\/history$/);
  const heading=page.locator("#withdrawal-history-title");
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport({ratio:1});
  expect(writes).toEqual([]);
});

test("withdraw routes isolate crypto, bank, and records without sending funds @routing", async ({ page }, info) => {
  if (info.project.name === "mobile-chromium") await page.setViewportSize({ width: 320, height: 700 });
  await installVisualApiMocks(page);
  await page.route("**/api/addresses", route => route.fulfill({ json: { ok: true, addresses: [
    { id:"crypto-fixture", type:"crypto", coin:"USDT", network:"TRC20", address:"CRYPTO-TEST-ONLY" },
    { id:"bank-fixture", type:"bank", bank_name:"Local Fake Bank", account_holder:"Example", account_number:"1234" },
  ] } }));
  const writes:string[]=[];
  let formReads=0;
  page.on("request",request=>{
    const path=new URL(request.url()).pathname;
    if(path.startsWith("/api/")&&request.method()!=="GET")writes.push(path);
    if(path==="/api/addresses"||path==="/api/withdrawal/config")formReads++;
  });
  await page.goto("/withdraw");
  const nav=page.getByRole("navigation",{name:"Withdraw",exact:true});
  const bank=page.getByRole("combobox",{name:"Bank account",exact:true});
  const asset=page.getByRole("combobox",{name:"Asset",exact:true});
  const history=page.getByRole("region",{name:"Withdrawal history",exact:true});
  await expect(nav.getByRole("link",{name:"Crypto withdrawal"})).toHaveAttribute("aria-current","page");
  await expect(asset).toBeVisible();
  await expect(bank).toHaveCount(0);
  await expect(history).toHaveCount(0);
  await nav.getByRole("link",{name:"Bank withdrawal",exact:true}).click();
  await expect(page).toHaveURL(/\/withdraw\/bank$/);
  await expect(bank).toBeVisible();
  await expect(asset).toHaveCount(0);
  await expect(history).toHaveCount(0);
  const beforeHistory=formReads;
  await nav.getByRole("link",{name:"Withdrawal history",exact:true}).click();
  await expect(history).toBeVisible();
  await expect(asset).toHaveCount(0);
  await expect(bank).toHaveCount(0);
  await expect(page.getByLabel("Fund password",{exact:true})).toHaveCount(0);
  expect(formReads).toBe(beforeHistory);
  await page.goto("/withdraw#withdrawal-history");
  await expect(page).toHaveURL(/\/withdraw\/history$/);
  await expect(history).toBeVisible();
  expect(formReads).toBe(beforeHistory);
  expect(writes).toEqual([]);
});

test("connected customer journey keeps context from Markets to accounts and help", async ({page},info) => {
  const phone=info.project.name==="mobile-chromium";
  const width=phone?390:1440;
  await page.setViewportSize({width,height:phone?750:900});
  await installVisualApiMocks(page);
  await page.route("**/api/market",route=>{
    const ts=Math.floor(Date.now()/1000);
    return route.fulfill({json:{ok:true,markets:[
      {sym:"BTC",price:65150,chg:1,high:66000,low:64000,vol:"500000",source:"provider"},
      {sym:"ETH",price:3204,chg:-.8,high:3400,low:3100,vol:"300000",source:"provider"},
    ],data:{BTC:{ts,source:"provider"},ETH:{ts,source:"provider"}}}});
  });
  await page.route("**/api/support/faq",route=>route.fulfill({json:{ok:true,entries:[{id:"journey-faq",question:"Where is my withdrawal record?",answer:"Find it in Withdrawal history.",order:1}]}}));
  await page.route("**/api/support/messages",route=>route.fulfill({json:{ok:true,messages:[{id:"journey-reply",from:"admin",content:"Synthetic conversation",time:"2026-11-03T00:00:00Z"}]}}));
  const mutations:string[]=[];
  page.on("request",request=>{
    const path=new URL(request.url()).pathname;
    if(path.startsWith("/api/")&&request.method()!=="GET")mutations.push(path);
  });
  const checkWidth=async()=>expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  const visibleLink=(name:string)=>page.getByRole("link",{name,exact:true}).filter({visible:true}).first();
  const main=page.getByRole("main");
  await page.goto("/home");
  const nav=phone?page.getByRole("navigation",{name:"Primary navigation"}):page.getByRole("banner");
  await nav.getByRole("link",{name:"Markets",exact:true}).click();
  const search=main.getByRole("searchbox",{name:"Search symbol"});
  await search.fill("ETH/USDT");
  const market=page.getByTestId(phone?"mobile-market-list":"desktop-market-table");
  await expect(market.getByText("3,204.00",{exact:true})).toBeVisible();
  await checkWidth();
  await page.getByRole("banner").getByRole("link",{name:"Support",exact:true}).click();
  await expect(main.getByRole("log",{name:"Your conversation"}).getByText("Synthetic conversation")).toBeVisible();
  await main.getByRole("link",{name:"Frequently asked questions",exact:true}).click();
  await expect(main.getByRole("log",{name:"Your conversation"})).toHaveCount(0);
  await main.getByRole("button",{name:"Where is my withdrawal record?"}).click();
  await expect(main.getByText("Find it in Withdrawal history.")).toBeVisible();
  await main.getByRole("link",{name:"Trust centre",exact:true}).click();
  await page.getByRole("link",{name:"Back",exact:true}).click();
  await expect(page).toHaveURL(/\/support\/help$/);
  await main.getByRole("link",{name:"Back",exact:true}).click();
  await main.getByRole("button",{name:"Back",exact:true}).click();
  await expect(page).toHaveURL(/\/markets\?q=/);
  await expect(search).toHaveValue("ETH/USDT");
  await market.locator('a[href="/trade/ETHUSDT"]').first().click();
  await expect(page).toHaveURL(/\/trade\/ETHUSDT$/);
  await visibleLink("Assets").click();
  const total=main.getByRole("region",{name:"Estimated total value"});
  await expect(total.getByText("15,525",{exact:true})).toBeVisible();
  const hide=total.getByRole("button",{name:"Toggle balance visibility"});
  await hide.click();
  await total.getByRole("link",{name:"Withdraw",exact:true}).click();
  const tabs=main.getByRole("navigation",{name:"Withdraw",exact:true});
  await tabs.getByRole("link",{name:"Withdrawal history",exact:true}).click();
  await expect(main.getByRole("region",{name:"Withdrawal history"})).toBeVisible();
  await main.getByRole("link",{name:"Back",exact:true}).click();
  await expect(page).toHaveURL(/\/assets$/);
  await expect(hide).toHaveAttribute("aria-pressed","true");
  const profile=phone?nav.getByRole("link",{name:"My",exact:true}):page.getByRole("banner").locator('a[href="/me"]');
  await profile.click();
  await expect(main.getByRole("heading",{name:"My account",exact:true})).toBeVisible();
  await main.getByRole("link",{name:"Withdrawal history",exact:true}).click();
  await expect(main.locator("#withdrawal-history-title")).toBeVisible();
  await main.getByRole("link",{name:"Back",exact:true}).click();
  await expect(page).toHaveURL(/\/me$/);
  await checkWidth();
  expect(mutations).toEqual([]);
});
