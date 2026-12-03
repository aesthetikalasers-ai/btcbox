import { expect, test } from '@playwright/test';

const sourceModuleOrigin = 'http://127.0.0.1:4174';

test('visible order history refreshes after an intermittent read failure', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem('btcbox-language', 'en'));
  await page.route('**/api/**', route => route.fulfill({ status: 503, json: { ok: false } }));
  let status: 'open' | 'offline' | 'filled' = 'open';
  await page.route('**/api/orders', route => {
    if (status === 'offline') return route.fulfill({ status: 503, json: { ok: false } });
    return route.fulfill({ json: { ok: true, orders: [{
      order_id: 'refresh-test-order',
      symbol: 'BTCUSDT', side: 'buy', status,
    }], next_cursor: null, has_more: false } });
  });
  await page.goto(`${sourceModuleOrigin}/orders`);
  const row = page.locator('tr').filter({ hasText: 'refresh-test-order' });
  await expect(row.getByText('open', { exact: true })).toBeAttached();
  status = 'offline';
  const failedRead = page.waitForResponse(response => response.url().endsWith('/api/orders') && response.status() === 503);
  await page.clock.fastForward(30_000);
  await failedRead;
  await expect(row.getByText('open', { exact: true })).toBeAttached();
  status = 'filled';
  await page.clock.fastForward(30_000);
  await expect(row.getByText('filled', { exact: true })).toBeAttached();
});

test('an account read timeout becomes a recoverable service error, never an empty account', async ({ page }) => {
  test.setTimeout(15000);
  await page.clock.install();
  await page.route('**/api/**', route => route.fulfill({ status: 503, json: { ok: false } }));
  let started = false;
  let release: (() => void) | undefined;
  await page.route('**/api/orders', async route => {
    started = true;
    await new Promise<void>(resolve => { release = resolve; });
    await route.fulfill({ json: { ok: true, orders: [] } }).catch(() => {});
  });
  await page.goto(`${sourceModuleOrigin}/`);
  const read = page.evaluate(async () => {
    try { await (await import('/src/lib/api.ts')).getOrders(); return { code: 'unexpected success' }; }
    catch (error) { return { code: (error as { code?: string }).code }; }
  });
  await expect.poll(() => started).toBe(true);
  await page.clock.fastForward(15001);
  expect(await read).toEqual({ code: 'NETWORK_ERROR' });
  release?.();
  await page.route('**/api/orders', route => route.fulfill({ json: { ok: true, orders: [], has_more: false, next_cursor: null } }));
  expect(await page.evaluate(async () => {
    return (await import('/src/lib/api.ts')).getOrders();
  })).toEqual([]);
});

test('an explicitly cancelled account read preserves cancellation', async ({ page }) => {
  await page.route('**/api/**', route => route.fulfill({ status: 503, json: { ok: false } }));
  await page.goto(`${sourceModuleOrigin}/`);
  expect(await page.evaluate(async () => {
    const api = await import('/src/lib/api.ts');
    const controller = new AbortController();
    controller.abort();
    try { await api.getOrders(controller.signal); return 'unexpected success'; }
    catch (error) { return (error as Error).name; }
  })).toBe('AbortError');
});
