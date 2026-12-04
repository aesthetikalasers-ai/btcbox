import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  // Keep the browser suite isolated from real Supabase identities and hosted data.
  await page.route("**/api/auth-client-config", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        supabase_url: "https://btcbox-e2e.invalid",
        publishable_key: "e2e-anon-key-not-valid-for-production",
        google_enabled: false,
        wallet_enabled: true,
      }),
    });
  });

  await page.route("**/api/account", async (route) => {
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({
        ok: false,
        need_login: true,
        msg: "Please sign in to continue.",
      }),
    });
  });

  await page.route("https://btcbox-e2e.invalid/**", (route) => route.abort());

  // Keep public market reads deterministic and isolated from the hosted exchange.
  // Test-specific routes registered later override these defaults for outage cases.
  const now = Math.floor(Date.now() / 1000);
  await page.route("**/api/market/pairs", route => route.fulfill({ status: 200, json: { ok: true, markets: [
    { base_asset: "BTC", quote_asset: "USDT", enabled: true, price_tick: "0.01", quantity_step: "0.000001", min_quantity: "0.000001", min_notional: "1" },
    { base_asset: "ETH", quote_asset: "USDT", enabled: true, price_tick: "0.01", quantity_step: "0.000001", min_quantity: "0.000001", min_notional: "1" },
  ] } }));
  await page.route("**/api/market", route => route.fulfill({ status: 200, json: {
    ok: true,
    markets: [
      { sym: "BTC", price: 65000, chg: 1.25, high: 66000, low: 64000, vol: "1200", source: "provider" },
      { sym: "ETH", price: 3200, chg: 0.8, high: 3300, low: 3100, vol: "500", source: "provider" },
    ],
    data: {
      BTC: { ts: now, providerTs: now, source: "provider" },
      ETH: { ts: now, providerTs: now, source: "provider" },
    },
  } }));
  await page.route("**/api/kline?**", route => route.fulfill({ status: 200, json: { ok: true, source: "provider", klines: [] } }));
  await page.route("**/api/depth?**", route => route.fulfill({ status: 200, json: { ok: true, source: "provider", snapshotTs: now, bids: [["64999", "1"]], asks: [["65001", "1"]] } }));
  await page.route("**/api/trading/status", route => route.fulfill({ status: 200, json: { ok: true, spot_order_entry_enabled: true, spot_cancel_enabled: true, supported_order_types: ["limit"] } }));
  await page.route("**/api/orders", route => route.fulfill({ status: 401, json: { ok: false, need_login: true, msg: "Sign in to view orders." } }));
});

test("login route exposes BTCBOX username/email, Google and wallet sign-in", async ({ page }) => {
  await page.goto("/login");

  await expect(page.getByRole("heading", { name: "Welcome back", exact: true })).toBeVisible();
  await expect(page.getByRole("banner")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Primary navigation" })).toHaveCount(0);
  await expect(page.getByLabel("Username or email")).toBeVisible();
  await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Email address")).toHaveCount(0);
  await expect(page.getByLabel("Email password")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in with email" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Forgot password?" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Google" })).toBeDisabled();
  await expect(page.getByText("Google sign-in is temporarily unavailable.")).toBeVisible();
  await page.getByRole("button", { name: "Wallet" }).click();
  await expect(page.getByRole("group", { name: "Wallet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Ethereum wallet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Solana wallet" })).toBeVisible();
});

test("email and password login remains available through Supabase Auth", async ({ page }) => {
  const authRequests: string[] = [];
  await page.route("**/auth/v1/token**", async route => {
    authRequests.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        access_token: "e2e-email-access-token",
        token_type: "bearer",
        expires_in: 3600,
        refresh_token: "e2e-email-refresh-token",
        user: {
          id: "11111111-1111-4111-8111-111111111111",
          aud: "authenticated",
          role: "authenticated",
          email: "email-user@example.invalid",
          email_confirmed_at: "2026-11-22T00:00:00.000Z",
          app_metadata: { provider: "email", providers: ["email"] },
          user_metadata: {},
          identities: [{ provider: "email" }],
        },
      }),
    });
  });
  let accountReady = false;
  await page.route("**/api/supabase-login", async route => {
    accountReady = true;
    await route.fulfill({ status: 200, json: { ok: true } });
  });
  await page.route("**/api/account", route => accountReady
    ? route.fulfill({ status: 200, json: authenticatedAccountFixture })
    : route.fulfill({ status: 401, json: { ok: false, need_login: true } }));

  await page.goto("/login");
  await page.getByLabel("Username or email").fill("email-user@example.invalid");
  await page.getByLabel("Password", { exact: true }).fill("StrongPassphrase123");
  await page.locator("form").getByRole("button", { name: "Sign in", exact: true }).click();

  await expect.poll(() => authRequests.length).toBe(1);
  await expect(page).toHaveURL(/\/home$/);
});

test("Google sign-in button is shown when the public auth config enables Google", async ({ page }) => {
  await page.route("**/api/auth-client-config", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        supabase_url: "https://btcbox-e2e.invalid",
        publishable_key: "e2e-anon-key-not-valid-for-production",
        google_enabled: true,
        wallet_enabled: true,
      }),
    });
  });

  await page.goto("/login");

  await expect(page.getByRole("button", { name: "Google" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Wallet" })).toBeVisible();
  await page.getByRole("button", { name: "Wallet" }).click();
  await expect(page.getByRole("button", { name: "Connect Ethereum wallet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Solana wallet" })).toBeVisible();
  await expect(page.getByLabel("Email address")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in with email" })).toHaveCount(0);
});

test("wallet sign-in failures remain visible and never create a BTCBOX session without a wallet provider", async ({ page }) => {
  const btcboxSessionExchanges: string[] = [];
  page.on("request", request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/supabase-login" || pathname === "/api/google-login") {
      btcboxSessionExchanges.push(pathname);
    }
  });

  await page.goto("/login");
  await page.getByRole("button", { name: "Wallet" }).click();
  await page.getByRole("button", { name: "Connect Ethereum wallet" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("alert")).not.toBeEmpty();
  expect(btcboxSessionExchanges).toEqual([]);

  await page.goto("/login");
  await page.getByRole("button", { name: "Wallet" }).click();
  await page.getByRole("button", { name: "Connect Solana wallet" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("alert")).not.toBeEmpty();
  expect(btcboxSessionExchanges).toEqual([]);
});

test("registration route offers Google and wallet identity creation", async ({ page }) => {
  await page.goto("/register");

  await expect(page.getByRole("heading", { name: "Create your BTCBOX account" })).toBeVisible();
  await expect(page.getByRole("banner")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Primary navigation" })).toHaveCount(0);
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create account with email" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Google" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Wallet" })).toBeVisible();
  await page.getByRole("button", { name: "Wallet" }).click();
  await expect(page.getByRole("button", { name: "Connect Ethereum wallet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Solana wallet" })).toBeVisible();
  await page.getByTestId("auth-mode-switcher").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Welcome back", exact: true })).toBeVisible();
});


test("registration keeps Supabase email signup alongside Google and wallet", async ({ page }) => {
  const forbiddenRequests: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/auth/v1/signup" || url.pathname === "/api/supabase-login") forbiddenRequests.push(url.pathname);
  });
  await page.goto("/register");
  await expect(page.getByRole("button", { name: "Wallet", exact: true })).toBeVisible();
  await expect(page.getByLabel("Email")).toBeVisible();
  await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create account with email" })).toBeVisible();
  expect(forbiddenRequests).toEqual([]);
});

test("email registration uses Supabase confirmation and does not bypass BTCBOX provisioning", async ({ page }) => {
  let signupEmail = "";
  let confirmationRedirect = "";
  const accountProvisioningRequests: string[] = [];
  page.on("request", request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === "/api/register" || pathname === "/api/supabase-login") accountProvisioningRequests.push(pathname);
  });
  await page.route("**/auth/v1/signup**", async route => {
    const requestUrl = new URL(route.request().url());
    signupEmail = String(route.request().postDataJSON()?.email || "");
    confirmationRedirect = requestUrl.searchParams.get("redirect_to") || "";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "e2e-email-user",
        aud: "authenticated",
        role: "authenticated",
        email: signupEmail,
        email_confirmed_at: null,
        app_metadata: { provider: "email", providers: ["email"] },
        user_metadata: {},
        created_at: "2026-11-21T00:00:00.000Z",
        updated_at: "2026-11-21T00:00:00.000Z",
        confirmation_sent_at: "2026-11-21T00:00:00.000Z"
      })
    });
  });

  await page.goto("/register");
  await page.getByLabel("Email", { exact: true }).fill("new-user@example.invalid");
  await page.getByLabel("Password", { exact: true }).fill("StrongPassphrase123");
  await page.getByLabel("Confirm password", { exact: true }).fill("StrongPassphrase123");
  await page.getByRole("button", { name: "Create account with email" }).click();

  await expect(page.getByText("Registration received. Please check your email and confirm your address before signing in.")).toBeVisible();
  expect(signupEmail).toBe("new-user@example.invalid");
  expect(confirmationRedirect).toMatch(/\/auth\/react-callback\?intent=register$/);
  expect(accountProvisioningRequests).toEqual([]);
});

test("confirmed email registration exchanges the Supabase identity and provisions the BTCBOX account", async ({ page }) => {
  let exchangeCalls = 0;
  let exchangedAccessToken = "";
  let directRegistrationCalls = 0;
  await page.route("**/auth/v1/token**", async route => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        access_token: "e2e-confirmed-email-access-token",
        token_type: "bearer",
        expires_in: 3600,
        refresh_token: "e2e-confirmed-email-refresh-token",
        user: {
          id: "11111111-1111-4111-8111-111111111111",
          aud: "authenticated",
          role: "authenticated",
          email: "new-user@example.invalid",
          email_confirmed_at: "2026-11-23T00:00:00.000Z",
          app_metadata: { provider: "email", providers: ["email"] },
          user_metadata: {},
          identities: [{ provider: "email" }],
        },
      }),
    });
  });
  let accountReady = false;
  await page.route("**/api/supabase-login", async route => {
    exchangeCalls += 1;
    exchangedAccessToken = String(route.request().postDataJSON()?.access_token || "");
    accountReady = true;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await page.route("**/api/register", async route => {
    directRegistrationCalls += 1;
    await route.fulfill({ status: 403, contentType: "application/json", body: JSON.stringify({ ok: false }) });
  });
  await page.route("**/api/account", route => accountReady
    ? route.fulfill({ status: 200, json: authenticatedAccountFixture })
    : route.fulfill({ status: 401, json: { ok: false, need_login: true } }));

  await page.addInitScript(() => localStorage.setItem("sb-btcbox-e2e-auth-token-code-verifier", "e2e-pkce-code-verifier"));
  await page.goto("/auth/react-callback?intent=register&code=e2e-confirmed-email-code");
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.getByRole("heading", { name: "My account" })).toBeVisible();
  await expect.poll(() => exchangeCalls).toBe(1);
  expect(exchangedAccessToken).toBe("e2e-confirmed-email-access-token");
  expect(directRegistrationCalls).toBe(0);
});

