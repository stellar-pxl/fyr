import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeAlert, makeMonitor, makePage, TEST_NOW } from "./helpers.ts";
import { createTestWorker, MULTI_PAGE_CONFIG } from "./worker-fixture.ts";

const secrets = {
  SLACK_OPS_URL: "https://hooks.slack.com/services/T1/B1/S1",
  ALPHA_HOOK_URL: "https://hook.example/alpha",
};

describe("Scheduled alert delivery", () => {
  it("attempts each transition once per destination and tolerates delivery failures", async (t) => {
    const slack: string[] = [];
    const webhook: string[] = [];
    let now = TEST_NOW;
    let down = false;
    let deliveryFails = false;
    const { tick } = createTestWorker(t, {
      config: {
        ...MULTI_PAGE_CONFIG,
        alerts: [
          makeAlert({
            id: "ops-slack",
            adapter: "slack",
            urlEnv: "SLACK_OPS_URL",
            monitors: ["alpha-api", "beta-health"],
          }),
          makeAlert({ id: "alpha-hook", urlEnv: "ALPHA_HOOK_URL", monitors: ["alpha-api"] }),
        ],
      },
      now: () => now,
      fetchImpl: async (url, init) => {
        if (init?.method !== "POST") {
          if (down && String(url).includes("alpha.example")) {
            return new Response(null, { status: 503 });
          }
          return Response.json({ ok: true });
        }
        const payload = JSON.parse(String(init.body));
        if (url === secrets.SLACK_OPS_URL) slack.push(payload.text);
        if (url === secrets.ALPHA_HOOK_URL) webhook.push(payload.event);
        if (deliveryFails) throw new Error("webhook unreachable");
        return new Response(null);
      },
    });

    await tick(secrets);
    down = true;
    now += 300_000;
    await tick(secrets);
    assert.deepEqual(slack, []);
    assert.deepEqual(webhook, []);

    now += 300_000;
    await tick(secrets);
    assert.equal(slack.length, 1);
    assert.match(slack[0]!, /^\[DOWN\]/);
    assert.deepEqual(webhook, ["monitor.down"]);

    now += 300_000;
    await tick(secrets);
    assert.equal(slack.length, 1);
    assert.equal(webhook.length, 1);

    const warnings = t.mock.method(console, "warn", () => {}).mock;
    down = false;
    deliveryFails = true;
    now += 300_000;
    await tick(secrets);
    assert.equal(slack.length, 2);
    assert.match(slack[1]!, /^\[UP\]/);
    assert.deepEqual(webhook, ["monitor.down", "monitor.up"]);
    assert.equal(warnings.callCount(), 2);
  });

  it("delivers only committed alerts when the second D1 batch fails", async (t) => {
    const monitors = makeOutageMonitors(30);
    const slack: string[] = [];
    const { db, tick } = createTestWorker(t, {
      config: {
        ...MULTI_PAGE_CONFIG,
        pages: [makePage()],
        monitors,
        alerts: [
          makeAlert({
            adapter: "slack",
            urlEnv: "SLACK_OPS_URL",
            monitors: monitors.map(({ id }) => id),
          }),
        ],
      },
      fetchImpl: async (url, init) => {
        if (url !== secrets.SLACK_OPS_URL) return new Response(null, { status: 503 });
        slack.push(JSON.parse(String(init?.body)).text);
        return new Response(null);
      },
    });
    const batches = t.mock.method(db, "batch").mock;
    batches.mockImplementationOnce(async () => {
      throw new Error("second batch failed");
    }, 1);

    await assert.rejects(tick(secrets), /second batch failed/);
    assert.deepEqual(slack, ["fyr alert: 16 services are down"]);
  });

  it("retries a committed alert on an idle tick after D1 fails during dispatch", async (t) => {
    let now = TEST_NOW;
    const events: string[] = [];
    const { db, tick } = createTestWorker(t, {
      config: {
        ...MULTI_PAGE_CONFIG,
        pages: [makePage()],
        monitors: [makeMonitor({ failureThreshold: 1 })],
        alerts: [makeAlert({ urlEnv: "ALPHA_HOOK_URL" })],
      },
      now: () => now,
      fetchImpl: async (url, init) => {
        if (url !== secrets.ALPHA_HOOK_URL) return new Response(null, { status: 503 });
        events.push(JSON.parse(String(init?.body)).event);
        return new Response(null);
      },
    });
    const errors = t.mock.method(console, "error", () => {}).mock;
    const batches = t.mock.method(db, "batch").mock;
    batches.mockImplementationOnce(async () => {
      throw new Error("claim failed");
    }, 1);
    await tick(secrets);
    assert.equal(errors.callCount(), 1);
    assert.deepEqual(events, []);
    now += 60_000;
    await tick(secrets);
    assert.deepEqual(events, ["monitor.down"]);
  });

  it("writes only state and history for each monitor when alerts are disabled", async (t) => {
    const { db, tick } = createTestWorker(t, {
      config: { ...MULTI_PAGE_CONFIG, pages: [makePage()], monitors: makeOutageMonitors(17) },
      fetchImpl: async () => new Response(null, { status: 503 }),
    });
    const batches = t.mock.method(db, "batch").mock;
    const queries = t.mock.method(db, "prepare").mock;

    await tick();
    assert.deepEqual(
      batches.calls.map(({ arguments: [statements] }) => statements.length),
      [34],
    );
    assert.ok(queries.calls.every(({ arguments: [sql] }) => !sql.includes("SELECT status")));
  });
});

function makeOutageMonitors(count: number) {
  return Array.from({ length: count }, (_, i) =>
    makeMonitor({
      id: `m-${i}`,
      name: `Monitor ${i}`,
      url: `https://example.com/${i}`,
      failureThreshold: 1,
    }),
  );
}
