import { expect, test, type Page } from "@playwright/test";

async function stubSupport(page: Page, signedIn: boolean, origin: string) {
  const protectedReads: string[] = [];
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    if (url.pathname === "/api/auth-client-config") return route.fulfill({ json: {
      ok: true, supabase_url: "https://btcbox-e2e.invalid", publishable_key: "test-support-only",
      google_enabled: false, wallet_enabled: false,
    } });
    if (url.pathname === "/api/account") return signedIn
      ? route.fulfill({ json: { ok: true, uid: "wallet-only-support-test", email: "", balances: {}, unpriced_assets: [] } })
      : route.fulfill({ status: 401, json: { ok: false, need_login: true } });
    if (url.pathname === "/api/support/faq") return route.fulfill({ json: { ok: true, entries: [] } });
    if (url.pathname === "/api/support/messages") {
      protectedReads.push(url.pathname);
      return signedIn
        ? route.fulfill({ json: { ok: true, messages: [{ id: "fixture-reply", from: "admin", content: "Offline support fixture", time: "2026-12-03T10:00:00.000Z" }] } })
        : route.fulfill({ status: 401, json: { ok: false, need_login: true } });
    }
    if (url.pathname.startsWith("/api/support/")) protectedReads.push(url.pathname);
    return route.fulfill({ status: 404, json: { ok: false } });
  });
  return protectedReads;
}

test("the signed-in My shortcut opens the no-email wallet account chat directly @routing", async ({ page, baseURL }) => {
  const privateCalls = await stubSupport(page, true, new URL(baseURL!).origin);
  await page.goto("/me");
  const shortcut = page.getByRole("main").getByRole("link", { name: "Support", exact: true });
  await expect(shortcut).toHaveAttribute("href", "/support");
  await shortcut.click();
  await expect(page).toHaveURL(/\/support$/);
  await expect(page.getByRole("heading", { name: "Customer support", level: 1 })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Frequently asked questions" })).toHaveCount(0);
  await expect(page.getByText("Offline support fixture")).toBeVisible();
  expect(privateCalls).toContain("/api/support/messages");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(/\/me$/);
});

test("Home support still separates public help from chat and preserves Back @routing", async ({ page, baseURL }) => {
  const privateCalls = await stubSupport(page, true, new URL(baseURL!).origin);
  await page.goto("/home");
  await page.getByRole("region", { name: "Quick access" }).getByRole("link", { name: "Support", exact: true }).click();
  await expect(page).toHaveURL(/\/support$/);
  await expect(page.getByText("Offline support fixture")).toBeVisible();
  expect(privateCalls).toContain("/api/support/messages");
  const reads = privateCalls.length;
  await page.getByRole("link", { name: "Frequently asked questions", exact: true }).click();
  await expect(page).toHaveURL(/\/support\/help$/);
  await expect(page.getByRole("heading", { name:"Frequently asked questions", level: 1 })).toBeVisible();
  await expect(page.getByText("Offline support fixture")).toHaveCount(0);
  expect(privateCalls).toHaveLength(reads);
  await page.getByRole("link", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(/\/support$/);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(/\/home$/);
});

test("guest chat deep links never read the private conversation @routing", async ({ page, baseURL }) => {
  const privateCalls = await stubSupport(page, false, new URL(baseURL!).origin);
  await page.goto("/support/chat");
  await expect(page).toHaveURL(/\/support\/chat$/);
  await expect(page.getByRole("link", { name: "Sign in to contact support" })).toHaveAttribute("href", "/login");
  await page.getByRole("link", { name: "Frequently asked questions", exact: true }).click();
  await expect(page).toHaveURL(/\/support\/help$/);
  await expect(page.getByRole("heading", { name: "Frequently asked questions", level: 1 })).toBeVisible();
  expect(privateCalls).toEqual([]);
});