test("email signup explains Supabase confirmation rate limits without weakening protection", async ({ page }) => {
  await page.route("**/auth/v1/signup", route => route.fulfill({
    status: 429,
    contentType: "application/json",
    body: JSON.stringify({
      code: "over_email_send_rate_limit",
      message: "email rate limit exceeded",
      msg: "For security purposes, you can only request this after 27 seconds.",
    }),
  }));
  await page.goto("/register");
  await page.getByLabel("Email", { exact: true }).fill("rate-limited@example.invalid");
  await page.getByLabel("Password", { exact: true }).fill("StrongPassphrase123!");
  await page.getByLabel("Confirm password", { exact: true }).fill("StrongPassphrase123!");
  await page.getByRole("button", { name: "Create account with email" }).click();
  await expect(page.getByText("Please wait before requesting another email. Check your inbox for an earlier link.", { exact: true })).toBeVisible();
});

test("email password recovery sends a Supabase reset request", async ({ page }) => {
  const recoveryRequests: string[] = [];
  await page.route("**/auth/v1/recover**", async route => {
    recoveryRequests.push(route.request().url());
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({}) });
  });
  await page.goto("/login");
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await page.getByLabel("Email", { exact: true }).fill("email-user@example.invalid");
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByRole("status")).toContainText("If an account exists for this email");
  await expect.poll(() => recoveryRequests.length).toBe(1);
});

test("unauthenticated customer sees an in-place sign-in gate on protected routes", async ({ page }) => {
  await page.goto("/withdraw");

  await expect(page).toHaveURL(/\/withdraw$/);
  await expect(page.getByRole("heading", { name: "Sign in to your account" })).toBeVisible();
  await expect(page.getByRole("main").getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("button", { name: "Create account", exact: true })).toBeVisible();
});

test("administrator route requires a verified administrator identity", async ({ page }) => {
  const adminRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/admin/")) adminRequests.push(request.method());
  });

  await page.goto("/admin");

  await expect(page).toHaveURL("/admin");
  await expect(page.getByRole("heading", { name: "欢迎回来", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "钱包" })).toBeVisible();
  await page.getByRole("button", { name: "钱包" }).click();
  await expect(page.getByRole("button", { name: "连接 Ethereum 钱包" })).toBeVisible();
  // No administrator API, including the session verifier, may run without a Supabase identity.
  expect(adminRequests).toEqual([]);
});

test("assets, orders and KYC remain behind the in-place authenticated account gate", async ({ page }) => {
  for (const path of ["/assets", "/orders", "/kyc"]) {
    await page.goto(path);
    await expect(page).toHaveURL(new RegExp(path.replace("/", "\\/") + "$"));
    await expect(page.getByRole("heading", { name: "Sign in to your account" })).toBeVisible();
  }
});

test("signed-out financial routes keep in-place gates and public previews issue no mutations", async ({ page }) => {
  const mutationRequests: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/") && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
      mutationRequests.push(request.method() + " " + url.pathname);
    }
  });

  for (const path of ["/deposit", "/withdraw", "/assets", "/orders", "/kyc", "/settings"]) {
    await page.goto(path);
    await expect(page).toHaveURL(new RegExp(path.replace("/", "\\/") + "$"));
    await expect(page.getByRole("heading", { name: "Sign in to your account" })).toBeVisible();
  }
  for (const path of ["/seconds", "/earn"]) {
    await page.goto(path);
    await expect(page).toHaveURL(new RegExp(path.replace("/", "\\/") + "$"));
  }

  expect(mutationRequests).toEqual([]);
});

test("support help center is public while private conversation APIs remain untouched when signed out", async ({ page }) => {
  const privateSupportRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/support") && !(request.method() === "GET" && url.pathname === "/api/support/faq")) privateSupportRequests.push(request.method() + " " + url.pathname);
  });

  await page.goto("/support");

  await expect(page).toHaveURL(/\/support$/);
  await expect(page.getByRole("heading", { name: "Customer support" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in to contact support" })).toHaveAttribute("href", "/login");
  expect(privateSupportRequests).toEqual([]);
});

test("spot trading preview remains public while signed-out order mutations stay blocked", async ({ page }) => {
  const mutationRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/") && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
      mutationRequests.push(request.method() + " " + url.pathname);
    }
  });

  await page.goto("/trade/BTCUSDT");

  expect(page.url()).toContain("/trade/BTCUSDT");
  await expect(page.getByRole("heading", { name: "BTCUSDT" })).toBeVisible();
  expect(mutationRequests).toEqual([]);
});

test("account overview stays signed out after the auth session bootstrap check", async ({ page }) => {
  const privateAccountRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/account") privateAccountRequests.push(request.method());
  });

  await page.goto("/me");

  await expect(page.getByText("Sign in to your account", { exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  // AuthProvider performs one read-only account probe to restore an existing cookie session.
  // That bootstrap GET is expected while signed out; no write endpoint is involved.
  expect(privateAccountRequests).toEqual(["GET"]);
});

test("guest My account prioritizes sign-in and public shortcuts without empty cards @routing", async ({ page }) => {
  const width = page.viewportSize()!.width;
  if (width < 768) await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/me");

  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "My account" })).toBeVisible();
  await expect(main.getByRole("button", { name: "Sign in", exact: true })).toBeInViewport();
  await expect(main.getByRole("button", { name: "Create account", exact: true })).toBeInViewport();
  await expect(main.getByText(/^(Estimated account value|Security tier|Fee tier|Affiliate Program|Sign in to view)$/)).toHaveCount(0);
  const shortcuts = main.locator('a[href="/support"], a[href="/trust"], a[href="/orders"], a[href="/settings"], a[href="/rewards"]');
  await expect(shortcuts).toHaveText(["Support", "Orders", "Settings", "Referral & Rewards"]);
  await expect(main.getByRole("link", { name: "Trust centre", exact: true })).toHaveCount(0);
  await expect(main.getByRole("link", { name: "Support", exact: true })).toBeInViewport();
  await expect(main.getByRole("link", { name: "Referral & Rewards" })).toHaveAttribute("href", "/rewards");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});

test("My security deep links still require sign-in @routing", async ({ page }) => {
  for (const target of ["two-factor", "login-methods"]) {
    await page.goto("/settings#" + target);
    await expect(page.getByRole("heading", { name: "Sign in to your account" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Two-factor authentication/ })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Login methods" })).toHaveCount(0);
  }
});

const authenticatedAccountFixture = {
  ok: true,
  uid: "e2e-user-001",
  email: "qa-user@example.invalid",
  username: "qa_user",
  has_login_password: true,
  balances: {
    USDT: { free: "125.50", frozen: "10.00", usdt: "125.50", valuation_available: true },
    BTC: { free: "0.002", frozen: "0", valuation_available: false },
  },
  totalUsdt: "125.50",
  valuation_complete: false,
  unpriced_assets: ["BTC"],
  kyc: { status: "not_submitted" },
  twofa_enabled: false,
};

test("account page waits for session restoration before showing sign-in", async ({ page }) => {
  let releaseConfig!: () => void;
  const configReady = new Promise<void>(resolve => { releaseConfig = resolve; });
  await page.route("**/api/auth-client-config", async route => {
    await configReady;
    await route.fulfill({ status: 200, json: { ok: true, supabase_url: "https://btcbox-e2e.invalid", publishable_key: "e2e-anon-key-not-valid-for-production", google_enabled: false, wallet_enabled: false } });
  });
  await page.route("**/api/account", route => route.fulfill({ status: 200, json: authenticatedAccountFixture }));
  await page.goto("/me");
  await expect(page.getByText("Loading account profile…")).toBeVisible();
  await expect(page.getByText("Sign in to continue")).toHaveCount(0);
  releaseConfig();
  await expect(page.getByRole("heading", { name: "My account" })).toBeVisible();
  await expect(page.getByText("qa_user", { exact: true })).toBeVisible();
  await expect(page.getByText("e2e-user-001", { exact: true })).toBeVisible();
  await expect(page.getByText("Sign in to your account")).toHaveCount(0);
});

test("authenticated My account places Orders above secondary links @routing", async ({ page }) => {
  await page.route("**/api/account", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(authenticatedAccountFixture) });
  });

  await page.goto("/me");

  await expect(page.getByRole("heading", { name: "My account" })).toBeVisible();
  await expect(page.getByText("qa_user", { exact: true })).toBeVisible();
  await expect(page.getByText("e2e-user-001", { exact: true })).toBeVisible();
  await expect(page.getByText("Manage your profile, verification, security and support.", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Your BTCBOX identity and account-level security details.", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Identity review status", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Account protection", { exact: true })).toHaveCount(0);
  const main = page.getByRole("main");
  const orders = main.getByRole("link", { name: "Orders", exact: true });
  await expect(orders).toHaveAttribute("href", "/orders");
  await expect(orders).toBeInViewport();
  await expect(main.locator('a[href="/orders"], a[href="/address-book"], a[href="/support"], a[href="/rewards"]')).toHaveText(["Orders", "Support", "Address book", "Referral & Rewards"]);
  await expect(main.getByRole("button", { name: "Sign out", exact: true })).toBeAttached();
});

test("My account keeps keyboard focus on Orders while the profile fails and recovers @routing", async ({ page }) => {
  let reads = 0;
  let failProfile!: () => void;
  const holdProfile = new Promise<void>(resolve => { failProfile = resolve; });
  await page.route("**/api/account", async route => {
    if (++reads === 2) {
      await holdProfile;
      return route.fulfill({ status: 503, json: { ok: false } });
    }
    return route.fulfill({ json: authenticatedAccountFixture });
  });
  await page.goto("/me");

  const main = page.getByRole("main");
  const orders = main.getByRole("link", { name: "Orders", exact: true });
  await expect(main.getByRole("status").filter({ hasText: "Loading account profile…" })).toBeVisible();
  await expect(orders).toHaveAttribute("href", "/orders");
  await main.focus();
  await page.keyboard.press("Tab");
  await expect(orders).toBeFocused();
  await expect(orders).toHaveCSS("box-shadow", /inset/);

  failProfile();
  await expect(main.getByRole("alert").filter({ hasText: "Account profile is temporarily unavailable." })).toBeVisible();
  await expect(orders).toBeFocused();
  const retry = main.getByRole("button", { name: "Try again", exact: true });
  await retry.click();
  await expect(main.getByText("qa_user", { exact: true })).toBeVisible();
  await expect(orders).toHaveCount(1);
  await expect(main.locator('a[href="/orders"], a[href="/address-book"], a[href="/support"]')).toHaveText(["Orders", "Support", "Address book"]);
  await orders.focus();
  await page.keyboard.press("Tab");
  const history = main.getByRole("link", { name: "Withdrawal history", exact: true });
  await expect(history).toBeFocused();
  await expect(history).toHaveCSS("box-shadow", /inset/);
});

