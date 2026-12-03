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
