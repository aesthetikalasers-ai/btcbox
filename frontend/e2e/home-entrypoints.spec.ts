import { expect, test } from "@playwright/test";

test("@routing home banners describe their destinations before the visitor clicks", async ({ page }) => {
  await page.clock.install();
  await page.route("**/api/**", (route) => route.fulfill({
    status: 401,
    json: { ok: false, code: "AUTH_REQUIRED" },
  }));
  await page.goto("/");

  const banners = page.getByRole("region", { name: "Trending" });
  const markets = banners.getByRole("link", { name: /Supported markets.*View markets/ });
  await expect(markets).toHaveAttribute("href", "/markets");
  await expect(banners.getByRole("link", { name: /Trading workspace.*Trade products/ })).toHaveAttribute("href", "/trade-hub");
  await markets.click();
  await expect(page).toHaveURL(/\/markets$/);

  await page.goto("/");
  const earn = banners.getByRole("link", { name: /Earn products.*Sign in to view/ });
  await expect(earn).toHaveAttribute("href", "/earn");
  await page.clock.fastForward(5_001);
  await earn.click();
  await expect(page).toHaveURL(/\/earn$/);
  await expect(page.getByText("Sign in to view the Earn catalog and your positions.")).toBeVisible();
});

test("@routing home does not load trade or account settings code until needed", async ({ page }) => {
  const scripts: string[] = [];
  page.on("request", request => {
    if (request.resourceType() === "script") scripts.push(new URL(request.url()).pathname);
  });
  await page.route("**/api/**", route => route.fulfill({
    status: 503,
    json: { ok: false, code: "SERVICE_UNAVAILABLE" },
  }));
  await page.route("**/api/market", route => route.fulfill({ json: {
    ok: true,
    markets: [{ sym: "BTC", price: 65000, chg: 1, high: 66000, low: 64000, vol: "1200", source: "fixture" }],
    data: { BTC: { ts: Math.floor(Date.now() / 1000), source: "fixture" } },
  } }));
  await page.goto("/home");
  await expect(page.getByRole("region", { name: "Trending" })).toBeVisible();
  const icon = page.getByRole("img", { name: "BTC", exact: true }).first();
  await expect(icon).toHaveAttribute("src", /\/frontend-assets\/btc-[\w-]+\.svg$/);
  await expect.poll(() => icon.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);

  const tradingChunk = /\/Pages-[\w-]+\.js$/;
  const securityChunk = /\/AccountSecurityPage-[\w-]+\.js$/;
  expect(scripts.some(path => tradingChunk.test(path) || securityChunk.test(path))).toBe(false);

  // A public deep link still loads the existing route bundle on demand.
  await page.goto("/trade/BTCUSDT");
  await expect.poll(() => scripts.some(path => tradingChunk.test(path))).toBe(true);
  await expect(page).toHaveURL(/\/trade\/BTCUSDT$/);
  expect(scripts.some(path => securityChunk.test(path))).toBe(false);
});