test("My account security shortcuts focus the matching setting without opening a form @routing", async ({ page }) => {
  if (page.viewportSize()!.width < 768) await page.setViewportSize({ width: 320, height: 640 });
  const mutations: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/") && request.method() !== "GET") {
      mutations.push(request.method() + " " + new URL(request.url()).pathname);
    }
  });
  await page.route("**/api/account", route => route.fulfill({ json: authenticatedAccountFixture }));
  await page.route("**/api/chat/unread", route => route.fulfill({ json: { ok: true, unread: 2 } }));

  await page.goto("/me");
  const main = page.getByRole("main");
  await expect(main.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  await expect(main.getByRole("link", { name: /^Verification/ })).toBeVisible();
  await expect(main.getByLabel("Unread support replies")).toHaveText("2");
  await expect(main.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute("href", "/settings");

  const shortcut = main.getByRole("link", { name: /^Two-factor authentication/ });
  if (page.viewportSize()!.width === 320) {
    const label = await shortcut.getByText("Two-factor authentication", { exact: true }).boundingBox();
    const status = await shortcut.getByText("Not enabled", { exact: true }).boundingBox();
    expect(label!.y + label!.height).toBeLessThanOrEqual(status!.y);
  }
  await shortcut.click();
  const twoFactor = page.getByRole("button", { name: /^Two-factor authentication \(2FA\)/ });
  await expect(page).toHaveURL(/\/settings#two-factor$/);
  await expect(twoFactor).toBeFocused();
  await expect(twoFactor).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("heading", { name: "Two-factor authentication", exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(/\/me$/);
  await main.getByRole("link", { name: /^Linked sign-in methods/ }).click();
  const methods = page.getByRole("heading", { name: "Login methods", exact: true });
  await expect(page).toHaveURL(/\/settings#login-methods$/);
  await expect(methods).toBeFocused();
  await expect(methods).toBeInViewport({ ratio: 1 });
  await page.reload();
  await expect(methods).toBeFocused();
  await expect(methods).toBeInViewport({ ratio: 1 });
  expect(mutations).toEqual([]);
});

test("authenticated assets page renders only the mocked account balances", async ({ page }) => {
  await page.route("**/api/account", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(authenticatedAccountFixture) });
  });

  await page.goto("/assets");

  await expect(page.getByRole("heading", { name: "Assets" })).toBeVisible();
  // The summary must not promote a partial valuation; the asset row still shows its own value.
  const total = page.getByRole("region", { name: "Estimated total value" });
  const balances = page.getByTestId("asset-balance-list");
  await expect(balances.getByText("125.50", { exact: true })).toBeVisible();
  await expect(balances.getByText("In orders: 10.00", { exact: true })).toBeVisible();
  await expect(balances.getByRole("paragraph").filter({hasText:/^USDT$/})).toBeVisible();
  await expect(balances.locator('a[href="/trade/USDTUSDT"]')).toHaveCount(0);
  await expect(balances.locator('a[href="/trade/BTCUSDT"]')).toBeVisible();
  await expect(balances.getByText("0.002", { exact: true })).toBeVisible();
  await expect(balances.getByText("125.50 USDT", { exact: true })).toBeVisible();
  await expect(total.getByText("—", { exact: true })).toBeVisible();
  await expect(total.getByText("125.50", { exact: true })).toHaveCount(0);
});

test("asset privacy hides the total and every row amount through a tab refresh @routing", async ({ page }) => {
  await page.route("**/api/account", route => route.fulfill({ json: {
    ...authenticatedAccountFixture,
    totalUsdt: "432.10", valuation_complete: true, unpriced_assets: [],
    balances: { ...authenticatedAccountFixture.balances, BTC: { ...authenticatedAccountFixture.balances.BTC, free: "0.123456789012345678" } },
  } }));
  await page.goto("/assets");

  const total = page.getByRole("region", { name: "Estimated total value" });
  const balances = page.getByTestId("asset-balance-list");
  const toggle = total.getByRole("button", { name: "Toggle balance visibility" });
  const rawAmounts = ["432.10", "125.50", "10.00", "0.123456789012345678"];

  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(total.getByText("432.10", { exact: true })).toBeVisible();
  await expect(total.getByText("≈ $432.10", { exact: true })).toHaveCount(0);
  await expect(balances.getByText("125.50", { exact: true })).toBeVisible();
  await expect(balances.getByText("In orders: 10.00", { exact: true })).toBeVisible();
  await expect(balances.getByText("125.50 USDT", { exact: true })).toBeVisible();
  await expect(balances.getByText("0.123456789012345678", { exact: true })).toBeVisible();

  await toggle.click();
  for (const phase of ["immediate", "reload"] as const) {
    if (phase === "reload") await page.reload();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(total.getByText("****", { exact: true })).toBeVisible();
    await expect(balances.getByText("**** USDT", { exact: true })).toBeVisible();
    await expect(balances.getByText("In orders: ****", { exact: true })).toHaveCount(2);
    const text = await page.getByRole("main").textContent();
    for (const amount of rawAmounts) expect(text).not.toContain(amount);
    await expect(balances.getByRole("paragraph").filter({hasText:/^BTC$/})).toBeVisible();
    await expect(balances.getByRole("link", { name: "Trade", exact: true })).toHaveCount(1);
    await expect(total.getByRole("link", { name: "Withdraw", exact: true })).toHaveAttribute("href", "/withdraw");
  }

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(total.getByText("432.10", { exact: true })).toBeVisible();
  await expect(balances.getByText("125.50 USDT", { exact: true })).toBeVisible();
  await expect(balances.getByText("0.123456789012345678", { exact: true })).toBeVisible();
});

test("mobile asset and account pages keep balances readable and copy controls touch-sized @routing", async ({ page }) => {
  await page.route("**/api/account", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(authenticatedAccountFixture) });
  });

  for (const width of [320, 390, 430]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/assets");
    await expect(page.getByRole("heading", { name: "Assets" })).toBeVisible();
    const total = page.getByRole("region", { name: "Estimated total value" });
    const balances = page.getByTestId("asset-balance-list");
    await expect(balances.getByText("125.50 USDT", { exact: true })).toBeVisible();
    await expect(balances.getByText("0.002", { exact: true })).toBeVisible();
    await expect(total.getByText("—", { exact: true })).toBeVisible();
    await expect(total.getByText("125.50", { exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    await page.goto("/me");
    await expect(page.getByRole("heading", { name: "My account" })).toBeVisible();
    const copyButton = page.getByRole("button", { name: "Copy", exact: true });
    await expect(copyButton).toBeVisible();
    expect((await copyButton.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});


const authenticatedKycFixture = {
  ...authenticatedAccountFixture,
  kyc: { status: "pending", name: "QA Example", id_type: "passport", id_number: "E2E-123456" },
};

test("authenticated KYC page renders the read-only pending review state", async ({ page }) => {
  await page.route("**/api/account", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(authenticatedKycFixture) });
  });

  await page.goto("/kyc");

  await expect(page.getByRole("heading", { name: "Identity verification" })).toBeVisible();
  await expect(page.getByText("Current status")).toBeVisible();
  await expect(page.getByText("pending", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("QA Example", { exact: true })).toBeVisible();
  await expect(page.getByText("••••3456", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Submit for review" })).toHaveCount(0);
});

test("authenticated order history renders read-only mocked order rows", async ({ page }) => {
  await page.route("**/api/account", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(authenticatedAccountFixture) });
  });
  await page.route("**/api/orders", async (route) => {
    if (route.request().method() !== "GET") {
      await route.fulfill({ status: 405, contentType: "application/json", body: JSON.stringify({ ok: false }) });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        orders: [{
          order_id: "E2E-ORDER-001",
          symbol: "BTC/USDT",
          side: "buy",
          type: "limit",
          price: "65000.00",
          quantity: "0.001",
          status: "open",
          created_at: "2026-11-06T10:00:00Z",
        }],
      }),
    });
  });

  await page.goto("/orders");

  await expect(page.getByRole("heading", { name: "Orders" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Order history" })).toBeVisible();
  // Responsive order cards and the desktop table share the same live row data.
  // Filter hidden responsive counterpart elements so both viewport projects assert
  // the rendered representation rather than failing Playwright strict mode.
  await expect(page.getByText("E2E-ORDER-001", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText("BTC/USDT", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText("65000.00", { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(page.getByText("open", { exact: true }).filter({ visible: true })).toBeVisible();
});

test("spot preview keeps provider provenance visible and fits a 320px mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.route("**/api/market/pairs", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, markets: [{ base_asset: "BTC", quote_asset: "USDT", enabled: true, price_tick: "0.01", quantity_step: "0.00001", min_quantity: "0.00001", min_notional: "5" }] }),
  }));
  await page.route("**/api/market", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, markets: [{ sym: "BTC", price: 65000, chg: 1.2, high: 66000, low: 64000, vol: "1000000", source: "coinbase" }], data: { BTC: { ts: Math.floor(Date.now() / 1000), providerTs: Math.floor(Date.now() / 1000), source: "coinbase" } } }),
  }));
  await page.route("**/api/kline?**", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, source: "coinbase", klines: [{ time: Date.now(), open: 64900, high: 65100, low: 64800, close: 65000, volume: 12 }] }),
  }));
  await page.route("**/api/depth?**", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, source: "bybit", snapshotTs: Math.floor(Date.now() / 1000), bids: [["64999", "1.2"]], asks: [["65001", "0.8"]] }),
  }));
  await page.route("**/api/trading/status", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, spot_order_entry_enabled: false, spot_cancel_enabled: false, supported_order_types: [] }),
  }));
  await page.route("**/api/orders", route => route.fulfill({
    status: 401, contentType: "application/json",
    body: JSON.stringify({ ok: false, need_login: true, code: "AUTH_REQUIRED", msg: "Please sign in to continue." }),
  }));

  await page.goto("/trade/BTCUSDT");
  await expect(page.getByRole("heading", { name: "BTCUSDT" })).toBeVisible();
  await page.getByText("Market data", { exact: true }).click();
  await expect(page.getByText("Ticker: coinbase · Order book: bybit · Chart: coinbase")).toBeVisible();
  await expect(page.getByText("Last price")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Limit order" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Order book" })).toBeVisible();
  await page.getByRole("button", { name: "Price chart", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Price chart" })).toBeVisible();
  await expect(page.locator("canvas").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "1h", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText(/Chart refresh is unavailable/)).toHaveCount(0);
  const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }));
  expect(dimensions.content).toBeLessThanOrEqual(dimensions.viewport);
});

test("username login submits BTCBOX credentials to the username endpoint and surfaces rejection", async ({ page }) => {
  let submitted: { username?: string; password?: string } | null = null;
  await page.route("**/api/login", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, code: "INVALID_CREDENTIALS", msg: "Username or password is incorrect." }),
    });
  });

  await page.goto("/login");
  await page.getByLabel("Username or email").fill("qa_user");
  await page.getByLabel("Password", { exact: true }).fill("a-secure-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  await expect(page.getByRole("alert")).toContainText("Username or password is incorrect.");
  expect(submitted).toEqual({ username: "qa_user", password: "a-secure-test-password" });
});

test("provider-authenticated users enter BTCBOX without forced username or password setup", async ({ page }) => {
  const credentialRequests: string[] = [];
  await page.route("**/api/account/credentials", async (route) => {
    credentialRequests.push(route.request().url());
    await route.fulfill({ status: 500, json: { ok: false } });
  });

  await page.goto("/account-setup");

  await expect(page).toHaveURL(new RegExp("/me$"));
  await expect(page.getByRole("heading", { name: "My account", exact: true })).toBeVisible();
  expect(credentialRequests).toEqual([]);
});

