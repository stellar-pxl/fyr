import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  claimAlerts,
  type Database,
  indexSubscriptions,
  loadLastScheduledTimes,
  loadPageSnapshot,
  recordCheckResults,
  settleAlerts,
  utcDayKey,
} from "../src/db.ts";
import {
  consecutiveFailures,
  createMemorySqlDatabase,
  makeAlert,
  makeMonitor,
  TEST_NOW,
} from "./helpers.ts";

const MONITOR = makeMonitor({
  id: "alpha-api",
  name: "API & Web",
  group: "alpha",
  url: "https://alpha.example/healthz",
});

describe("D1 SQL repository", () => {
  it("applies 2-consecutive-failure deploy grace before marking down", async () => {
    const { db, raw } = createMemorySqlDatabase();
    const base = Date.UTC(2026, 10, 26, 12, 0, 0);
    const day = utcDayKey(base);

    await recordCheckResults(
      db,
      [MONITOR],
      [
        {
          monitorId: "alpha-api",
          checkedAt: base,
          ok: true,
          statusCode: 200,
          latencyMs: 30,
          error: null,
        },
      ],
    );

    await recordCheckResults(
      db,
      [MONITOR],
      [
        {
          monitorId: "alpha-api",
          checkedAt: base + 300_000,
          ok: false,
          statusCode: 502,
          latencyMs: 120,
          error: "expected HTTP 200, got 502",
        },
      ],
    );

    let snap = await loadPageSnapshot(db, ["alpha-api"], day);
    assert.equal(snap.states.get("alpha-api")?.status, "up");
    assert.equal(consecutiveFailures(raw, MONITOR.id), 1);
    assert.equal(snap.states.get("alpha-api")?.last_latency_ms, 30);
    assert.equal(snap.dailyStats.get("alpha-api")?.[0]?.down_checks, 1);

    await recordCheckResults(
      db,
      [MONITOR],
      [
        {
          monitorId: "alpha-api",
          checkedAt: base + 600_000,
          ok: false,
          statusCode: 502,
          latencyMs: 140,
          error: "expected HTTP 200, got 502",
        },
      ],
    );

    snap = await loadPageSnapshot(db, ["alpha-api"], day);
    assert.equal(snap.states.get("alpha-api")?.status, "down");
    assert.equal(consecutiveFailures(raw, MONITOR.id), 2);
    assert.equal(snap.dailyStats.get("alpha-api")?.[0]?.down_checks, 2);

    // Raising failureThreshold mid-outage still keeps status down and records daily_stats
    await recordCheckResults(
      db,
      [{ ...MONITOR, failureThreshold: 5 }],
      [
        {
          monitorId: "alpha-api",
          checkedAt: base + 900_000,
          ok: false,
          statusCode: 502,
          latencyMs: 150,
          error: "expected HTTP 200, got 502",
        },
      ],
    );
    snap = await loadPageSnapshot(db, ["alpha-api"], day);
    assert.equal(snap.states.get("alpha-api")?.status, "down");
    assert.equal(snap.states.get("alpha-api")?.last_latency_ms, 150);
    assert.equal(snap.dailyStats.get("alpha-api")?.[0]?.down_checks, 3);

    // Out-of-order older result must not overwrite newer monitor_state or mutate daily_stats
    await recordCheckResults(
      db,
      [MONITOR],
      [
        {
          monitorId: "alpha-api",
          checkedAt: base + 100_000,
          ok: true,
          statusCode: 200,
          latencyMs: 12,
          error: null,
        },
      ],
    );
    snap = await loadPageSnapshot(db, ["alpha-api"], day);
    assert.equal(snap.states.get("alpha-api")?.status, "down");
    assert.equal(snap.states.get("alpha-api")?.last_checked_at, base + 900_000);
    assert.equal(snap.dailyStats.get("alpha-api")?.[0]?.up_checks, 1);

    await recordCheckResults(
      db,
      [MONITOR],
      [
        {
          monitorId: "alpha-api",
          checkedAt: base + 1_200_000,
          ok: true,
          statusCode: 200,
          latencyMs: 28,
          error: null,
        },
      ],
    );

    snap = await loadPageSnapshot(db, ["alpha-api"], day);
    assert.equal(snap.states.get("alpha-api")?.status, "up");
    assert.equal(consecutiveFailures(raw, MONITOR.id), 0);
    assert.equal(snap.dailyStats.get("alpha-api")?.[0]?.up_checks, 2);
    raw.close();
  });

  it("chunks >100 monitor IDs safely, handles empty inputs, and tracks sequential batch results", async () => {
    const { db, raw } = createMemorySqlDatabase();
    const base = Date.UTC(2026, 10, 26, 12, 0, 0);
    const day = utcDayKey(base);

    const emptySnap = await loadPageSnapshot(db, [], day);
    assert.equal(emptySnap.states.size, 0);
    assert.equal(emptySnap.dailyStats.size, 0);
    assert.throws(() => utcDayKey(Number.NaN), RangeError);

    const monitors = Array.from({ length: 110 }, (_, i) =>
      makeMonitor({ id: `mon-${i}`, name: `Mon ${i}` }),
    );
    const results = monitors.map((m) => ({
      monitorId: m.id,
      checkedAt: base,
      ok: true,
      statusCode: 200,
      latencyMs: 25,
      error: null,
    }));
    await recordCheckResults(db, monitors, results);

    const ids = monitors.map((m) => m.id);
    const times = await loadLastScheduledTimes(db, ids);
    assert.deepEqual(times, new Map(ids.map((id) => [id, base])));
    const snap = await loadPageSnapshot(db, ids, day);
    assert.equal(snap.states.size, 110);
    assert.equal(snap.dailyStats.size, 110);

    // Two sequential failures for the same monitor in a single batch mark it down
    await recordCheckResults(
      db,
      [MONITOR],
      [
        {
          monitorId: "alpha-api",
          checkedAt: base + 1000,
          ok: false,
          statusCode: 500,
          latencyMs: 50,
          error: "err 1",
        },
        {
          monitorId: "alpha-api",
          checkedAt: base + 301_000,
          ok: false,
          statusCode: 500,
          latencyMs: 60,
          error: "err 2",
        },
      ],
    );
    const alphaState = (await loadPageSnapshot(db, ["alpha-api"], day)).states.get("alpha-api");
    assert.equal(alphaState?.status, "down");
    assert.equal(consecutiveFailures(raw, MONITOR.id), 2);
    raw.close();
  });

  it("drops dead checks table via migrations and batches loadPageSnapshot into one round-trip", async () => {
    const { db, raw } = createMemorySqlDatabase();
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
      name: string;
    }[];
    const tableNames = tables.map((t) => t.name);
    assert.ok(tableNames.includes("monitor_state"));
    assert.ok(tableNames.includes("daily_stats"));
    assert.equal(tableNames.includes("checks"), false);

    const base = Date.UTC(2026, 10, 26, 12, 0, 0);
    await recordCheckResults(
      db,
      [MONITOR],
      [
        {
          monitorId: "alpha-api",
          checkedAt: base,
          ok: true,
          statusCode: 200,
          latencyMs: 32,
          error: null,
        },
      ],
    );

    let batchCalls = 0;
    const spiedDb: Database = {
      prepare: (query) => db.prepare(query),
      batch: (statements) => {
        batchCalls += 1;
        return db.batch(statements);
      },
    };

    const snap = await loadPageSnapshot(spiedDb, ["alpha-api"], utcDayKey(base));
    assert.equal(batchCalls, 1);
    assert.equal(snap.states.get("alpha-api")?.status, "up");
    assert.equal(snap.dailyStats.get("alpha-api")?.[0]?.up_checks, 1);
    raw.close();
  });

  const step = 300_000;
  function result(id: string, tick: number, ok: boolean) {
    return {
      monitorId: id,
      checkedAt: TEST_NOW + tick * step,
      ok,
      statusCode: ok ? 200 : 503,
      latencyMs: ok ? 30 : 110,
      error: ok ? null : "expected HTTP 200, got 503",
    };
  }

  it("queues only confirmed transitions, preserving their details and delivery order", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const destinations = [makeAlert({ monitors: [MONITOR.id] })];
    const subscriptions = indexSubscriptions(destinations);
    const record = (tick: number, ok: boolean) =>
      recordCheckResults(db, [MONITOR], [result(MONITOR.id, tick, ok)], { subscriptions });
    await recordCheckResults(db, [], []);
    await record(0, true);
    await record(1, false);
    assert.deepEqual(await claimAlerts(db, destinations, TEST_NOW), []);

    await record(2, false);
    await record(3, false);
    await record(1, true); // late result
    await record(3, true); // replay
    const state = (await loadPageSnapshot(db, [MONITOR.id], utcDayKey(TEST_NOW))).states.get(
      MONITOR.id,
    );
    assert.equal(state?.status, "down");
    assert.equal(consecutiveFailures(raw, MONITOR.id), 3);
    await record(4, true);
    await record(5, true);
    const snapshot = await loadPageSnapshot(db, [MONITOR.id], utcDayKey(TEST_NOW));
    assert.equal(snapshot.dailyStats.get(MONITOR.id)?.[0]?.total_checks, 6);
    assert.equal(snapshot.dailyStats.get(MONITOR.id)?.[0]?.up_checks, 3);
    assert.equal(snapshot.dailyStats.get(MONITOR.id)?.[0]?.down_checks, 3);

    const now = TEST_NOW + 5 * step;
    const down = await claimAlerts(db, destinations, now);
    assert.deepEqual(
      down.map((row) => ({ ...row })),
      [
        {
          id: 1,
          alertId: "ops-webhook",
          adapter: "webhook",
          urlEnv: "ALERT_WEBHOOK_URL",
          attempts: 1,
          monitorId: MONITOR.id,
          previousStatus: "up",
          status: "down",
          checkedAt: TEST_NOW + 2 * step,
          consecutiveFailures: 2,
          statusCode: 503,
          latencyMs: 110,
          error: "expected HTTP 200, got 503",
        },
      ],
    );
    assert.deepEqual(await claimAlerts(db, destinations, now), []);
    await settleAlerts(db, down, new Set(), now);
    const recovered = await claimAlerts(db, destinations, now);
    assert.deepEqual(
      recovered.map((row) => ({ ...row })),
      [
        {
          id: 2,
          alertId: "ops-webhook",
          adapter: "webhook",
          urlEnv: "ALERT_WEBHOOK_URL",
          attempts: 1,
          monitorId: MONITOR.id,
          previousStatus: "down",
          status: "up",
          checkedAt: TEST_NOW + 4 * step,
          consecutiveFailures: 0,
          statusCode: 200,
          latencyMs: 30,
          error: null,
        },
      ],
    );
    await settleAlerts(db, recovered, new Set(), now);
    assert.deepEqual(await claimAlerts(db, destinations, now), []);
  });

  it("keeps a later subscription's notifications out of an older invocation", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const monitor = makeMonitor({ failureThreshold: 1 });
    const current = [makeAlert({ urlEnv: "NEW_HOOK" })];
    await recordCheckResults(db, [monitor], [result(monitor.id, 1, false)], {
      subscriptions: indexSubscriptions(current),
    });

    const now = TEST_NOW + step;
    assert.deepEqual(await claimAlerts(db, [makeAlert()], now, TEST_NOW), []);
    assert.deepEqual(await claimAlerts(db, [], now, TEST_NOW), []);
    const pending = await claimAlerts(db, current, now);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.urlEnv, "NEW_HOOK");
    assert.equal(pending[0]?.attempts, 1);
  });

  it("recovers expired leases and ignores late acknowledgements", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const monitor = makeMonitor({ failureThreshold: 1 });
    const destinations = [makeAlert()];
    const subscriptions = indexSubscriptions(destinations);
    await recordCheckResults(
      db,
      [monitor],
      [{ ...result(monitor.id, 0, false), statusCode: null, error: "timeout" }],
      { subscriptions },
    );

    const first = await claimAlerts(db, destinations, TEST_NOW);
    assert.equal(first[0]?.previousStatus, "unknown");
    assert.equal(first[0]?.statusCode, null);
    assert.equal(first[0]?.error, "timeout");
    const later = TEST_NOW + 120_000;
    const second = await claimAlerts(db, destinations, later);
    assert.equal(second[0]?.attempts, 2);
    await settleAlerts(db, first, new Set(), later);
    await settleAlerts(db, second, new Set([second[0]!.id]), later);
    assert.deepEqual(await claimAlerts(db, destinations, later + 119_999), []);
    assert.equal((await claimAlerts(db, destinations, later + 120_000))[0]?.attempts, 3);
  });

  it("rolls back a failed batch including its probes while retaining earlier committed alerts", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const monitors = Array.from({ length: 30 }, (_, i) =>
      makeMonitor({ id: `chunk-${i}`, failureThreshold: 1 }),
    );
    const ids = monitors.map((m) => m.id);
    const destinations = [makeAlert({ monitors: ids })];
    const subscriptions = indexSubscriptions(destinations);
    raw.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON alert_outbox
      WHEN NEW.monitor_id = 'chunk-17' BEGIN SELECT RAISE(ABORT, 'outbox failed'); END`);
    await assert.rejects(
      recordCheckResults(
        db,
        monitors,
        ids.map((id) => result(id, 0, false)),
        { subscriptions },
      ),
      /outbox failed/,
    );
    const committed = ids.slice(0, 16);
    const snapshot = await loadPageSnapshot(db, ids, utcDayKey(TEST_NOW));
    assert.deepEqual(new Set(snapshot.states.keys()), new Set(committed));
    assert.deepEqual(new Set(snapshot.dailyStats.keys()), new Set(committed));
    const alerts = await claimAlerts(db, destinations, TEST_NOW);
    assert.deepEqual(new Set(alerts.map((row) => row.monitorId)), new Set(committed));
  });

  it("adds a statement only for subscribed monitors, regardless of destination count", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const monitors = Array.from({ length: 17 }, (_, i) =>
      makeMonitor({ id: `m-${i}`, failureThreshold: 1 }),
    );
    const batchSizes: number[] = [];
    const spiedDb: Database = {
      prepare: (query) => db.prepare(query),
      batch(statements) {
        batchSizes.push(statements.length);
        return db.batch(statements);
      },
    };
    await recordCheckResults(
      spiedDb,
      monitors,
      monitors.map((m) => result(m.id, 0, false)),
    );
    const destinations = [
      makeAlert({ monitors: ["m-3"] }),
      makeAlert({ id: "slack", adapter: "slack", urlEnv: "SLACK_URL", monitors: ["m-3"] }),
    ];
    const subscriptions = indexSubscriptions(destinations);
    await recordCheckResults(
      spiedDb,
      monitors,
      monitors.map((m) => result(m.id, 1, true)),
      { subscriptions },
    );
    assert.deepEqual(batchSizes, [34, 35]);
    const alerts = await claimAlerts(db, destinations, TEST_NOW + step);
    assert.equal(alerts.length, 2);
    assert.ok(alerts.every((a) => a.monitorId === "m-3" && a.status === "up"));
    assert.deepEqual(new Set(alerts.map((a) => a.alertId)), new Set(["ops-webhook", "slack"]));
  });

  it("never moves the last check backwards when cron ticks start out of order", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const monitor = makeMonitor({ failureThreshold: 1 });
    const destinations = [makeAlert()];
    const subscriptions = indexSubscriptions(destinations);
    const delayed = { ...result(monitor.id, 1, true), checkedAt: TEST_NOW + step + 1_000 };
    await recordCheckResults(db, [monitor], [delayed], { scheduledTime: TEST_NOW, subscriptions });
    await recordCheckResults(db, [monitor], [result(monitor.id, 1, false)], {
      scheduledTime: TEST_NOW + step,
      subscriptions,
    });
    const snapshot = await loadPageSnapshot(db, [monitor.id], utcDayKey(TEST_NOW));
    assert.equal(snapshot.states.get(monitor.id)?.last_checked_at, delayed.checkedAt);
    assert.equal(snapshot.dailyStats.get(monitor.id)?.[0]?.total_checks, 1);
    assert.deepEqual(await claimAlerts(db, destinations, TEST_NOW + 2 * step), []);
  });

  it("uses the committed cron tick to reject overlapping probes even with different start times", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const monitor = makeMonitor();
    const destinations = [makeAlert()];
    const subscriptions = indexSubscriptions(destinations);
    const save = (tick: number, offset: number, ok: boolean) =>
      recordCheckResults(
        db,
        [monitor],
        [{ ...result(monitor.id, tick, ok), checkedAt: TEST_NOW + offset }],
        { scheduledTime: TEST_NOW + step * tick, subscriptions },
      );
    await save(0, 0, true);
    await save(1, step, false);
    await save(1, step + 1_000, false);
    await save(1.2, step + 60_000, false); // another monitor triggered a faster cron
    const snapshot = await loadPageSnapshot(db, [monitor.id], utcDayKey(TEST_NOW));
    assert.equal(consecutiveFailures(raw, monitor.id), 1);
    assert.equal(snapshot.states.get(monitor.id)?.last_latency_ms, 30);
    assert.equal(snapshot.dailyStats.get(monitor.id)?.[0]?.total_checks, 2);
    assert.equal(snapshot.dailyStats.get(monitor.id)?.[0]?.down_checks, 1);
    assert.deepEqual(await claimAlerts(db, destinations, TEST_NOW + 2 * step), []);
    await save(2, 2 * step, false);
    await save(1, 2 * step + 1_000, true);
    const alerts = await claimAlerts(db, destinations, TEST_NOW + 3 * step);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0]?.status, "down");
    assert.equal(alerts[0]?.consecutiveFailures, 2);
  });

  it("records alternating below-threshold failures in daily history without triggering false outages or alerts", async (t) => {
    const { db, raw } = createMemorySqlDatabase();
    t.after(() => raw.close());
    const destinations = [makeAlert({ monitors: [MONITOR.id] })];
    const subscriptions = indexSubscriptions(destinations);

    for (let tick = 0; tick < 6; tick++) {
      await recordCheckResults(db, [MONITOR], [result(MONITOR.id, tick, tick % 2 === 0)], {
        scheduledTime: TEST_NOW + tick * step,
        subscriptions,
      });
    }

    const snap = await loadPageSnapshot(db, [MONITOR.id], utcDayKey(TEST_NOW));
    assert.equal(snap.states.get(MONITOR.id)?.status, "up");
    assert.equal(consecutiveFailures(raw, MONITOR.id), 1);
    assert.equal(snap.dailyStats.get(MONITOR.id)?.[0]?.total_checks, 6);
    assert.equal(snap.dailyStats.get(MONITOR.id)?.[0]?.up_checks, 3);
    assert.equal(snap.dailyStats.get(MONITOR.id)?.[0]?.down_checks, 3);
    assert.deepEqual(await claimAlerts(db, destinations, TEST_NOW + 6 * step), []);
  });
});
