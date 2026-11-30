import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { expect, type Page, test } from "@playwright/test";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const PASSWORD = "Demo1234!";

// Reset the demo tenants (the join flow writes to them) and make sure the demo
// logins exist in the REAL Supabase project and are linked (idempotent).
test.beforeAll(() => {
  // Seeding over the Supabase pooler takes a few minutes.
  test.setTimeout(600_000);
  execSync("SSOS_SEED_SUCCESS_DEMO=1 pnpm db:seed && pnpm auth:seed", { cwd: REPO_ROOT, stdio: "ignore" });
});

async function signIn(page: Page, email: string) {
  await page.goto("/sign-in");
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(PASSWORD);
  await page.locator('form button[type="submit"]').click();
}

test("admin.tirane signs in, sees the Albanian dashboard and opens people", async ({ page }) => {
  await signIn(page, "admin.tirane@demo.ssos.test");
  await expect(page).toHaveURL(/\/t\/liceu-demo-tirane$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "sq");
  await expect(page.getByTestId("school-name")).toHaveText("Liceu Demo Tiranë");
  await expect(page.getByTestId("dashboard-title")).toContainText("Mirë se vini");
  await expect(page.getByTestId("count-students")).toHaveText("30");
  await expect(page.getByTestId("count-teachers")).toHaveText("6");
  await expect(page.getByTestId("count-parents")).toHaveText("20");
  await expect(page.getByTestId("count-classes")).toHaveText("3");

  await page.getByTestId("open-people").click();
  await expect(page).toHaveURL(/\/people$/);
  await expect(page.getByTestId("person-row")).toHaveCount(56);
  await page.getByTestId("tab-teacher").click();
  await expect(page.getByTestId("person-row")).toHaveCount(6);
});

test("a parent sees only their own children", async ({ page }) => {
  await signIn(page, "parent.tirane@demo.ssos.test");
  await expect(page).toHaveURL(/\/t\/liceu-demo-tirane$/);
  await expect(page.getByTestId("summary-cards")).toHaveCount(0);
  await page.goto("/t/liceu-demo-tirane/people?role=teacher");
  await expect(page.getByTestId("person-row")).toHaveCount(2);
});

test("join@ uses the join code and waits for approval", async ({ page }) => {
  await signIn(page, "join@demo.ssos.test");
  await expect(page).toHaveURL(/\/join$/);
  await page.locator("#code").fill("tir-4821");
  await page.getByRole("main").locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/join\?code=TIR-4821/);
  await page.getByTestId("role-parent").check();
  // The seeded account has no name: the claim must ask for one before it is sent.
  await expect(page.getByTestId("claim-name-input")).toHaveValue("");
  await page.getByTestId("claim-name-input").fill("Arta Hoxha");
  await page.getByRole("main").locator('form button[type="submit"]').last().click();
  await expect(page.getByTestId("pending-approval")).toBeVisible();
  await expect(page.getByTestId("pending-approval")).toContainText("Liceu Demo Tiranë");
});

test("switching to Arabic sets dir=rtl and persists", async ({ page }) => {
  await signIn(page, "admin.abudhabi@demo.ssos.test");
  await expect(page).toHaveURL(/\/t\/demo-school-abu-dhabi$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");

  await page.getByTestId("locale-switcher").click();
  await page.getByTestId("locale-ar").click();
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.locator("html")).toHaveAttribute("lang", "ar");
  await expect(page.getByTestId("dashboard-title")).toContainText("مرحبًا");

  await page.goto("/t/demo-school-abu-dhabi/people");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
});

test("signed out: / is the public landing page; signed in: / goes to the school", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId("landing")).toBeVisible();
  await expect(page.getByTestId("landing-demo")).toHaveAttribute("href", "/sign-in");
  await expect(page.getByTestId("landing-join")).toHaveAttribute("href", "/join");
  await expect(page.getByTestId("landing-demo-note")).toBeVisible();
  await signIn(page, "admin.abudhabi@demo.ssos.test");
  // Let the sign-in action finish (and set the session cookie) before navigating away.
  await expect(page).toHaveURL(/\/t\/demo-school-abu-dhabi$/);
  await page.goto("/");
  await expect(page).toHaveURL(/\/t\/demo-school-abu-dhabi$/);
});

test("no session -> sign-in; other tenant's slug -> 404", async ({ page }) => {
  await page.goto("/t/liceu-demo-tirane");
  await expect(page).toHaveURL(/\/sign-in/);
  await signIn(page, "admin.abudhabi@demo.ssos.test");
  await expect(page).toHaveURL(/\/t\/demo-school-abu-dhabi$/);
  const res = await page.goto("/t/liceu-demo-tirane/people");
  expect(res?.status()).toBe(404);
});

test("Supabase session: /api/auth/session reflects it and sign-out clears it", async ({ page }) => {
  await signIn(page, "teacher.abudhabi@demo.ssos.test");
  await expect(page).toHaveURL(/\/t\/demo-school-abu-dhabi$/);
  const cookies = await page.context().cookies();
  expect(cookies.some((c) => /^sb-.*-auth-token/.test(c.name))).toBe(true);
  const me = await page.request.get("/api/auth/session");
  expect(me.status()).toBe(200);
  const body = (await me.json()) as { user: { email: string; authId: string } };
  expect(body.user.email).toBe("teacher.abudhabi@demo.ssos.test");
  expect(body.user.authId).toMatch(/^[0-9a-f-]{36}$/);

  await page.getByTestId("sign-out").first().click();
  await expect(page).toHaveURL(/\/sign-in$/);
  expect((await page.request.get("/api/auth/session")).status()).toBe(401);
  await page.goto("/t/demo-school-abu-dhabi");
  await expect(page).toHaveURL(/\/sign-in$/);
});

test("wrong password stays on sign-in with an error", async ({ page }) => {
  await page.goto("/sign-in");
  await page.locator("#email").fill("admin.tirane@demo.ssos.test");
  await page.locator("#password").fill("wrong-password");
  await page.locator('form button[type="submit"]').click();
  await expect(page.locator("#email")).toHaveAttribute("aria-invalid", "true");
  await expect(page).toHaveURL(/\/sign-in$/);
});