test("OAuth callback cancellation returns a visible recovery path without creating a BTCBOX session", async ({ page }) => {
  await page.goto("/auth/react-callback?error=access_denied&error_description=Google%20sign-in%20was%20cancelled");

  await expect(page.getByText("Google sign-in was cancelled")).toBeVisible();
  await expect(page.getByRole("link", { name: "Return to sign in" })).toHaveAttribute("href", "/login");
  await expect(page).toHaveURL(/\/auth\/react-callback\?/);
});

test("OAuth callback failure returns a registration attempt to the registration entry", async ({ page }) => {
  await page.goto("/auth/react-callback?intent=register&error=access_denied&error_description=Google%20sign-in%20was%20cancelled");

  await expect(page.getByText("Google sign-in was cancelled")).toBeVisible();
  await expect(page.getByRole("link", { name: "Return to sign in" })).toHaveAttribute("href", "/register");
  await expect(page).toHaveURL(/\/auth\/react-callback\?/, { timeout: 7500 });
});

async function openAdminSection(page: import("@playwright/test").Page, label: string) {
  await expect(page.getByRole("heading", { name: "管理控制台", exact: true })).toBeVisible();
  const toggle = page.getByRole("button", { name: "管理功能" });
  if (await toggle.isVisible() && await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  await page.getByRole("navigation", { name: "管理功能" }).getByRole("button", { name: label, exact: true }).click();
}

async function installAdminE2EIdentity(page: import("@playwright/test").Page) {
  // Supabase JS persists a session under sb-<project-ref>-auth-token.
  // Seed only a synthetic E2E identity; all API traffic is intercepted below.
  await page.addInitScript(() => {
    localStorage.setItem("sb-btcbox-e2e-auth-token", JSON.stringify({
      access_token: "e2e-admin-access-token",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: "e2e-admin-refresh-token",
      user: {
        id: "e2e-admin-001",
        aud: "authenticated",
        role: "authenticated",
        email: "admin@example.invalid",
        app_metadata: { provider: "google", providers: ["google"] },
        user_metadata: {},
        created_at: "2026-11-01T00:00:00.000Z",
      },
    }));
  });
  await page.route("**/api/account", async route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(authenticatedAccountFixture),
  }));
  await page.route("**/api/admin/session", async route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true,
      user_id: "e2e-admin-001",
      status: "active",
      is_super_admin: false,
      permissions: ["withdrawals.read", "withdrawals.review", "kyc.read", "kyc.review"],
    }),
  }));
}

test("Admin withdrawal refresh failure stays a read-only error and cannot imply a financial action", async ({ page }) => {
  await installAdminE2EIdentity(page);
  let queueReads = 0;
  let failNextQueueRead = false;
  const adminMutations: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/admin/") && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
      adminMutations.push(request.method() + " " + url.pathname);
    }
  });
  await page.route("**/api/admin/withdrawals", async route => {
    queueReads += 1;
    if (failNextQueueRead) {
      failNextQueueRead = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ ok: false, code: "QUEUE_UNAVAILABLE", msg: "无法刷新提现审核队列。" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, withdrawals: [{
        id: "E2E-WITHDRAWAL-001", uid: "e2e-user-001", coin: "USDT", amount: "25.00",
        fee: "1.00", network: "TRC20", address: "T-E2E-DESTINATION", status: "approved",
      }] }),
    });
  });

  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "提现队列" })).toBeVisible();
  await expect(page.getByText("E2E-WITHDRAWAL-001").filter({ visible: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "标记已付款" })).toBeDisabled();

  failNextQueueRead = true;
  await page.getByRole("button", { name: "刷新队列" }).click();
  await expect(page.getByRole("alert")).toContainText("无法刷新提现审核队列。");
  await expect(page.getByRole("alert")).not.toContainText("confirmed");
  expect(queueReads).toBeGreaterThan(1);
  expect(adminMutations).toEqual([]);
});

test("Admin KYC approval remains disabled without an uploaded document and secure preview", async ({ page }) => {
  await installAdminE2EIdentity(page);
  const adminMutations: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/admin/") && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
      adminMutations.push(request.method() + " " + url.pathname);
    }
  });
  await page.route("**/api/admin/withdrawals", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, withdrawals: [] }),
  }));
  let kycReads = 0;
  await page.route("**/api/admin/kyc", async route => {
    kycReads += 1;
    if (kycReads > 1) {
      await route.fulfill({
        status: 503, contentType: "application/json",
        body: JSON.stringify({ ok: false, code: "KYC_UNAVAILABLE", msg: "无法刷新身份审核队列。" }),
      });
      return;
    }
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ ok: true, kycs: [{
        uid: "e2e-user-kyc-001", email: "kyc-user@example.invalid", name: "QA KYC User",
        id_type: "passport", status: "pending", submitted_at: "2026-11-06T10:00:00.000Z",
        document_uploaded: false, document_url: undefined, document_preview_error: "Document image missing",
      }, {
        uid: "e2e-user-kyc-002", email: "preview-failed@example.invalid", name: "Preview Failed User",
        id_type: "national_id", status: "pending", submitted_at: "2026-11-06T11:00:00.000Z",
        document_uploaded: true, document_url: "https://storage.example.invalid/signed/kyc-document",
        document_preview_error: "Secure document preview could not be generated",
      }] }),
    });
  });

  await page.goto("/admin");
  await openAdminSection(page, "身份认证");
  await expect(page.getByRole("heading", { name: "身份审核" })).toBeVisible();
  await expect(page.getByText("QA KYC User")).toBeVisible();
  await expect(page.getByRole("button", { name: "批准" })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "批准" }).nth(0)).toBeDisabled();
  await expect(page.getByRole("button", { name: "批准" }).nth(1)).toBeDisabled();
  await expect(page.getByText("批准前必须上传身份证件。")).toBeVisible();
  await expect(page.getByText("Secure document preview could not be generated")).toBeVisible();
  await expect(page.getByRole("link", { name: "打开安全预览" })).toHaveCount(0);

  await page.getByRole("button", { name: "刷新队列" }).click();
  await expect(page.getByRole("alert")).toContainText("无法刷新身份审核队列。");
  await expect(page.getByText("QA KYC User")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "批准" })).toHaveCount(0);
  expect(kycReads).toBeGreaterThanOrEqual(2);
  expect(adminMutations).toEqual([]);
});

test("Admin payout retry restores the exact TxID after an ambiguous response and reload", async ({ page }) => {
  await installAdminE2EIdentity(page);
  let payoutAttempts = 0;
  let withdrawalReads = 0;
  await page.route("**/api/admin/withdrawals", async route => {
    withdrawalReads += 1;
    const completed = payoutAttempts >= 2;
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ ok: true, withdrawals: [{
        id: "E2E-PAYOUT-RETRY-001", uid: "e2e-user-payout", coin: "USDT",
        amount: "25.00", fee: "1.00", network: "TRC20",
        address: "T-E2E-PAYOUT", status: completed ? "completed" : "approved",
        payout_reference: completed ? "0xE2E-PAYOUT-TX-REFERENCE" : undefined,
      }] }),
    });
  });
  await page.route("**/api/admin/withdraw/mark-paid", async route => {
    payoutAttempts += 1;
    const body = route.request().postDataJSON();
    if (payoutAttempts === 1) {
      await route.fulfill({
        status: 503, contentType: "application/json",
        body: JSON.stringify({ ok: false, code: "UPSTREAM_UNAVAILABLE", msg: "Payout result is temporarily unavailable." }),
      });
      return;
    }
    expect(body).toMatchObject({ id: "E2E-PAYOUT-RETRY-001", reference: "0xE2E-PAYOUT-TX-REFERENCE" });
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({
        ok: true, status: "completed", duplicate: true,
        payout_reference: "0xE2E-PAYOUT-TX-REFERENCE", paid_at: "2026-11-07T02:00:00.000Z",
      }),
    });
  });

  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "提现队列" })).toBeVisible();
  await page.getByPlaceholder("必填交易哈希或付款凭证").fill("0xE2E-PAYOUT-TX-REFERENCE");
  await page.getByRole("button", { name: "标记已付款" }).click();
  await expect(page.getByRole("alert")).toContainText("The same reference has been saved.");

  await page.reload();
  await expect(page.getByRole("heading", { name: "提现队列" })).toBeVisible();
  await expect(page.getByPlaceholder("必填交易哈希或付款凭证")).toHaveValue("0xE2E-PAYOUT-TX-REFERENCE");
  await page.getByRole("button", { name: "标记已付款" }).click();
  await expect(page.getByRole("status")).toContainText("此付款凭证已记录。");
  await expect(page.getByText("已完成", { exact: true })).toBeVisible();
  expect(payoutAttempts).toBe(2);
  expect(withdrawalReads).toBeGreaterThanOrEqual(2);
});

test("Admin ignores an older audit page response after leaving and reopening the tab", async ({ page }) => {
  await installAdminE2EIdentity(page);
  let auditReads = 0;
  let releaseOlder: (() => void) | null = null;
  await page.route("**/api/admin/audit-logs?**", async route => {
    auditReads += 1;
    const before = new URL(route.request().url()).searchParams.get("before");
    if (before === "9001") {
      await new Promise<void>(resolve => { releaseOlder = resolve; });
      await route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({
          ok: true, source: "postgres_financial_audit_log", completeness: "postgres_canonical",
          logs: [{
            id: "E2E-AUDIT-STALE-OLDER", time: "2026-11-05T10:00:00.000Z",
            by: "e2e-admin-001", action: "manual_deposit_confirmed",
            uid: "e2e-user-stale", detail: "Stale older page response", postgres_sync_status: "synced",
          }],
          next_before: null,
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({
        ok: true, source: "postgres_financial_audit_log", completeness: "postgres_canonical",
        logs: [{
          id: auditReads === 1 ? "E2E-AUDIT-INITIAL" : "E2E-AUDIT-REOPENED",
          time: "2026-11-07T10:00:00.000Z", by: "e2e-admin-001",
          action: "manual_deposit_confirmed", uid: "e2e-user-new",
          detail: auditReads === 1 ? "Initial audit page" : "Reopened audit page",
          postgres_sync_status: "synced",
        }],
        next_before: auditReads === 1 ? "9001" : "8001",
      }),
    });
  });
  await page.route("**/api/admin/kyc", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, kycs: [] }),
  }));
  await page.route("**/api/admin/withdrawals", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, withdrawals: [] }),
  }));
  await page.route("**/api/admin/session", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      ok: true, user_id: "e2e-admin-001", status: "active", is_super_admin: false,
      permissions: ["withdrawals.read", "kyc.read", "financial_audit.read"],
    }),
  }));

  await page.goto("/admin");
  await openAdminSection(page, "审计日志");
  await expect(page.getByText("Initial audit page")).toBeVisible();
  await page.getByRole("button", { name: "加载更早记录" }).click();
  await expect.poll(() => releaseOlder !== null).toBe(true);
  await openAdminSection(page, "身份认证");
  await openAdminSection(page, "审计日志");
  await expect(page.getByText("Reopened audit page")).toBeVisible();
  releaseOlder?.();
  await expect(page.getByText("Stale older page response")).toHaveCount(0);
  await expect(page.getByText("Reopened audit page")).toBeVisible();
  expect(auditReads).toBe(3);
});

