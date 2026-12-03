import { expect, test } from "@playwright/test";

for (const route of ["/home", "/markets"]) {
  test(`public ${route} recovers from stale market data immediately on reconnect`, async ({ page }) => {
    const now = new Date();
    await page.clock.install({ time: now });
    let attempts = 0;
    let fresh = false;
    await page.route("**/api/market", (request) => {
      attempts += 1;
      const ts = Math.floor(now.getTime() / 1000) - (fresh ? 0 : 100);
      return request.fulfill({ status: 200, json: {
        ok: true,
        markets: [{ sym: "BTC", price: fresh ? 65001 : 65000, chg: 1, high: 66000, low: 64000, vol: "1200", source: "provider" }],
        data: { BTC: { ts, source: "provider" } },
      } });
    });
    await page.route("**/api/kline?**", (request) => request.fulfill({ status: 200, json: { ok: true, klines: [] } }));

    await page.goto(route);
    const outage = route === "/home" ? page.getByText(/older than 90 seconds/i) : page.getByText("Market unavailable", { exact: true });
    await expect(outage).toBeVisible();
    await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 500));
    expect(attempts).toBe(1);
    await expect(page.getByText(/65,000/)).toHaveCount(0);

    fresh = true;
    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
      document.dispatchEvent(new Event("visibilitychange"));
    });

    await expect(page.getByText(/65,001/).filter({ visible: true }).first()).toBeVisible();
    await expect(outage).toHaveCount(0);
    expect(attempts).toBe(2);
  });
}

for (const route of ["/home", "/markets"]) {
  test(`public ${route} stops showing old market quotes when a refresh times out`, async ({ page }) => {
    const now = new Date();
    await page.clock.install({ time: now });
    let attempts = 0;
    let releaseStalled: () => void = () => {};
    const hold = new Promise<void>(resolve => { releaseStalled = resolve; });
    await page.route("**/api/market", async (request) => {
      const attempt = ++attempts;
      if (attempt === 2) {
        await hold;
        await request.abort().catch(() => {});
        return;
      }
      const ts = Math.floor(now.getTime() / 1000);
      return request.fulfill({ status: 200, json: {
        ok: true,
        markets: [{ sym: "BTC", price: attempt === 1 ? 65000 : 65001, chg: 1, high: 66000, low: 64000, vol: "1200", source: "provider" }],
        data: { BTC: { ts, source: "provider" } },
      } });
    });

    try {
      await page.goto(route);
      await expect(page.getByText(/65,000/).filter({ visible: true }).first()).toBeVisible();
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now()) + 500));
      await page.clock.runFor(5_000);
      await expect.poll(() => attempts).toBe(2);

      // Cross the request deadline without running the next regular poll.
      await page.clock.runFor(10_010);
      const outage = route === "/home" ? page.getByText(/Market feed unavailable/i).first() : page.getByText("Market unavailable", { exact: true });
      await expect(outage).toBeVisible();
      await expect(page.getByText(/65,000/)).toHaveCount(0);
      expect(attempts).toBe(2);

      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page.getByText(/65,001/).filter({ visible: true }).first()).toBeVisible();
    } finally {
      releaseStalled();
    }
  });
}
