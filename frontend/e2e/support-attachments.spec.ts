import { expect, test, type Page } from "@playwright/test";

const fixturePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jqS0AAAAASUVORK5CYII=", "base64");
const fixtureAttachment = { mime_type: "image/png", size_bytes: fixturePng.byteLength, data_base64: fixturePng.toString("base64") };
const timestamp = "2026-12-01T12:00:00Z";

async function fixture(page: Page, origin: string, upload: boolean, admin = false) {
  let pictureSent = false;
  const writes: Array<Record<string, unknown>> = [];
  const imageReads: string[] = [];
  await page.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith("/api/")) return route.continue();
    if (url.pathname === "/api/auth-client-config") return route.fulfill({ json: {
      ok: true, supabase_url: "https://btcbox-e2e.invalid", publishable_key: "e2e-public-placeholder", google_enabled: false, wallet_enabled: false,
    } });
    if (url.pathname === "/api/account") return route.fulfill({ json: {
      ok: true, uid: admin ? "support-staff-fixture" : "support-customer-fixture", email: "", balances: {}, unpriced_assets: [],
    } });
    if (url.pathname === "/api/support/messages" || url.pathname === "/api/admin/support/messages") {
      const messages = [
        { id: "text-history-1", from: "admin", content: "Existing conversation message", time: timestamp, uid: "support-customer-fixture" },
        ...((pictureSent || admin) ? [{ id: "photo-history-1", from: "user", content: "Offline screenshot", time: timestamp, uid: "support-customer-fixture", attachment: {
          mime_type: fixtureAttachment.mime_type, size_bytes: fixtureAttachment.size_bytes,
        } }] : []),
        ...(admin ? [{ id:"second-user-message",uid:"second-customer-fixture",from:"user",content:"Second isolated conversation",time:timestamp }] : []),
      ];
      return route.fulfill({ json: { ok: true, messages, attachment_upload_enabled: upload, attachment_max_bytes: 716800 } });
    }
    if (url.pathname === "/api/support/chat") {
      const body = request.postDataJSON() as Record<string, unknown>;
      writes.push(body);
      if (upload && writes.length === 1) return route.fulfill({ status: 503, json: { ok: false, msg: "Unable to reach BTCBOX support. Please try again." } });
      pictureSent = !!body.attachment;
      return route.fulfill({ json: { ok: true, message_id: pictureSent ? "photo-history-1" : "text-sent", time: timestamp } });
    }
    if (url.pathname === "/api/support/attachment" || url.pathname === "/api/admin/support/attachment") {
      expect(url.searchParams.get("message_id")).toBe("photo-history-1");
      if (admin) {
        expect(url.searchParams.get("uid")).toBe("support-customer-fixture");
        expect(request.headers().authorization).toBe("Bearer e2e-support-admin-token");
      } else {
        expect(url.searchParams.has("uid")).toBe(false);
      }
      imageReads.push(url.pathname);
      return route.fulfill({ json: { ok: true, attachment: fixtureAttachment } });
    }
    if (url.pathname === "/api/admin/session") return route.fulfill({ json: {
      ok: true, user_id: "support-staff-fixture", status: "active", is_super_admin: false, permissions: ["support.read"],
    } });
    return route.fulfill({ status: 404, json: { ok: false } });
  });
  return { writes, imageReads };
}

test("customer support preserves existing text chat with uploads switched off @routing", async ({ page, baseURL }) => {
  const { writes, imageReads } = await fixture(page, new URL(baseURL!).origin, false);
  await page.goto("/support/chat");
  await expect(page.getByText("Existing conversation message")).toBeVisible();
  await expect(page.getByLabel("Attach photo")).toHaveCount(0);
  await page.getByRole("textbox").fill("A normal support message");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toMatchObject({ content: "A normal support message", request_id: expect.any(String) });
  expect(writes[0]).not.toHaveProperty("attachment");
  expect(imageReads).toEqual([]);
});

test("customer support sends a private image and retries identical bytes after an uncertain result @routing", async ({ page, baseURL }) => {
  const { writes, imageReads } = await fixture(page, new URL(baseURL!).origin, true);
  await page.goto("/support/chat");
  await expect(page.getByText("Existing conversation message")).toBeVisible();
  const picker = page.getByLabel("Attach photo");
  await picker.setInputFiles({ name: "not-an-image.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg/>") });
  await expect(page.getByRole("alert")).toHaveText("Choose a JPEG, PNG or WebP image under 8 MB.");
  await picker.setInputFiles({ name: "never-send-this-original-name.png", mimeType: "image/png", buffer: fixturePng });
  await expect(page.getByText("Photo attachment", { exact: true })).toBeVisible();
  await page.getByRole("textbox").fill("Offline screenshot");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Unable to reach BTCBOX support. Please try again.");
  await page.getByRole("button", { name: "Retry same request", exact: true }).click();
  await expect(page.getByRole("button", { name: "Open secure image" })).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[1]).toMatchObject({ attachment: { mime_type: "image/jpeg", data_base64: expect.any(String) }, content: "Offline screenshot" });
  expect(JSON.stringify(writes[1])).not.toContain("never-send-this-original-name");
  expect(imageReads).toEqual([]);
  await page.getByRole("button", { name: "Open secure image" }).click();
  const image = page.getByRole("img", { name: "Photo attachment" });
  await expect(image).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect(imageReads).toEqual(["/api/support/attachment"]);
});

test("authorized support staff view the image from the selected thread @routing", async ({ page, baseURL }, info) => {
  await page.addInitScript(() => {
    localStorage.setItem("sb-btcbox-e2e-auth-token", JSON.stringify({
      access_token: "e2e-support-admin-token", token_type: "bearer", expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: "e2e-offline-refresh",
      user: { id: "support-staff-fixture", aud: "authenticated", role: "authenticated", app_metadata: { provider: "google" }, user_metadata: {} },
    }));
  });
  const { imageReads } = await fixture(page, new URL(baseURL!).origin, true, true);
  await page.goto("/admin");
  const customer = page.getByRole("button", { name: "support-customer-fixture", exact: true });
  await customer.click();
  const view = page.getByRole("button", { name: "打开安全图片" });
  await expect(view).toBeVisible();
  expect(imageReads).toEqual([]);
  await view.click();
  await expect(page.getByRole("img", { name: "图片附件" })).toHaveAttribute("src", /^blob:/);
  expect(imageReads).toEqual(["/api/admin/support/attachment"]);
  if (info.project.name === "mobile-chromium") await page.getByTestId("admin-support-inbox").getByRole("button", { name: /返回/ }).click();
  await page.getByRole("button", { name: "second-customer-fixture", exact: true }).click();
  await expect(page.getByText("Second isolated conversation", { exact: true }).last()).toBeVisible();
  await expect(page.getByRole("img", { name: "图片附件" })).toHaveCount(0);
  expect(imageReads).toEqual(["/api/admin/support/attachment"]);
});