test("Admin legacy audit snapshot does not offer an unsupported cursor", async ({ page }) => {
  await installAdminE2EIdentity(page);
  await page.route("**/api/admin/audit-logs?**", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      ok: true, source: "btcbox_state", completeness: "state_document_retention_limited",
      logs: [{
        id: "AL1730950000abcdef", time: "2026-11-07T10:00:00.000Z",
        by: "e2e-admin-001", action: "manual_deposit_confirmed",
        uid: "e2e-user-legacy", detail: "Legacy audit fixture", postgres_sync_status: "local_only",
      }],
      next_before: "AL1730950000abcdef",
    }),
  }));
  await page.route("**/api/admin/kyc", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, kycs: [] }),
  }));
  await page.route("**/api/admin/withdrawals", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, withdrawals: [] }),
  }));
  await page.route("**/api/admin/session", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      ok: true, user_id: "e2e-admin-001", status: "active", is_super_admin: false,
      permissions: ["withdrawals.read", "kyc.read", "financial_audit.read"],
    }),
  }));

  await page.goto("/admin");
  await openAdminSection(page, "审计日志");
  await expect(page.getByText("Legacy audit fixture")).toBeVisible();
  await expect(page.getByText("旧快照不支持分页，历史保留范围有限。")).toBeVisible();
  await expect(page.getByRole("button", { name: "加载更早记录" })).toHaveCount(0);
});

test("Admin audit log loads older canonical pages without mixing sources", async ({ page }) => {
  await installAdminE2EIdentity(page);
  let auditReads = 0;
  const requestedUrls: string[] = [];
  await page.route("**/api/admin/audit-logs?**", async route => {
    auditReads += 1;
    requestedUrls.push(route.request().url());
    const olderPage = new URL(route.request().url()).searchParams.has("before");
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({
        ok: true, source: "postgres_financial_audit_log", completeness: "postgres_canonical",
        logs: olderPage ? [{
          id: "E2E-AUDIT-OLDER", time: "2026-11-06T10:00:00.000Z",
          by: "e2e-admin-001", action: "manual_deposit_confirmed",
          uid: "e2e-user-older", detail: "Older audit fixture", postgres_sync_status: "synced",
        }] : [{
          id: "E2E-AUDIT-NEWER", time: "2026-11-07T10:00:00.000Z",
          by: "e2e-admin-001", action: "manual_deposit_confirmed",
          uid: "e2e-user-newer", detail: "Newer audit fixture", postgres_sync_status: "synced",
        }],
        next_before: olderPage ? null : "9001",
      }),
    });
  });
  await page.route("**/api/admin/kyc", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, kycs: [] }),
  }));
  await page.route("**/api/admin/withdrawals", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, withdrawals: [] }),
  }));
  await page.route("**/api/admin/session", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      ok: true, user_id: "e2e-admin-001", status: "active", is_super_admin: false,
      permissions: ["withdrawals.read", "kyc.read", "financial_audit.read"],
    }),
  }));

  await page.goto("/admin");
  await openAdminSection(page, "审计日志");
  await expect(page.getByText("Newer audit fixture")).toBeVisible();
  await expect(page.getByRole("cell", { name: "E2E-AUDIT-NEWER" })).toBeVisible();
  await expect(page.getByText("PostgreSQL 完整记录")).toBeVisible();
  await page.getByRole("button", { name: "加载更早记录" }).click();
  await expect(page.getByText("Older audit fixture")).toBeVisible();
  await expect(page.getByText("Newer audit fixture")).toBeVisible();
  await expect(page.getByText("当前显示2 条当前来源的快照记录。")).toBeVisible();
  await expect(page.getByText("当前快照没有更早的记录。")).toBeVisible();
  expect(auditReads).toBe(2);
  expect(requestedUrls[1]).toContain("before=9001");
});

test("Admin audit reload failure clears stale records and resets source confidence", async ({ page }) => {
  await installAdminE2EIdentity(page);
  let auditReads = 0;
  let failNextAuditRead = false;
  await page.route("**/api/admin/audit-logs?**", async route => {
    auditReads += 1;
    if (!failNextAuditRead) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true, source: "postgres_financial_audit_log", completeness: "postgres_canonical",
          logs: [{
            id: "E2E-STALE-AUDIT", time: "2026-11-07T01:00:00.000Z",
            by: "e2e-admin-001", action: "manual_deposit_confirmed",
            uid: "e2e-user-001", detail: "E2E audit fixture", postgres_sync_status: "synced",
          }],
        }),
      });
      return;
    }
    await route.fulfill({
      status: 503,
      contentType: "application/json",
      body: JSON.stringify({ ok: false, code: "AUDIT_UNAVAILABLE", msg: "Audit log is temporarily unavailable." }),
    });
  });
  await page.route("**/api/admin/kyc", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, kycs: [] }),
  }));
  await page.route("**/api/admin/withdrawals", route => route.fulfill({
    status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, withdrawals: [] }),
  }));
  await page.route("**/api/admin/session", async route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true, user_id: "e2e-admin-001", status: "active", is_super_admin: false,
      permissions: ["withdrawals.read", "kyc.read", "financial_audit.read"],
    }),
  }));

  await page.goto("/admin");
  await openAdminSection(page, "审计日志");
  await expect(page.getByRole("heading", { name: "资金审计日志" })).toBeVisible();
  await expect(page.getByText("E2E audit fixture")).toBeVisible();
  await expect(page.getByText("PostgreSQL 完整记录")).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "事件编号" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "操作员编号" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "受影响用户编号" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "e2e-admin-001" })).toBeVisible();
  await expect(page.getByRole("cell", { name: "e2e-user-001" })).toBeVisible();
  failNextAuditRead = true;

  await openAdminSection(page, "身份认证");
  await expect(page.getByRole("heading", { name: "身份审核" })).toBeVisible();
  await openAdminSection(page, "审计日志");

  await expect(page.getByRole("alert")).toContainText("Audit log is temporarily unavailable.");
  await expect(page.getByText("E2E audit fixture")).toHaveCount(0);
  await expect(page.getByText("来源未知")).toBeVisible();
  expect(auditReads).toBeGreaterThanOrEqual(2);
});

test("Admin queue reload failure never leaves stale withdrawal actions visible", async ({ page }) => {
  await installAdminE2EIdentity(page);
  let queueReads = 0;
  let failNextQueueRead = false;
  await page.route("**/api/admin/withdrawals", async route => {
    queueReads += 1;
    if (failNextQueueRead) {
      failNextQueueRead = false;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ ok: false, code: "QUEUE_UNAVAILABLE", msg: "无法刷新提现审核队列。" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, withdrawals: [{
        id: "E2E-STALE-WITHDRAWAL", uid: "e2e-user-002", coin: "USDT", amount: "40.00",
        fee: "1.00", network: "TRC20", address: "T-E2E-STALE", status: "pending",
      }] }),
    });
  });
  await page.route("**/api/admin/kyc", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true, kycs: [] }),
  }));

  await page.goto("/admin");
  await expect(page.getByRole("heading", { name: "提现队列" })).toBeVisible();
  await expect(page.getByText("E2E-STALE-WITHDRAWAL").filter({ visible: true })).toBeVisible();

  await openAdminSection(page, "身份认证");
  await expect(page.getByRole("heading", { name: "身份审核" })).toBeVisible();
  failNextQueueRead = true;
  await openAdminSection(page, "提现");

  await expect(page.getByRole("alert")).toContainText("无法刷新提现审核队列。");
  await expect(page.getByText("E2E-STALE-WITHDRAWAL")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "批准" })).toHaveCount(0);
  expect(queueReads).toBeGreaterThanOrEqual(2);
});

test("trade chooser exposes exactly the four customer products (Spot/Seconds/Contract/Earn) without a Futures entry", async ({ page }) => {
  await page.route("**/api/market/pairs", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true, markets: [{
      base_asset: "BTC", quote_asset: "USDT", enabled: true,
      price_tick: "0.01", quantity_step: "0.00001", min_quantity: "0.00001", min_notional: "5",
    }] }),
  }));

  await page.goto("/trade-hub");
  await expect(page.getByRole("heading", { name: "Choose your trading mode" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Spot", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Seconds" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "BTC/USDT" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Earn", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Contract", exact: true })).toBeVisible();
  await expect(page.getByText("Futures", { exact: true })).toHaveCount(0);
  await expect(page.getByText("Unavailable", { exact: true })).toBeVisible();
  const earnEntry = page.locator('a[href="/earn"]:visible').last();
  await expect(earnEntry).toHaveAttribute("href", "/earn");

  // The Earn entrance is public; personal positions and any financial action remain login-gated.
  await earnEntry.click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "Welcome back", exact: true })).toBeVisible();
});


test("registration experience stays clear and usable on a narrow mobile viewport", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  await page.goto("/register");

  await expect(page.getByRole("heading", { name: "Create your BTCBOX account" })).toBeVisible();
  await expect(page.getByRole("banner")).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Primary navigation" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Wallet" })).toBeVisible();
  await page.getByRole("button", { name: "Wallet" }).click();
  await expect(page.getByRole("button", { name: "Connect Ethereum wallet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Solana wallet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create account with email" })).toBeVisible();
  await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
  const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }));
  expect(dimensions.content).toBeLessThanOrEqual(dimensions.viewport);
});

test("public preview landing page is available signed out with market data and registration entry points", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  const mutations: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/") && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) {
      mutations.push(request.method() + " " + url.pathname);
    }
  });
  await page.route("**/api/market", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, markets: [{ sym: "BTC", price: 65000, chg: 1.2, high: 66000, low: 64000, vol: "1000000", source: "coinbase" }], data: { BTC: { ts: Math.floor(Date.now() / 1000), providerTs: Math.floor(Date.now() / 1000), source: "coinbase" } } }),
  }));
  await page.route("**/api/kline?**", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, source: "coinbase", klines: [{ time: Date.now(), open: 64900, high: 65100, low: 64800, close: 65000, volume: 12 }] }),
  }));

  await page.goto("/home");
  await expect(page.getByRole("banner")).toBeVisible();
  await expect(page.locator("nav[aria-label='Primary navigation']").last()).toBeVisible();
  await expect(page.locator("section").first().locator("[aria-label='BTCBOX Exchange']")).toBeHidden();
  await expect(page.getByRole("button", { name: "Create account", exact: true }).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Market overview" })).toBeVisible();
  await expect(page.getByText(/Live market feed|Connecting/)).toBeVisible();
  await page.getByText("Market data", { exact: true }).click();
  await expect(page.getByText(/Server snapshot/)).toBeVisible();
  await expect(page.getByText("BTC/USDT", { exact: true }).first()).toBeVisible();
  const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }));
  expect(dimensions.content).toBeLessThanOrEqual(dimensions.viewport);
  expect(mutations).toEqual([]);
});


