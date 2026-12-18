import { test, expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";

// companion-updater#84 (fleet rule airuleset#1450): every control of the
// dashboard is recorded generically (frontend `usage.rs`: one capture-phase
// listener per kind, keyed on the nearest `data-testid`) and
// `GET /api/ui-usage/summary` returns the uses per control. Playwright sets
// `navigator.webdriver`, which turns the log off; the positive tests make
// their page read as a person's browser first (`asAPerson`). Zero console
// errors and warnings is each test's last assertion.
//
// Runs against a live binary (BASE_URL): the fresh build in CI, and a rig
// after a deploy. On a rig the person's clicks land in the rig's statistics
// (two Refresh clicks and three page views per run), and only Refresh is ever
// clicked: it reads status, it changes nothing.

type UsageRow = {
  page: string;
  control: string;
  kind: string;
  count: number;
  days_used: number;
  first_ms: number;
  last_ms: number;
};
type UsageSummary = {
  now_ms: number;
  days: number;
  from_ms: number;
  events: number;
  first_ms: number | null;
  rows: UsageRow[];
};

/** Everything a person can operate on the page. Same selector as
 * `frontend/src/usage.rs` `CONTROLS` (which uses records): change both. */
const CONTROLS = "button, a[href], input, select, textarea, summary, [role=button], [onclick]";

function watchConsole(page: Page): string[] {
  const messages: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.type() === "warning") {
      messages.push(`[${msg.type()}] ${msg.text()}`);
    }
  });
  page.on("pageerror", (err) => messages.push(`[pageerror] ${err.message}`));
  return messages;
}

/** Make the page read as a person's browser (Playwright sets webdriver). */
async function asAPerson(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { configurable: true, get: () => false });
  });
}

async function summary(request: APIRequestContext): Promise<UsageSummary> {
  const resp = await request.get("/api/ui-usage/summary");
  expect(resp.status()).toBe(200);
  return (await resp.json()) as UsageSummary;
}

function count(s: UsageSummary, control: string, kind: string): number {
  return s.rows.find((r) => r.page === "/" && r.control === control && r.kind === kind)?.count ?? 0;
}

/** The dashboard, loaded: status and release notes are in. */
async function openDashboard(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("refresh-button")).toBeVisible();
  await expect(page.locator("#updater-version")).toHaveText(/^v\d/);
  await expect(page.getByText("Loading release notes...")).toHaveCount(0, { timeout: 20_000 });
}

async function clickRefresh(browser: Browser, setup: (page: Page) => Promise<void>, times: number) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const messages = watchConsole(page);
  await setup(page);
  await openDashboard(page);
  for (let i = 0; i < times; i++) {
    await page.getByTestId("refresh-button").click();
  }
  await context.close();
  expect(messages).toEqual([]);
}

async function controlsWithoutId(page: Page): Promise<string[]> {
  return page.locator(CONTROLS).evaluateAll((els) =>
    els
      .filter((el) => !el.closest("[data-testid]"))
      .map((el) => `<${el.tagName.toLowerCase()}> ${(el.textContent ?? "").trim().slice(0, 40)}`),
  );
}

test("every control of the dashboard carries a data-testid", async ({ page }) => {
  const messages = watchConsole(page);
  await openDashboard(page);
  expect(await controlsWithoutId(page), "controls the usage log could only name by their tag").toEqual([]);
  expect(await page.locator(CONTROLS).count()).toBeGreaterThanOrEqual(2);
  expect(messages).toEqual([]);
});

test("every control carries a data-testid with an update available", async ({ page }) => {
  // The state CI's binary never reaches by itself (no Companion there): an
  // update waiting, the button enabled, release notes with links. The page
  // only reads these two endpoints; nothing is clicked.
  await page.route("**/api/status", (route) =>
    route.fulfill({
      json: {
        current_version: "v5.1.3",
        latest_version: "v5.1.4",
        update_available: true,
        service_active: true,
        service_enabled: true,
        can_update: true,
        cooldown_remaining: 0,
        last_checked: "12:00:00",
        error: null,
        updater_version: "v0.0.0-e2e",
      },
    }),
  );
  await page.route("**/api/release-notes", (route) =>
    route.fulfill({
      json: {
        releases: [
          {
            version: "v5.1.4",
            published: "2026-12-01",
            url: "https://github.com/bitfocus/companion/releases/tag/v5.1.4",
            html: '<ul><li>Fix <a href="https://github.com/bitfocus/companion/pull/1">#1</a></li></ul>',
          },
        ],
        error: null,
      },
    }),
  );
  const messages = watchConsole(page);
  await openDashboard(page);
  await expect(page.getByTestId("update-button")).toBeEnabled();
  await expect(page.getByTestId("release-notes-github")).toBeVisible();
  await expect(page.locator(".release-body a")).toHaveCount(1);
  expect(await controlsWithoutId(page), "controls the usage log could only name by their tag").toEqual([]);
  expect(messages).toEqual([]);
});

