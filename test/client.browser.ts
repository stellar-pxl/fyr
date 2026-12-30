import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { type Browser, chromium } from "playwright-core";
import { createWrangler } from "../scripts/cloudflare.ts";
import { parseConfig } from "../src/config.ts";
import { listTemplateNames } from "../src/templates/index.ts";
import { createWorker, type WorkerHandler } from "../src/worker.ts";
import { createMemorySqlDatabase, makeMonitor, makePage, TEST_NOW } from "./helpers.ts";

const ROOT_DIR = resolve(import.meta.dirname, "..");

const STATUS_URL = "https://status.example.com/";
const TODAY = "NOV 27 · 99.0% UP · 99/100 CHECKS · 35 MS";
const SUMMARY = "1 BRIEF DEGRADATION · NOV 27";
let browser: Browser;

before(async () => {
  browser = await chromium.launch();
});
after(async () => browser?.close());

async function openPage(
  t: TestContext,
  { template = "default", width = 980, pending = false, js = true } = {},
) {
  const { db, raw } = createMemorySqlDatabase();
  t.after(() => raw.close());
  if (!pending) {
    raw
      .prepare(
        "INSERT INTO monitor_state (monitor_id, status, last_checked_at) VALUES ('api', 'up', ?)",
      )
      .run(TEST_NOW);
    raw.exec(`INSERT INTO daily_stats (monitor_id, day, total_checks, up_checks, down_checks, latency_sum_ms)
      VALUES ('api', '2026-11-27', 100, 99, 1, 3500)`);
  }
  const config = parseConfig({
    worker: { name: "test", databaseName: "test-db" },
    pages: [makePage({ template })],
    monitors: [makeMonitor()],
  });
  const worker = createWorker({ config, icons: {}, now: () => TEST_NOW });
  const response = await worker.fetch(new Request(STATUS_URL), { DB: db }, { waitUntil() {} });
  assert.equal(response.status, 200);
  const body = await response.text();
  const headers = Object.fromEntries(response.headers);
  const page = await browser.newPage({
    viewport: { width, height: 900 },
    hasTouch: true,
    javaScriptEnabled: js,
  });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("websocket", (socket) => errors.push(socket.url()));
  // Use the Worker response, including its CSP. Never send test traffic to a live site.
  let loaded = false;
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url === STATUS_URL && !loaded) {
      loaded = true;
      return route.fulfill({ body, headers });
    }
    if (url === `${STATUS_URL}icons/fyr-default.svg`) {
      return route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });
    }
    errors.push(url);
    return route.abort();
  });
  if (js) await page.clock.install({ time: new Date(TEST_NOW + 4 * 60_000) });
  await page.goto(STATUS_URL);
  return page;
}

for (const template of listTemplateNames()) {
  it(`loads ${template} under the Worker CSP and stays idle for ten minutes`, async (t) => {
    const page = await openPage(t, { template });
    await page.clock.fastForward("10:00");
    await page.waitForLoadState("networkidle");
  });
}

it("shows the most recent status and history without JavaScript", async (t) => {
  const page = await openPage(t, { js: false });
  assert.ok(await page.getByText("ALL SYSTEMS OPERATIONAL").isVisible());
  assert.ok(await page.getByText(SUMMARY).isVisible());
  const slider = page.getByRole("slider", { name: "API 90-day uptime history" });
  assert.ok(await slider.isDisabled());
  assert.equal(await slider.getAttribute("aria-valuetext"), TODAY);
  assert.ok(await page.getByRole("article").locator("svg").isVisible());
});

it("keeps the check age current on an open page without fetching updates", async (t) => {
  const page = await openPage(t);
  const age = page.locator("[data-last-checked]");
  assert.match((await age.textContent()) ?? "", /4 MIN AGO/);
  await page.clock.fastForward("01:00");
  assert.match((await age.textContent()) ?? "", /5 MIN AGO/);
  await page.clock.fastForward(55 * 60_000);
  assert.match((await age.textContent()) ?? "", /1 HR AGO/);
  await page.clock.fastForward(23 * 3_600_000);
  assert.match((await age.textContent()) ?? "", /1D AGO/);
});

it("refreshes the age of a cached page and exposes keyboard selections to assistive technology", async (t) => {
  const page = await openPage(t);
  assert.ok(await page.getByText(/LAST CHECKED: 4 MIN AGO/).isVisible());
  assert.equal(await page.getByRole("slider").count(), 2);
  const slider = page.getByRole("slider", { name: "API 90-day uptime history" });
  await page.getByRole("slider", { name: /combined/ }).press("Tab");
  assert.ok(await slider.locator(":scope:focus").count());
  for (const [key, text] of [
    ["Home", "AUG 30 · NO DATA RECORDED"],
    ["ArrowRight", "AUG 31 · NO DATA RECORDED"],
    ["End", TODAY],
    ["ArrowLeft", "NOV 26 · NO DATA RECORDED"],
  ] as const) {
    await page.keyboard.press(key);
    assert.equal(await slider.getAttribute("aria-valuetext"), text);
    assert.ok(await page.getByText(text).isVisible());
  }
  await page.keyboard.press("Escape");
  assert.ok(await page.getByText(SUMMARY).isVisible());
});