test("Admin user-detail failure clears the previously selected user's financial panel", async ({ page }) => {
  await installAdminE2EIdentity(page);
  await page.route("**/api/admin/session", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      ok: true, user_id: "e2e-admin-001", status: "active", is_super_admin: false,
      permissions: ["users.read", "deposits.read", "deposits.review"],
    }),
  }));
  await page.route("**/api/admin/users**", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, users: [
      { uid: "e2e-user-001", email: "first@example.invalid", frozen: false },
      { uid: "e2e-user-002", email: "second@example.invalid", frozen: false },
    ] }),
  }));
  let detailReads = 0;
  await page.route("**/api/admin/user?**", async route => {
    detailReads += 1;
    if (detailReads === 1) {
      await route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ ok: true, user: {
          uid: "e2e-user-001", email: "first@example.invalid", frozen: false,
          financial_balance_source: "postgres_financial_ledger",
          deposit_history_source: "postgres_financial_ledger",
          balances: { USDT: { free: "250.00", frozen: "0", usdt: "250.00", valuation_available: true } },
          deposit_history: [{ id: "E2E-DEPOSIT-001", coin: "USDT", network: "TRC20", amount: "250.00", status: "completed", reference: "E2E-TX-FIRST", time: "2026-11-07T01:00:00.000Z" }],
        } }),
      });
      return;
    }
    await route.fulfill({
      status: 503, contentType: "application/json",
      body: JSON.stringify({ ok: false, code: "USER_DETAIL_UNAVAILABLE", msg: "无法加载用户账户。" }),
    });
  });

  await page.goto("/admin");
  await openAdminSection(page, "用戶管理中心");
  await page.getByRole("button", { name: "查看", exact: true }).first().click();
  await expect(page.getByRole("cell", { name: "first@example.invalid" })).toBeVisible();
  await expect(page.getByText("E2E-DEPOSIT-001")).toBeVisible();
  await expect(page.getByText("E2E-TX-FIRST")).toBeVisible();
  await expect(page.getByText("账户快照包含最近 20 笔充值，完整资金事件请查看审计日志。")).toBeVisible();
  await expect(page.getByRole("cell", { name: "e2e-user-001" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);

  await page.getByRole("button", { name: "查看", exact: true }).nth(1).click();
  await expect(page.getByRole("alert")).toContainText("无法加载用户账户。");
  await expect(page.getByText("E2E-TX-FIRST")).toHaveCount(0);
  await expect(page.getByText("Available: 250.00")).toHaveCount(0);
  await expect(page.getByText("请选择用户以加载当前余额。")).toBeVisible();
  expect(detailReads).toBe(2);
});


test("Admin rapid user selection ignores an older detail response", async ({ page }) => {
  await installAdminE2EIdentity(page);
  await page.route("**/api/admin/session", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({
      ok: true, user_id: "e2e-admin-001", status: "active", is_super_admin: false,
      permissions: ["users.read", "deposits.read", "deposits.review"],
    }),
  }));
  await page.route("**/api/admin/users**", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, users: [
      { uid: "e2e-user-slow", email: "slow@example.invalid", frozen: false },
      { uid: "e2e-user-fast", email: "fast@example.invalid", frozen: false },
    ] }),
  }));
  let detailReads = 0;
  let releaseSlow: (() => void) | null = null;
  await page.route("**/api/admin/user?**", async route => {
    detailReads += 1;
    if (detailReads === 1) {
      await new Promise<void>(resolve => { releaseSlow = resolve; });
      await route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ ok: true, user: {
          uid: "e2e-user-slow", email: "slow@example.invalid", frozen: false,
          financial_balance_source: "postgres_financial_ledger",
          balances: { USDT: { free: "111.00", frozen: "0", usdt: "111.00", valuation_available: true } },
        } }),
      });
      return;
    }
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ ok: true, user: {
        uid: "e2e-user-fast", email: "fast@example.invalid", frozen: false,
        financial_balance_source: "postgres_financial_ledger",
        balances: { USDT: { free: "222.00", frozen: "0", usdt: "222.00", valuation_available: true } },
      } }),
    });
  });

  await page.goto("/admin");
  await openAdminSection(page, "用戶管理中心");
  await page.getByRole("button", { name: "查看", exact: true }).first().click();
  await expect.poll(() => detailReads).toBe(1);
  await page.getByRole("button", { name: "查看", exact: true }).nth(1).click();
  await expect(page.getByRole("cell", { name: "fast@example.invalid" })).toBeVisible();
  await expect(page.getByText("可用余额：222.00")).toBeVisible();

  if (!releaseSlow) throw new Error("The first user detail request did not start.");
  releaseSlow();
  await expect(page.getByRole("cell", { name: "fast@example.invalid" })).toBeVisible();
  await expect(page.getByText("可用余额：222.00")).toBeVisible();
  // The earlier user remains in the directory; only the selected detail panel must stay on the newer user.
  await expect(page.getByRole("cell", { name: "slow@example.invalid" })).toBeVisible();
  await expect(page.getByText("可用余额：111.00")).toHaveCount(0);
  expect(detailReads).toBe(2);
});

test("public preview distinguishes server snapshot time from upstream provider time", async ({ page }) => {
  const now = Math.floor(Date.now() / 1000);
  await page.route("**/api/market", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true,
      markets: [{ sym: "BTC", price: 65000, chg: 1.2, high: 66000, low: 64000, vol: "1000000", source: "coinbase" }],
      data: { BTC: { ts: now, providerTs: now - 10, source: "coinbase" } },
    }),
  }));

  await page.goto("/home");

  await page.getByText("Market data", { exact: true }).click();
  await expect(page.getByText(/Server snapshot ·/)).toBeVisible();
  await expect(page.getByLabel(/Provider snapshot coinbase .* \d+s ago/)).toBeVisible();
});

test("Admin ignores a withdrawal queue response from a tab opened earlier", async ({ page }) => {
  await installAdminE2EIdentity(page);
  let withdrawalReads = 0;
  let releaseOlder: (() => void) | null = null;
  await page.route("**/api/admin/withdrawals", async route => {
    withdrawalReads += 1;
    if (withdrawalReads === 1) {
      await new Promise<void>(resolve => { releaseOlder = resolve; });
      await route.fulfill({
        status: 200, contentType: "application/json",
        body: JSON.stringify({ ok: true, withdrawals: [{
          id: "E2E-WITHDRAWAL-STALE", uid: "e2e-old-user", coin: "USDT",
          amount: "10.00", fee: "1.00", network: "TRC20",
          address: "T-OLD", status: "approved",
        }] }),
      });
      return;
    }
    await route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ ok: true, withdrawals: [{
        id: "E2E-WITHDRAWAL-CURRENT", uid: "e2e-current-user", coin: "USDT",
        amount: "20.00", fee: "1.00", network: "TRC20",
        address: "T-CURRENT", status: "approved",
      }] }),
    });
  });
  await page.route("**/api/admin/kyc", route => route.fulfill({
    status: 200, contentType: "application/json",
    body: JSON.stringify({ ok: true, kycs: [] }),
  }));

  await page.goto("/admin");
  await expect.poll(() => releaseOlder !== null).toBe(true);
  await openAdminSection(page, "身份认证");
  await expect(page.getByRole("heading", { name: "身份审核" })).toBeVisible();
  await openAdminSection(page, "提现");
  await expect(page.getByText("E2E-WITHDRAWAL-CURRENT").filter({ visible: true })).toBeVisible();
  releaseOlder?.();
  await expect(page.getByText("E2E-WITHDRAWAL-STALE")).toHaveCount(0);
  await expect(page.getByText("E2E-WITHDRAWAL-CURRENT").filter({ visible: true })).toBeVisible();
  expect(withdrawalReads).toBeGreaterThanOrEqual(2);
});


test("registration layout adapts from mobile to desktop without losing the identity choices", async ({ page }) => {
  for (const viewport of [
    { width: 320, height: 780 },
    { width: 390, height: 844 },
    { width: 768, height: 900 },
    { width: 1440, height: 1000 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/register");
    await expect(page.getByRole("heading", { name: "Create your BTCBOX account" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Wallet" })).toBeVisible();
    await page.getByRole("button", { name: "Wallet" }).click();
    await expect(page.getByRole("button", { name: "Connect Ethereum wallet" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Connect Solana wallet" })).toBeVisible();
    await expect(page.getByTestId("auth-mode-switcher").getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Create account with email" })).toBeVisible();
    await expect(page.getByLabel("Username or email")).toHaveCount(0);
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      content: document.documentElement.scrollWidth,
    }));
    expect(dimensions.content, `registration overflow at ${viewport.width}px`).toBeLessThanOrEqual(dimensions.viewport);
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Create account with email" })).toBeVisible();
  }
});

test("public market preview remains responsive across mobile, tablet and desktop widths", async ({ page }) => {
  await page.route("**/api/market", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true,
      markets: [{ sym: "BTC", price: 65000, chg: 1.2, high: 66000, low: 64000, vol: "1000000", source: "coinbase" }],
      data: { BTC: { ts: Math.floor(Date.now() / 1000), providerTs: Math.floor(Date.now() / 1000), source: "coinbase" } },
    }),
  }));
  await page.route("**/api/kline?**", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({ ok: true, source: "coinbase", klines: [{ time: Date.now(), open: 64900, high: 65100, low: 64800, close: 65000, volume: 12 }] }),
  }));

  for (const viewport of [
    { width: 320, height: 780 },
    { width: 375, height: 812 },
    { width: 768, height: 900 },
    { width: 1024, height: 900 },
    { width: 1440, height: 1000 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/home");
    await expect(page.getByRole("heading", { name: "Market overview" })).toBeVisible();
    await expect(page.locator("p:visible").filter({ hasText: "BTC/USDT" }).first()).toBeVisible();
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      content: document.documentElement.scrollWidth,
    }));
    expect(dimensions.content, `public preview overflow at ${viewport.width}px`).toBeLessThanOrEqual(dimensions.viewport);
  }
});



test("unknown wallet provider availability fails closed", async ({ page }) => {
  await page.route("**/api/auth-client-config", route => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      ok: true,
      supabase_url: "https://btcbox-e2e.invalid",
      publishable_key: "e2e-anon-key-not-valid-for-production",
      google_enabled: false,
      wallet_enabled: null,
    }),
  }));
  await page.goto("/register");
  await expect(page.getByRole("button", { name: "Wallet", exact: true })).toBeDisabled();
});