test("a person's click on a control shows up in the summary endpoint", async ({ page, request }) => {
  const before = await summary(request);
  const messages = watchConsole(page);
  await asAPerson(page);
  await openDashboard(page);
  // A click on text is no use of a control: recorded as nothing.
  await page.locator("h1").click();
  await page.getByTestId("refresh-button").click();

  await expect
    .poll(async () => count(await summary(request), "refresh-button", "click"), { timeout: 10_000 })
    .toBe(count(before, "refresh-button", "click") + 1);
  const after = await summary(request);
  expect(count(after, "", "page")).toBe(count(before, "", "page") + 1);
  expect(after.rows.filter((r) => r.control.startsWith("<")), "uses that named no control").toEqual(
    before.rows.filter((r) => r.control.startsWith("<")),
  );
  const row = after.rows.find((r) => r.control === "refresh-button" && r.kind === "click")!;
  expect(row.days_used).toBeGreaterThanOrEqual(1);
  expect(row.last_ms).toBeGreaterThanOrEqual(row.first_ms);
  expect(row.last_ms).toBeLessThanOrEqual(after.now_ms);
  expect(after.events).toBe(after.rows.reduce((n, r) => n + r.count, 0));
  expect(messages).toEqual([]);
});

test("a tab opened in the background counts its view once, when first shown", async ({ page, request }) => {
  const before = count(await summary(request), "", "page");
  const messages = watchConsole(page);
  await asAPerson(page);
  await page.addInitScript(() => {
    let hidden = true;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });
    (window as unknown as { cuShow: () => void }).cuShow = () => {
      hidden = false;
      document.dispatchEvent(new Event("visibilitychange"));
    };
  });
  await openDashboard(page);
  await new Promise((r) => setTimeout(r, 1_000));
  expect(count(await summary(request), "", "page"), "a hidden load counts no view").toBe(before);
  await page.evaluate(() => (window as unknown as { cuShow: () => void }).cuShow());
  await expect
    .poll(async () => count(await summary(request), "", "page"), { timeout: 10_000 })
    .toBe(before + 1);
  // Shown again later (another tab and back): still the one view of this load.
  await page.evaluate(() => (window as unknown as { cuShow: () => void }).cuShow());
  await new Promise((r) => setTimeout(r, 1_000));
  expect(count(await summary(request), "", "page")).toBe(before + 1);
  expect(messages).toEqual([]);
});

test("automated and opted-out browsers record nothing", async ({ browser, request }) => {
  const before = count(await summary(request), "refresh-button", "click");
  // Playwright's own session (navigator.webdriver) and a person's browser
  // carrying the cu_no_usage key: neither sends anything.
  await clickRefresh(browser, async () => {}, 3);
  await clickRefresh(
    browser,
    async (page) => {
      await asAPerson(page);
      await page.addInitScript(() => localStorage.setItem("cu_no_usage", "1"));
    },
    2,
  );
  // The control: a person's single click arrives, and only it.
  await clickRefresh(browser, asAPerson, 1);
  await expect
    .poll(async () => count(await summary(request), "refresh-button", "click"), { timeout: 10_000 })
    .toBe(before + 1);
  await new Promise((r) => setTimeout(r, 1_500));
  expect(count(await summary(request), "refresh-button", "click")).toBe(before + 1);
});

test("the summary refuses a days value out of range", async ({ request }) => {
  for (const days of ["0", "401", "x"]) {
    const resp = await request.get(`/api/ui-usage/summary?days=${days}`);
    expect(resp.status()).toBe(400);
  }
  const week = await (await request.get("/api/ui-usage/summary?days=7")).json();
  expect(week.days).toBe(7);
});