it("previews hovered dates without losing the selected date and restores the summary on blur", async (t) => {
  const page = await openPage(t);
  const slider = page.getByRole("slider", { name: /API/ });
  await slider.click({ position: { x: 4, y: 12 } });
  const first = "AUG 30 · NO DATA RECORDED";
  assert.equal(await slider.getAttribute("aria-valuetext"), first);
  const rect = await slider.boundingBox();
  assert.ok(rect);
  await page.mouse.move(rect.x + rect.width - 3, rect.y + 12);
  assert.ok(await page.getByText(TODAY).isVisible());
  assert.equal(await slider.getAttribute("aria-valuetext"), first);
  await page.mouse.move(0, 0);
  assert.ok(await page.getByText(first).isVisible());
  await page.keyboard.press("Tab");
  assert.ok(await page.getByText(SUMMARY).isVisible());
});

it("clamps the selection to 30 days on mobile and supports touch at both ends", async (t) => {
  const page = await openPage(t);
  const slider = page.getByRole("slider", { name: /combined/ });
  await slider.press("Home");
  await page.setViewportSize({ width: 390, height: 900 });
  const first = "OCT 29 · NO DATA RECORDED";
  await page.getByText(first).waitFor();
  assert.equal(await slider.getAttribute("aria-valuetext"), first);
  const rect = await slider.boundingBox();
  assert.ok(rect);
  await page.touchscreen.tap(rect.x + rect.width - 4, rect.y + 12);
  await page.getByText(TODAY).waitFor();
  assert.equal(await slider.getAttribute("aria-valuetext"), TODAY);
  await page.touchscreen.tap(rect.x + 4, rect.y + 12);
  await page.getByText(first).waitFor();
  await page.touchscreen.tap(1, 1);
  await page.getByText(first).waitFor({ state: "hidden" });
});

it("leaves an unchecked monitor pending on an initially narrow screen", async (t) => {
  const page = await openPage(t, { width: 390, pending: true });
  assert.ok(await page.getByText(/LAST CHECKED: PENDING FIRST RUN/).isVisible());
  const slider = page.getByRole("slider", { name: /API/ });
  await slider.press("Home");
  assert.equal(await slider.getAttribute("aria-valuetext"), "OCT 29 · NO DATA RECORDED");
});

it("runs the Wrangler-bundled Worker script under its CSP without runtime errors", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "fyr-browser-bundle-"));
  const outDir = join(workDir, "dist");
  const { db, raw } = createMemorySqlDatabase();
  t.after(async () => {
    raw.close();
    await rm(workDir, { recursive: true, force: true });
  });

  const config = parseConfig({
    worker: { name: "fyr-bundle-test", databaseName: "test-db" },
    pages: [makePage()],
    monitors: [makeMonitor()],
  });
  const entryPath = join(workDir, "index.ts");
  const wranglerPath = join(workDir, "wrangler.jsonc");
  const workerImport = JSON.stringify(join(ROOT_DIR, "src", "worker.ts"));
  await writeFile(
    entryPath,
    `import { createWorker } from ${workerImport};
const worker = createWorker({
  config: ${JSON.stringify(config)},
  icons: {},
  now: () => ${TEST_NOW},
});
export default {
  fetch: (request, env, ctx) => worker.fetch(request, env, ctx),
  scheduled: (controller, env) => worker.scheduled(controller, env),
};
`,
  );
  await writeFile(
    wranglerPath,
    JSON.stringify({
      name: "fyr-bundle-test",
      main: "./index.ts",
      compatibility_date: "2026-11-26",
      compatibility_flags: ["global_fetch_strictly_public"],
    }),
  );

  const wrangler = createWrangler(ROOT_DIR);
  const bundled = await wrangler([
    "deploy",
    "--dry-run",
    "--config",
    wranglerPath,
    "--outdir",
    outDir,
  ]);
  assert.equal(bundled.ok, true, bundled.stderr || bundled.stdout);

  const workerModule = (await import(pathToFileURL(join(outDir, "index.js")).href)) as {
    default: WorkerHandler;
  };
  raw
    .prepare(
      "INSERT INTO monitor_state (monitor_id, status, last_checked_at) VALUES ('api', 'up', ?)",
    )
    .run(TEST_NOW);
  raw.exec(`INSERT INTO daily_stats (monitor_id, day, total_checks, up_checks, down_checks, latency_sum_ms)
    VALUES ('api', '2026-11-27', 100, 99, 1, 3500)`);

  const response = await workerModule.default.fetch(
    new Request(STATUS_URL),
    { DB: db },
    { waitUntil() {} },
  );
  assert.equal(response.status, 200);
  const body = await response.text();
  const headers = Object.fromEntries(response.headers);

  const page = await browser.newPage({ viewport: { width: 980, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url === STATUS_URL) return route.fulfill({ body, headers });
    if (url === `${STATUS_URL}icons/fyr-default.svg`) {
      return route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      });
    }
    errors.push(url);
    return route.abort();
  });

  await page.clock.install({ time: new Date(TEST_NOW + 4 * 60_000) });
  await page.goto(STATUS_URL);
  const age = page.locator("[data-last-checked]");
  assert.match((await age.textContent()) ?? "", /4 MIN AGO/);
  await page.clock.fastForward("01:00");
  assert.match((await age.textContent()) ?? "", /5 MIN AGO/);

  const slider = page.getByRole("slider", { name: "API 90-day uptime history" });
  assert.equal(await slider.isDisabled(), false);
  await slider.press("End");
  assert.equal(await slider.getAttribute("aria-valuetext"), TODAY);
});