test("Google and Wallet provider entries have matching dimensions and responsive layout", async ({ page }) => {
  for (const viewport of [
    { width: 320, height: 780 },
    { width: 360, height: 780 },
    { width: 375, height: 812 },
    { width: 390, height: 844 },
    { width: 768, height: 900 },
    { width: 1440, height: 1000 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/register");
    const entries = page.getByTestId("auth-provider-buttons").getByRole("button");
    await expect(entries).toHaveCount(2);
    const google = await entries.nth(0).boundingBox();
    const wallet = await entries.nth(1).boundingBox();
    expect(google).not.toBeNull();
    expect(wallet).not.toBeNull();
    expect(Math.abs(google!.height - wallet!.height)).toBeLessThanOrEqual(1);
    expect(Math.abs(google!.width - wallet!.width)).toBeLessThanOrEqual(1);
    if (viewport.width < 360) {
      expect(wallet!.y).toBeGreaterThan(google!.y);
    } else {
      expect(Math.abs(google!.y - wallet!.y)).toBeLessThanOrEqual(1);
      expect(wallet!.x).toBeGreaterThan(google!.x);
    }
    const dimensions = await page.evaluate(() => ({ viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth }));
    expect(dimensions.content).toBeLessThanOrEqual(dimensions.viewport);
  }
});

test("language preference updates the document locale and persists across reloads", async ({ page }) => {
  await page.goto("/home");
  await expect.poll(() => page.locator("html").getAttribute("lang")).toBe("en-US");

  await page.getByRole("button", { name: "Language" }).click();
  await page.getByRole("dialog").getByRole("option", { name: "日本語" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "ja-JP");
  await expect(page.getByRole("heading", { name: "マーケット概要", exact: true })).toBeVisible();

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "ja-JP");
  await expect(page.getByRole("button", { name: "言語" })).toContainText("日本語");
  await expect(page.getByRole("heading", { name: "マーケット概要", exact: true })).toBeVisible();
});

test("a first-time visitor sees Japanese and can switch to another language", async ({ page }) => {
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem("btcbox-first-visit-test")) {
      window.localStorage.removeItem("btcbox-language");
      window.sessionStorage.setItem("btcbox-first-visit-test", "1");
    }
  });
  await page.goto("/home");

  await expect(page.locator("html")).toHaveAttribute("lang", "ja-JP");
  await expect(page.getByRole("heading", { name: "マーケット概要", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "言語" }).click();
  await page.getByRole("dialog").getByRole("option", { name: "Deutsch" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "de-DE");
  await expect(page.getByRole("heading", { name: "Marktübersicht", exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Sprache" })).toContainText("Deutsch");
});


test("login screen switches to native Japanese copy without changing authentication controls", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "Language" }).click();
  await page.getByRole("dialog").getByRole("option", { name: "日本語" }).click();

  await expect(page.locator("html")).toHaveAttribute("lang", "ja-JP");
  await expect(page.getByRole("heading", { name: "お帰りなさい", exact: true })).toBeVisible();
  await expect(page.getByLabel("ユーザー名またはメールアドレス")).toBeVisible();
  await expect(page.getByLabel("パスワード", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "ログイン", exact: true })).toBeVisible();
  await expect(page.getByText("Googleログインは一時的に利用できません。")).toBeVisible();

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "ja-JP");
  await expect(page.getByRole("button", { name: "言語" })).toContainText("日本語");
  await expect(page.getByRole("heading", { name: "お帰りなさい", exact: true })).toBeVisible();
});

