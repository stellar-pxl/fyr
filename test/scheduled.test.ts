import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config.ts";
import { loadLastScheduledTimes, loadPageSnapshot, utcDayKey } from "../src/db.ts";
import type { StatusPageView } from "../src/status.ts";
import { createWorker } from "../src/worker.ts";
import {
  consecutiveFailures,
  createMemorySqlDatabase,
  envRef,
  makeMonitor,
  makePage,
  TEST_NOW,
} from "./helpers.ts";

const MINUTE = 60_000;
const config = parseConfig({
  worker: { name: "test", databaseName: "test-db" },
  pages: [makePage()],
  monitors: [makeMonitor({ failureThreshold: 1 })],
  alerts: [{ id: "ops", adapter: "webhook", url: envRef("HOOK"), monitors: ["api"] }],
});

describe("scheduled monitoring", () => {
  it("runs at most six probes at once and checks every due monitor", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const monitors = Array.from({ length: 12 }, (_, i) =>
      makeMonitor({ id: `m-${i}`, url: `https://example.com/${i}` }),
    );
    const probed: string[] = [];
    const firstWave = Promise.withResolvers<void>();
    const worker = createWorker({
      config: { ...config, monitors, alerts: [] },
      icons: {},
      now: () => TEST_NOW,
      fetchImpl: async (url) => {
        probed.push(String(url));
        await firstWave.promise;
        return new Response(null);
      },
    });

    const run = worker.scheduled({ scheduledTime: TEST_NOW }, { DB: db });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(probed.length, 6);
    firstWave.resolve();
    await run;
    assert.equal(probed.length, monitors.length);
    assert.deepEqual(new Set(probed), new Set(monitors.map(({ url }) => url)));
  });

  it("prunes only expired UTC days in bounded hourly batches when enabled", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const insert = raw.prepare("INSERT INTO daily_stats (monitor_id, day) VALUES (?, ?)");
    for (let i = 0; i < 501; i++) insert.run(`archived-${i}`, "2026-08-29");
    insert.run("api", "2026-08-30");
    const count = () => raw.prepare("SELECT count(*) AS n FROM daily_stats").get()?.n;
    const run = (minutes: number, pruneHistory = false) => {
      const now = TEST_NOW + minutes * MINUTE;
      const worker = createWorker({
        config: { ...config, worker: { ...config.worker, pruneHistory }, alerts: [] },
        icons: {},
        now: () => now,
        fetchImpl: async () => new Response("OK"),
      });
      return worker.scheduled({ scheduledTime: now }, { DB: db });
    };
    await run(0); // Default keeps history and adds today.
    assert.equal(count(), 503);
    await run(5, true);
    assert.equal(count(), 503);
    await run(60, true);
    assert.equal(count(), 3);
    await run(120, true);
    assert.deepEqual(
      raw
        .prepare("SELECT day FROM daily_stats ORDER BY day")
        .all()
        .map((row) => row.day),
      ["2026-08-30", "2026-11-27"],
    );
    assert.equal(
      raw.prepare("SELECT status FROM monitor_state WHERE monitor_id = 'api'").get()?.status,
      "up",
    );
  });

  it("uses the schedule for cadence and the actual start for history when probes queue", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const monitors = Array.from({ length: 7 }, (_, i) =>
      makeMonitor({ id: String(i), url: `https://example.com/${i}`, timeoutMs: 30_000 }),
    );
    let now = TEST_NOW;
    const calls: string[] = [];
    const firstWave = Promise.withResolvers<void>();
    const lastProbe = Promise.withResolvers<void>();
    const worker = createWorker({
      config: { ...config, monitors, alerts: [] },
      icons: {},
      now: () => now,
      fetchImpl: async (url) => {
        calls.push(String(url));
        if (calls.length <= 6) await firstWave.promise;
        if (calls.length === 7) await lastProbe.promise;
        return new Response("OK");
      },
    });
    const first = worker.scheduled({ scheduledTime: TEST_NOW }, { DB: db });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls.length, 6);
    now += 20_000;
    firstWave.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    const started = now;
    now += 2_000;
    t.mock.timers.tick(2_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      (
        await loadLastScheduledTimes(
          db,
          monitors.map((m) => m.id),
        )
      ).size,
      6,
    );
    lastProbe.resolve();
    await first;

    const last = (await loadPageSnapshot(db, ["6"], utcDayKey(now))).states.get("6");
    assert.equal(last?.last_checked_at, started);
    assert.equal(last?.last_scheduled_at, TEST_NOW);
    assert.equal((await loadLastScheduledTimes(db, ["6"])).get("6"), TEST_NOW);
    now = TEST_NOW + 5 * MINUTE;
    await worker.scheduled({ scheduledTime: now }, { DB: db });
    assert.equal(calls.filter((url) => url.endsWith("/6")).length, 2);
    assert.equal(calls.length, 14);
  });

  it("dates a delayed check by its actual UTC start and serves overdue history until cron resumes", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const midnight = Date.UTC(2026, 10, 28);
    let now = midnight + 5_000;
    const worker = createWorker({
      config: { ...config, monitors: [makeMonitor({ intervalMinutes: 1 })], alerts: [] },
      icons: {},
      now: () => now,
      fetchImpl: async () => new Response("OK"),
    });
    const read = (path: string) =>
      worker.fetch(
        new Request(`https://status.example.com${path}`),
        { DB: db },
        { waitUntil() {} },
      );
    const status = async () => (await (await read("/api/status")).json()) as StatusPageView;

    await worker.scheduled({ scheduledTime: midnight - MINUTE }, { DB: db });
    const initial = await status();
    assert.equal(initial.overallStatus, "operational");
    assert.equal(initial.nextCheckAt, midnight);
    assert.equal(initial.heroDays.at(-2)?.totalChecks, 0);
    assert.equal(initial.heroDays.at(-1)?.totalChecks, 1);

    now += 2 * MINUTE;
    const overdue = await status();
    assert.equal(overdue.overallStatus, "unknown");
    assert.equal(overdue.services[0]?.stale, true);
    assert.deepEqual(overdue.heroDays, initial.heroDays);
    const page = await read("/");
    assert.equal(page.headers.get("cache-control"), "public, max-age=0, s-maxage=15");
    assert.match(await page.text(), /OVERDUE/);

    now = midnight + 3 * MINUTE;
    await worker.scheduled({ scheduledTime: now }, { DB: db });
    const resumed = await status();
    assert.equal(resumed.overallStatus, "operational");
    assert.equal(resumed.services[0]?.stale, false);
    assert.equal(resumed.heroDays.at(-1)?.totalChecks, 2);
  });

  it("keeps overdue success unconfirmed until a fresh success or a confirmed outage", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    let now = TEST_NOW;
    let status = 200;
    const events: string[] = [];
    const env = { DB: db, HOOK: "https://hook.example/" };
    const worker = createWorker({
      config: { ...config, monitors: [makeMonitor()] },
      icons: {},
      now: () => now,
      cache: null,
      fetchImpl: async (url, init) => {
        if (url !== env.HOOK) return new Response(null, { status });
        events.push(JSON.parse(String(init?.body)).event);
        return new Response(null);
      },
    });
    const check = async (minutes: number, code: number) => {
      now = TEST_NOW + minutes * MINUTE;
      status = code;
      await worker.scheduled({ scheduledTime: now }, env);
      const response = await worker.fetch(
        new Request("https://status.example.com/api/status"),
        env,
        {
          waitUntil() {},
        },
      );
      return (await response.json()) as StatusPageView;
    };

    await check(0, 200);
    const pending = await check(10, 503);
    assert.equal(pending.overallStatus, "unknown");
    assert.equal(pending.services[0]?.stale, false);
    assert.equal(pending.services[0]?.lastLatencyMs, null);
    assert.equal(pending.heroDays.at(-1)?.totalChecks, 2);
    assert.equal(pending.heroDays.at(-1)?.downChecks, 1);
    assert.equal((await check(15, 200)).overallStatus, "operational");
    assert.deepEqual(events, []);
    assert.equal((await check(25, 503)).overallStatus, "unknown");
    assert.equal((await check(30, 503)).overallStatus, "outage");
    assert.equal((await check(45, 503)).overallStatus, "outage");
    assert.equal((await check(50, 200)).overallStatus, "operational");
    assert.deepEqual(events, ["monitor.down", "monitor.up"]);
  });

  for (const remainingMs of [20_000, 250]) {
    it(`saves a fast outage with ${remainingMs} ms left before the next tick`, async (t) => {
      const { db, raw } = createMemorySqlDatabase();
      t.after(() => raw.close());
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const api = makeMonitor({ intervalMinutes: 1, failureThreshold: 1 });
      const slow = makeMonitor({
        id: "slow",
        url: "https://slow.example/",
        intervalMinutes: 1,
        timeoutMs: 30_000,
      });
      const waiting = Promise.withResolvers<Response>();
      const events: string[] = [];
      const env = { DB: db, HOOK: "https://hook.example/" };
      // A late invocation must save the API result while the other probe is still running.
      let now = TEST_NOW + MINUTE - remainingMs;
      const worker = createWorker({
        config: { ...config, monitors: [api, slow] },
        icons: {},
        now: () => now,
        fetchImpl: async (url, init) => {
          if (url === env.HOOK) events.push(JSON.parse(String(init?.body)).event);
          if (now >= TEST_NOW + MINUTE) return new Response(null);
          return url === slow.url ? waiting.promise : new Response(null, { status: 503 });
        },
      });
      const first = worker.scheduled({ scheduledTime: TEST_NOW }, env);
      await new Promise((resolve) => setImmediate(resolve));
      now += remainingMs;
      t.mock.timers.tick(remainingMs);
      await new Promise((resolve) => setImmediate(resolve));
      const before = await loadPageSnapshot(db, ["api", "slow"], utcDayKey(now));
      assert.equal(before.states.get("api")?.status, "down");
      assert.equal(before.states.has("slow"), false);
      await worker.scheduled({ scheduledTime: now }, env);
      now += 5_000;
      waiting.resolve(new Response(null));
      await first;

      const after = await loadPageSnapshot(db, ["api", "slow"], utcDayKey(now));
      assert.equal(after.states.get("api")?.status, "up");
      assert.equal(after.dailyStats.get("api")?.[0]?.down_checks, 1);
      assert.equal(after.dailyStats.get("api")?.[0]?.up_checks, 1);
      assert.equal(after.dailyStats.get("slow")?.[0]?.total_checks, 1);
      assert.deepEqual(events, ["monitor.down", "monitor.up"]);
    });
  }

  it("does not confirm a failure twice when two invocations overlap", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    let now = TEST_NOW;
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    let count = 0;
    const worker = createWorker({
      config: { ...config, monitors: [makeMonitor()] },
      icons: {},
      now: () => now,
      fetchImpl: () => (++count === 1 ? first.promise : second.promise),
    });
    const tick = () => worker.scheduled({ scheduledTime: TEST_NOW }, { DB: db });
    const a = tick();
    await new Promise((resolve) => setImmediate(resolve));
    now += 1_000;
    const b = tick();
    await new Promise((resolve) => setImmediate(resolve));
    first.resolve(new Response(null, { status: 503 }));
    await a;
    second.resolve(new Response(null, { status: 503 }));
    await b;
    const snapshot = await loadPageSnapshot(db, ["api"], utcDayKey(now));
    const state = snapshot.states.get("api");
    assert.equal(consecutiveFailures(raw, "api"), 1);
    assert.equal(state?.status, "unknown");
    assert.equal(snapshot.dailyStats.get("api")?.[0]?.total_checks, 1);
    assert.equal(snapshot.dailyStats.get("api")?.[0]?.down_checks, 1);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM alert_outbox").get()?.n, 0);
  });

  it("keeps a legacy degraded state renderable without claiming it is healthy", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    raw
      .prepare(
        "INSERT INTO monitor_state (monitor_id, status, last_checked_at) VALUES ('api','degraded',?)",
      )
      .run(TEST_NOW);
    assert.equal((await loadLastScheduledTimes(db, ["api"])).get("api"), TEST_NOW);
    const worker = createWorker({ config, icons: {}, now: () => TEST_NOW });
    const read = (path: string) =>
      worker.fetch(
        new Request(`https://status.example.com${path}`),
        { DB: db },
        { waitUntil() {} },
      );
    const view = (await (await read("/api/status")).json()) as StatusPageView;
    assert.equal(view.overallStatus, "unknown");
    assert.equal(view.nextCheckAt, TEST_NOW + 5 * MINUTE);
    assert.match(await (await read("/")).text(), /STATUS UNCONFIRMED/);
  });

  it("retries only failed requests across Worker restarts, including on idle ticks", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    t.mock.method(console, "warn", () => {});
    const both = {
      ...config,
      monitors: [
        makeMonitor({ failureThreshold: 1 }),
        makeMonitor({ id: "web", failureThreshold: 1 }),
      ],
      alerts: [
        { ...config.alerts[0]!, monitors: ["api", "web"] },
        { id: "chat", adapter: "slack", urlEnv: "CHAT", monitors: ["api", "web"] },
      ],
    };
    const env = {
      DB: db,
      HOOK: "https://hook.example/secret",
      CHAT: "https://chat.example/secret",
    };
    const bodies: string[] = [];
    let probes = 0;
    const tick = (minutes: number) => {
      const now = TEST_NOW + minutes * MINUTE;
      const worker = createWorker({
        config: both,
        icons: {},
        now: () => now,
        fetchImpl: async (input, init) => {
          if (init?.method !== "POST") {
            probes++;
            return new Response(null, { status: 503 });
          }
          const body = String(init.body);
          bodies.push(body);
          const failed =
            input === env.HOOK && JSON.parse(body).monitor.id === "api" && minutes === 0;
          return new Response(null, { status: failed ? 503 : 200 });
        },
      });
      return worker.scheduled({ scheduledTime: now }, env);
    };

    await tick(0);
    assert.equal(bodies.length, 3);
    const pending = raw.prepare("SELECT * FROM alert_outbox").all();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.monitor_id, "api");
    assert.equal(JSON.stringify(pending).includes("/secret"), false);
    await tick(1);
    await tick(2);
    assert.equal(probes, 2);
    assert.equal(bodies.length, 4);
    assert.equal(
      bodies[3],
      bodies.find((b) => b.includes('"id":"api"')),
    );
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM alert_outbox").get()?.n, 0);
  });

  it("discards disabled subscriptions during backoff, including the last one", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    t.mock.method(console, "warn", () => {});
    const alerts = [...config.alerts, { ...config.alerts[0]!, id: "backup", urlEnv: "BACKUP" }];
    const env = { DB: db, HOOK: "https://ops.example/", BACKUP: "https://backup.example/" };
    const sends: string[] = [];
    const tick = (minutes: number, active: typeof config.alerts = alerts) => {
      const now = TEST_NOW + minutes * MINUTE;
      const worker = createWorker({
        config: { ...config, alerts: active },
        icons: {},
        now: () => now,
        fetchImpl: async (url, init) => {
          if (init?.method !== "POST")
            return new Response(null, { status: minutes < 5 ? 503 : 200 });
          sends.push(String(url));
          return new Response(null, { status: 503 });
        },
      });
      return worker.scheduled({ scheduledTime: now }, env);
    };
    const pending = () =>
      raw
        .prepare("SELECT alert_id FROM alert_outbox ORDER BY id")
        .all()
        .map((row) => row.alert_id);
    await tick(0);
    await tick(1); // Both deliveries are now in backoff until minute three.
    assert.deepEqual(pending(), ["ops", "backup"]);
    await tick(2, config.alerts);
    assert.deepEqual(pending(), ["ops"]);
    await tick(5, []); // The monitor recovers while notifications are off.
    assert.deepEqual(pending(), []);
    await tick(1440);
    assert.equal(sends.length, 4);
    assert.equal(
      (await loadPageSnapshot(db, ["api"], utcDayKey(TEST_NOW))).states.get("api")?.status,
      "up",
    );
  });

  it("bounds retries for network errors, rate limits and 5xx, and drops permanent failures", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const warn = t.mock.method(console, "warn", () => {});
    let now = TEST_NOW;
    let attempts = 0;
    let permanent = 0;
    const worker = createWorker({
      config: {
        ...config,
        alerts: [...config.alerts, { ...config.alerts[0]!, id: "other", urlEnv: "OTHER" }],
      },
      icons: {},
      now: () => now,
      fetchImpl: async (url, init) => {
        if (init?.method !== "POST") return new Response(null, { status: 503 });
        if (url === "https://other.example/") {
          permanent++;
          return new Response(null, { status: 403 });
        }
        attempts++;
        if (attempts === 1) throw new Error("offline");
        return new Response(null, { status: attempts === 2 ? 429 : 503 });
      },
    });
    for (const minutes of [0, 1, 2, 3, 7, 15, 30]) {
      now = TEST_NOW + minutes * MINUTE;
      await worker.scheduled(
        { scheduledTime: now },
        { DB: db, HOOK: "https://hook.example/", OTHER: "https://other.example/" },
      );
    }
    assert.equal(attempts, 5);
    assert.equal(permanent, 1);
    assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("exhausted")));
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM alert_outbox").get()?.n, 0);
  });
});