test("Admin mobile disclosure preserves full labels and reaches the last section @routing", async ({ page }) => {
  await installAdminE2EIdentity(page);
  await page.route("**/api/admin/session", route => route.fulfill({ json: { ok: true, user_id: "e2e-admin-001", status: "active", is_super_admin: true, permissions: [] } }));
  await page.route("**/api/admin/stats", route => route.fulfill({ json: { ok: true, total_users: 0, pending_withdrawals: 0, pending_kyc: 0 } }));
  await page.route("**/api/admin/admins", route => route.fulfill({ json: { ok: true, admins: [] } }));
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/admin");
    const toggle = page.getByRole("button", { name: "管理功能" });
    const nav = page.getByRole("navigation", { name: "管理功能" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(nav).toBeHidden();
    await toggle.click();
    await expect(nav.getByRole("button", { name: "用戶管理中心", exact: true })).toBeVisible();
    const last = nav.getByRole("button", { name: "管理员", exact: true });
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
    expect(await nav.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(await nav.evaluate(element => element.clientWidth));
    await last.click();
    await expect(page.getByRole("heading", { name: "管理员", level: 2, exact: true })).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

test('Admin session expiration is translated without hiding the denial', async ({page}) => {
  await installAdminE2EIdentity(page);
  await page.route('**/api/admin/session',route=>route.fulfill({status:401,json:{ok:false,code:'AUTH_REQUIRED',msg:'Your sign-in session has expired. Please sign in again.'}}));
  await page.goto('/admin');
  await expect(page.getByText('登录会话已过期，请重新登录。')).toBeVisible();
  await expect(page.getByRole('heading',{name:'管理控制台'})).toHaveCount(0);
});

test('Japanese account descriptions use the selected customer language', async ({page}) => {
  await page.addInitScript(()=>localStorage.setItem('btcbox-language','ja'));
  await page.route('**/api/account',route=>route.fulfill({json:authenticatedAccountFixture}));
  await page.goto('/me');
  await expect(page.getByText('BTCBOXのカスタマーサポートにお問い合わせください。')).toBeVisible();
  await expect(page.getByText('ログイン方法とアカウントのセキュリティを管理します。')).toBeVisible();
  await expect(page.getByText('Contact the BTCBOX support team.',{exact:true})).toHaveCount(0);
});


test("homepage authentication opens an in-place dialog and mode switches stay inside it", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/home");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Welcome back", exact: true })).toBeVisible();
  await dialog.getByTestId("auth-mode-switcher").getByRole("button", { name: "Create account", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Create your BTCBOX account" })).toBeVisible();
  await expect(dialog.getByLabel("Email")).toBeVisible();
  await expect(page).toHaveURL(/\/home$/);

  await dialog.getByTestId("auth-mode-switcher").getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Welcome back", exact: true })).toBeVisible();
  await expect(dialog).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  const signInOpener = page.getByRole("button", { name: "Sign in", exact: true }).first();
  await expect(signInOpener).toBeFocused();

  await signInOpener.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("link", { name: "Explore markets" }).click();
  await expect(page).toHaveURL(/\/markets$/);
  await expect(dialog).toBeHidden();
});


test("@routing standalone auth routes survive direct navigation, refresh and trailing slashes on narrow screens", async ({ page }) => {
  for (const width of [320, 375]) {
    await page.setViewportSize({ width, height: 812 });
    for (const [path, heading] of [
      ["/login", "Welcome back"],
      ["/login/", "Welcome back"],
      ["/register", "Create your BTCBOX account"],
      ["/register/", "Create your BTCBOX account"],
    ] as const) {
      await page.goto(path);
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
      await expect(page.getByRole("banner")).toHaveCount(0);
      await expect(page.getByRole("navigation", { name: "Primary navigation" })).toHaveCount(0);
      const widthBeforeReload = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(widthBeforeReload, `horizontal overflow at ${width}px on ${path}`).toBeLessThanOrEqual(0);
      await page.reload();
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
      const widthAfterReload = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(widthAfterReload, `horizontal overflow after reload at ${width}px on ${path}`).toBeLessThanOrEqual(0);
    }
  }
});

test("@routing admin nested paths keep the admin application and Chinese locale", async ({ page }) => {
  await page.goto("/admin/audit");
  await expect(page).toHaveURL(/\/admin\/audit$/);
  await expect(page.getByRole("heading", { name: "欢迎回来", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "钱包" })).toBeVisible();
});

test("@routing spot terminal direct URL and browser refresh preserve the terminal route", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto("/trade/BTCUSDT");
  await expect(page.locator('main[data-terminal-route="true"]')).toBeVisible();
  await expect(page).toHaveURL(/\/trade\/BTCUSDT$/);
  await page.reload();
  await expect(page.locator('main[data-terminal-route="true"]')).toBeVisible();
  await expect(page).toHaveURL(/\/trade\/BTCUSDT$/);
});

test("@routing unknown paths resolve to the explicit 404 page", async ({ page }) => {
  await page.goto("/this-route-does-not-exist");
  await expect(page.getByRole("heading", { name: "Page not found", exact: true })).toBeVisible();
});

test("My account stays usable while scrolling and names the verified sign-in method @routing", async ({ page }, info) => {
  const phone = info.project.name === "mobile-chromium";
  await page.setViewportSize({ width: phone ? 320 : 1280, height: phone ? 600 : 500 });
  await page.route("**/api/account", route => route.fulfill({ json: {
    ...authenticatedAccountFixture, username: "", email: "my-fixture@example.invalid",
    auth_providers: ["google"], kyc: { status: "rejected" },
  } }));
  await page.route("**/api/chat/unread", route => route.fulfill({ json: { ok: true, unread: 2 } }));
  await page.goto("/me");
  const main = page.getByRole("main");
  await expect(main.getByText("my-fixture@example.invalid", { exact: true })).toHaveCount(1);
  await expect(main.getByText(/\*\*\*/)).toHaveCount(0);
  await expect(main.getByLabel("Unread support replies")).toHaveText("2");
  await expect(main.getByRole("link", { name: /Linked sign-in methods Google/ })).toBeVisible();
  const nextSteps = await main.locator('a[href="/orders"],a[href="/withdraw/history"],a[href="/support"],a[href="/kyc"]').allTextContents();
  expect(nextSteps.slice(0, 4)).toEqual(["Orders", "Withdrawal history", "Support2", "VerificationRejected"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(phone ? 320 : 1280);
  const signOut = main.getByRole("button", { name: "Sign out", exact: true });
  if (phone) {
    const client = await page.context().newCDPSession(page);
    const nav = page.getByRole("navigation", { name: "Primary navigation" });
    await expect(nav).toBeVisible();
    const bottom = (await nav.boundingBox())!.y;
    const x = 265, y = Math.floor(bottom - 44);
    for (let swipe=0; swipe<3; swipe++) {
      await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x,y }] });
      for (let offset=45;offset<=315;offset+=45) {
        await client.send("Input.dispatchTouchEvent", { type:"touchMove", touchPoints:[{ x,y:y-offset }] });
        await new Promise(resolve=>setTimeout(resolve, 16));
      }
      await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    await expect.poll(() => main.evaluate(el => el.scrollTop)).toBeGreaterThan(40);
    // As well as scrolling, a keyboard-focused action must stay clear of the dock.
    await signOut.focus();
    await expect(signOut).toBeFocused();
    expect((await signOut.boundingBox())!.y + (await signOut.boundingBox())!.height).toBeLessThanOrEqual(bottom);
  } else {
    const box = (await main.boundingBox())!;
    await page.mouse.move(box.x + box.width/2, box.y + box.height/2);
    const bottom = (await signOut.boundingBox())!;
    await page.mouse.wheel(0, Math.ceil(Math.max(90, bottom.y + bottom.height - (box.y + box.height) + 28)));
    await expect.poll(() => main.evaluate(el => el.scrollTop)).toBeGreaterThan(40);
    await expect(signOut).toBeInViewport({ ratio: 1 });
  }
});

test("My account uses a shortened wallet identity without duplicating UID @routing", async ({ page }) => {
  await page.route("**/api/account", route => route.fulfill({ json: {
    ...authenticatedAccountFixture, username:"", email:"", uid:"wallet-fixture-uid", has_login_password:false,
    wallet_address:"0x1234567890abcdef1234567890abcdeffe1234", auth_providers:["web3"],
  } }));
  await page.goto("/me");
  const main = page.getByRole("main");
  await expect(main.getByText("0x1234…1234", { exact:true })).toBeVisible();
  await expect(main.getByText("wallet-fixture-uid", { exact:true })).toBeVisible();
  await expect(main.getByRole("link", { name:/Linked sign-in methods Wallet/ })).toBeVisible();
});

test("My account leads to distinct support, FAQ, and platform information @routing", async ({ page }, info) => {
  if (info.project.name === "mobile-chromium") await page.setViewportSize({ width: 320, height: 700 });
  const writes: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/") && request.method() !== "GET") writes.push(request.url());
  });
  await page.route("**/api/support/faq", route => route.fulfill({ json: { ok: true, entries: [{
    id: "synthetic-help", question: "Synthetic help topic", answer: "Synthetic answer about finding history", order: 1,
  }] } }));
  await page.goto("/me");
  await page.getByRole("main").getByRole("link", { name: "Support", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Customer support", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in to contact support" })).toHaveAttribute("href", "/login");
  await expect(page.getByRole("heading", { name: "Frequently asked questions", exact: true })).toHaveCount(0);
  await page.getByRole("link", { name: "Frequently asked questions", exact: true }).click();
  await expect(page).toHaveURL(/\/support\/help$/);
  await expect(page.getByRole("heading", { name: "Frequently asked questions", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in to contact support" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "BTCBOX Help Center", exact: true })).toHaveCount(0);
  const question = page.getByRole("button", { name: "Synthetic help topic", exact: true });
  const answer = page.getByText("Synthetic answer about finding history", { exact: true });
  await expect(question).toHaveAttribute("aria-expanded", "false");
  await expect(answer).toHaveCount(0);
  await question.click();
  await expect(answer).toBeVisible();
  await page.getByRole("link", { name: "Trust centre", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Trust centre", exact: true })).toBeVisible();
  for (const href of ["/security", "/transparency", "/fees", "/rules", "/risk"]) {
    await expect(page.locator(`a[href="${href}"]`).filter({ visible: true })).toHaveCount(1);
  }
  await page.getByRole("link", { name: "Back", exact: true }).click();
  await expect(page).toHaveURL(/\/support\/help$/);
  await page.getByRole("link", {name:"Back",exact:true}).click();
  await expect(page).toHaveURL(/\/support$/);
  expect(writes).toEqual([]);
});

test("signed-in support keeps the conversation separate from unavailable public help @routing", async ({ page }, info) => {
  if (info.project.name === "mobile-chromium") await page.setViewportSize({ width: 320, height: 700 });
  await page.route("**/api/account", route => route.fulfill({ json: authenticatedAccountFixture }));
  await page.route("**/api/support/messages", route => route.fulfill({ json: { ok: true, messages: [{
    id: "not-a-real-message", from: "admin", content: "Synthetic support reply", time: "2026-11-03T00:00:00Z",
  }] } }));
  let helpReads = 0;
  await page.route("**/api/support/faq", route => { helpReads++; return route.fulfill({ status: 503, json: { ok: false } }); });
  await page.goto("/support");
  const chat = page.getByRole("log", { name: "Your conversation", exact: true });
  const help = page.getByRole("region", { name: "Frequently asked questions", exact: true });
  await expect(chat.getByText("Synthetic support reply", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Type your message (1–2,000 characters)", exact: true })).toBeEnabled();
  await expect(help).toHaveCount(0);
  expect(helpReads).toBe(0);
  await page.getByRole("link", { name: "Frequently asked questions", exact: true }).click();
  await expect(help.getByRole("alert")).toContainText("Help articles could not be loaded.");
  await expect(chat).toHaveCount(0);
  expect(helpReads).toBe(1);
});

test("asset and My actions keep their icon labels, hit areas, and destinations @routing", async ({ page }, info) => {
  const mobile=info.project.name==="mobile-chromium";
  const width=mobile?390:1440;
  await page.setViewportSize({width,height:900});
  await page.route("**/api/account",route=>route.fulfill({json:{...authenticatedAccountFixture,valuation_complete:true,totalUsdt:"1554.81"}}));
  await page.goto("/assets");
  const total=page.getByRole("region",{name:"Estimated total value"});
  await expect(total.getByText("1,554.81",{exact:true})).toBeVisible();
  const eye=total.getByRole("button",{name:"Toggle balance visibility"});
  expect((await eye.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  const actions=page.getByTestId("asset-primary-actions");
  for(const [label,path,tone] of [["Deposit","/deposit","deposit"],["Withdraw","/withdraw","withdraw"],["Convert","/convert","convert"],["Earn","/earn","earn"]]){
    const link=actions.getByRole("link",{name:label,exact:true});
    await expect(link).toHaveAttribute("href",path);
    await expect(link.locator("[data-tone="+tone+"]")).toBeVisible();
    expect((await link.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  }
  if(process.env.BTC_UI_SCREENSHOTS)await page.getByRole("main").screenshot({path:info.outputPath("assets.png")});
  await page.goto("/me");
  const avatar=page.getByTestId("my-account-avatar");
  await expect(avatar).toHaveText("Q");
  await expect(avatar).toHaveAttribute("aria-hidden","true");
  const main=page.getByRole("main");
  await expect(main.getByRole("link",{name:"Withdrawal history",exact:true})).toHaveAttribute("href","/withdraw/history");
  const support=main.getByRole("link",{name:"Support",exact:true});
  const gift=main.getByRole("link",{name:"Referral & Rewards",exact:true});
  await expect(support.locator('[data-account-icon="/support"] svg')).toBeVisible();
  await expect(gift.locator('[data-account-icon="/rewards"] svg')).toBeVisible();
  const copy=main.getByRole("button",{name:"Copy",exact:true});
  await expect(copy).toHaveText("");
  expect((await copy.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{
    configurable:true, value:{writeText:async(value:string)=>{document.body.dataset.copiedUid=value;}},
  }));
  await copy.click();
  await expect(main.getByRole("status").filter({hasText:"Copied"})).toHaveCount(1);
  await expect(page.locator("body")).toHaveAttribute("data-copied-uid","e2e-user-001");
  if(process.env.BTC_UI_SCREENSHOTS)await main.screenshot({path:info.outputPath("my.png")});
});

test("Earn shows unique products, preserves real terms and selects without submitting @routing", async ({page},info)=>{
  const mobile=info.project.name==="mobile-chromium";
  const width=mobile?320:1440;
  await page.setViewportSize({width,height:900});
  await page.route("**/api/account",route=>route.fulfill({json:authenticatedAccountFixture}));
  const mutations:string[]=[];
  await page.route("**/api/earn",route=>{
    if(route.request().method()!=="GET")mutations.push(route.request().method());
    return route.fulfill({json:{ok:false}});
  });
  await page.route("**/api/earn/products",route=>route.fulfill({json:{
    ok:true,actions_enabled:true,products:[
      {product_id:"btc-fixture",asset:"BTC",product_type:"demand",apy_percent:"2.8",term_days:0,early_fee_percent:"0",amount_scale:8},
      {product_id:"eth-fixture",asset:"ETH",product_type:"fixed",apy_percent:"3.5",term_days:30,early_fee_percent:"1.25",amount_scale:8},
      {product_id:"usdt-fixture",asset:"USDT",product_type:"demand",apy_percent:"5.2",term_days:0,early_fee_percent:"0",amount_scale:2},
    ],
  }}));
  await page.goto("/earn");
  const catalog=page.getByTestId("earn-product-list");
  await expect(catalog.getByRole("listitem")).toHaveCount(3);
  await expect(page.getByRole("heading",{name:"Available products",exact:true})).toHaveCount(1);
  await expect(page.getByText("Live catalog entries",{exact:true})).toHaveCount(0);
  await expect(catalog.getByRole("listitem").first()).toContainText("2.8%");
  const fixed=catalog.getByRole("listitem").nth(1);
  await expect(fixed).toContainText("30 days");
  await expect(fixed).toContainText("1.25%");
  await fixed.getByRole("button",{name:"Select",exact:true}).click();
  await expect(fixed.getByRole("button",{name:"Selected",exact:true})).toHaveAttribute("aria-pressed","true");
  await expect(page.getByRole("combobox",{name:"Product"})).toHaveValue("eth-fixture");
  expect(mutations).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  if(process.env.BTC_UI_SCREENSHOTS)await page.getByRole("main").screenshot({path:info.outputPath("earn.png")});
});

test("Rewards distinguishes closed, unavailable, and real eligible account data @routing", async ({page},info)=>{
  await page.setViewportSize({width:info.project.name==="mobile-chromium"?320:1440,height:850});
  await page.route("**/api/account",route=>route.fulfill({json:authenticatedAccountFixture}));
  let state:"closed"|"error"|"eligible"="closed", historyReads=0;
  await page.route("**/api/referral/profile",route=>{
    if(state==="closed")return route.fulfill({status:501,json:{ok:false,available:false,code:"REFERRAL_NOT_ENABLED"}});
    if(state==="error")return route.fulfill({status:503,json:{ok:false}});
    return route.fulfill({json:{ok:true,profile:{invite_code:"FIXTURE",total_earned:"12.50",asset:"USDT",direct_count:2}}});
  });
  await page.route("**/api/referral/commissions",route=>{
    historyReads++;
    return route.fulfill({json:{ok:true,records:[{id:"record-fixture",time:"2026-01-01T00:00:00Z",asset:"USDT",amount:"12.50",status:"settled",level:1}]}});
  });
  await page.goto("/me");
  const main=page.getByRole("main");
  await main.getByRole("link",{name:"Referral & Rewards",exact:true}).click();
  await expect(main.getByRole("heading",{name:"Referral rewards are not open yet"})).toBeVisible();
  await expect(main.getByRole("link",{name:"Contact support"})).toHaveAttribute("href","/support");
  await expect(main.getByRole("heading",{name:"Reward records"})).toHaveCount(0);
  expect(historyReads).toBe(0);
  if(process.env.BTC_UI_SCREENSHOTS)await main.screenshot({path:info.outputPath("rewards-closed.png"),animations:"disabled"});
  state="error";
  await page.reload();
  await expect(main.getByRole("alert")).toHaveText("Reward information is temporarily unavailable.");
  await expect(main.getByRole("heading",{name:"Referral rewards are not open yet"})).toHaveCount(0);
  state="eligible";
  await main.getByRole("button",{name:"Try again"}).click();
  await expect(main.getByRole("heading",{name:"Invite",exact:true})).toBeVisible();
  await expect(main.getByText("FIXTURE",{exact:true})).toBeVisible();
  await expect(main.getByText("12.50 USDT",{exact:true})).toHaveCount(2);
  const copies=main.getByRole("button",{name:"Copy",exact:true});
  await expect(copies).toHaveCount(2);
  await expect(copies.first()).toHaveAccessibleDescription("Your invite code");
  await expect(copies.last()).toHaveAccessibleDescription("Invite link");
  await expect(copies.first()).toHaveText("");
  await expect(main.getByText("Settled",{exact:true})).toBeVisible();
  await expect(main.getByText("0",{exact:true})).toHaveCount(0);
  expect(historyReads).toBe(1);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
});
