import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PageSnapshot } from "../src/db.ts";
import { getTemplate, listTemplateNames } from "../src/templates/index.ts";
import { buildStatusPageView } from "../src/view.ts";
import { makeDay, makeMonitor, makePage, makeState, TEST_NOW } from "./helpers.ts";

const PAGE = makePage();
const MON_A = makeMonitor();
const MON_B = makeMonitor({ id: "web", name: "Web", description: "Frontend app" });

describe("view builder and default template rendering", () => {
  it("classifies operational, degraded, outage, and unknown states across view and HTML", () => {
    const template = getTemplate("default");
    assert.ok(listTemplateNames().includes("default"));
    assert.equal(getTemplate("nonexistent"), template);

    const emptyView = buildStatusPageView({
      page: PAGE,
      monitors: [],
      snapshot: { states: new Map(), dailyStats: new Map() },
      iconUrl: "/icons/fyr-default.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(emptyView.overallStatus, "unknown");
    assert.equal(emptyView.nextCheckAt, null);
    const emptyHtml = template.render(emptyView);
    assert.ok(emptyHtml.includes("AWAITING FIRST CHECK"));
    assert.ok(!emptyHtml.includes('<hr class="divider" />'));

    const partialSnapshot: PageSnapshot = {
      states: new Map([
        ["api", makeState("api", "up", TEST_NOW - 2 * 60_000, 35)],
        ["web", makeState("web", "down", TEST_NOW - 2 * 60_000, 120)],
      ]),
      dailyStats: new Map([
        ["api", [makeDay("api", "2026-11-27", 100, 0, 35)]],
        ["web", [makeDay("web", "2026-11-27", 98, 2, 120)]],
      ]),
    };
    const degradedView = buildStatusPageView({
      page: PAGE,
      monitors: [MON_A, MON_B],
      snapshot: partialSnapshot,
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(degradedView.overallStatus, "degraded");
    assert.equal(degradedView.services[0]?.summary, "100 SUCCESSFUL CHECKS");
    assert.equal(degradedView.services[1]?.summary, "1 BRIEF DEGRADATION · NOV 27");
    const degradedHtml = template.render(degradedView);
    assert.ok(degradedHtml.includes("PARTIAL SERVICE DEGRADATION"));
    assert.ok(degradedHtml.includes("DOWN"));
    assert.ok(degradedHtml.includes("2 MIN AGO"));

    const outageSnapshot: PageSnapshot = {
      states: new Map([
        ["api", makeState("api", "down", TEST_NOW - 3 * 3600_000, 500)],
        ["web", makeState("web", "down", TEST_NOW - 3 * 3600_000, 600)],
      ]),
      dailyStats: new Map([
        ["api", [makeDay("api", "2026-11-25", 10, 5), makeDay("api", "2026-11-27", 10, 10)]],
        ["web", [makeDay("web", "2026-11-27", 5, 10)]],
      ]),
    };
    const outageView = buildStatusPageView({
      page: { ...PAGE, siteUrl: "javascript:alert(1)" },
      monitors: [MON_A, MON_B].map((monitor) => ({ ...monitor, intervalMinutes: 120 })),
      snapshot: outageSnapshot,
      iconUrl: "https://evil.example/icon.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(outageView.overallStatus, "outage");
    assert.equal(outageView.siteHost, null);
    assert.equal(outageView.services[0]?.summary, "2 INCIDENT DAYS · LAST NOV 27");
    assert.equal(outageView.services[1]?.summary, "10 FAILED CHECKS · NOV 27");
    assert.equal(outageView.heroDays.at(-1)?.status, "down");
    const outageHtml = template.render(outageView);
    assert.ok(outageHtml.includes("MAJOR SERVICE OUTAGE"));
    assert.ok(outageHtml.includes("DOWN"));
    assert.ok(outageHtml.includes("3 HR AGO"));
    assert.ok(!outageHtml.includes("javascript:alert"));
    assert.ok(outageHtml.includes("/icons/fyr-default.svg"));
  });

  it("expires each service independently without changing recorded history", () => {
    const snapshot = {
      states: new Map([
        ["api", makeState("api", "up", TEST_NOW)],
        ["web", makeState("web", "up", TEST_NOW)],
      ]),
      dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 1, 0)]]]),
    };
    const viewAt = (minutes: number) =>
      buildStatusPageView({
        page: PAGE,
        monitors: [MON_A, { ...MON_B, intervalMinutes: 30 }],
        snapshot,
        nowMs: TEST_NOW + minutes * 60_000,
        iconUrl: "/icons/example.svg",
      });

    assert.equal(viewAt(9).overallStatus, "operational");
    const stale = viewAt(10);
    assert.equal(stale.overallStatus, "unknown");
    assert.deepEqual(
      stale.services.map((s) => s.status),
      ["unknown", "up"],
    );
    assert.equal(stale.services[0]?.lastCheckedAt, TEST_NOW);
    assert.equal(stale.services[0]?.uptimePct, 100);
    assert.equal(stale.services[0]?.summary, "1 SUCCESSFUL CHECK");
    assert.equal(snapshot.states.get("api")?.status, "up");
    const rendered = getTemplate("default").render(stale);
    assert.match(rendered, /OVERDUE/);
    assert.doesNotMatch(rendered, /AWAITING FIRST CHECK|ALL SYSTEMS OPERATIONAL/);

    snapshot.states.set("web", makeState("web", "down", TEST_NOW));
    assert.equal(viewAt(10).overallStatus, "degraded");
    assert.equal(viewAt(60).overallStatus, "unknown");
    assert.equal(viewAt(91 * 1440).services[0]?.summary, "NO RECENT CHECKS");
  });

  it("excludes out-of-window rows, avoids double-rounding hero latency, and computes exact cadence", () => {
    const view = buildStatusPageView({
      page: makePage(),
      monitors: [
        makeMonitor({ id: "api", intervalMinutes: 15 }),
        makeMonitor({ id: "web", intervalMinutes: 30 }),
      ],
      snapshot: {
        states: new Map([
          ["api", makeState("api", "up", TEST_NOW - 48 * 3600_000, 10)],
          ["web", makeState("web", "up", TEST_NOW - 48 * 3600_000, 12)],
        ]),
        dailyStats: new Map([
          [
            "api",
            [
              makeDay("api", "2025-01-01", 0, 50, 999),
              {
                monitor_id: "api",
                day: "2026-11-27",
                total_checks: 3,
                up_checks: 3,
                down_checks: 0,
                latency_sum_ms: 31,
              },
            ],
          ],
          [
            "web",
            [
              {
                monitor_id: "web",
                day: "2026-11-27",
                total_checks: 4,
                up_checks: 4,
                down_checks: 0,
                latency_sum_ms: 43,
              },
            ],
          ],
        ]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });

    assert.equal(view.cadenceMinutes, 15);
    assert.equal(view.combinedUptimePct, 100);
    // Exact combined average: (31 + 43) / 7 = 10.57 -> 11ms (rounded-weighted would give 10ms)
    assert.equal(view.heroDays.at(-1)?.avgLatencyMs, 11);
    const rendered = getTemplate("default").render(view);
    assert.ok(rendered.includes("2D AGO"));
  });

  it("places unordered rows on the right dates and keeps gaps and the worst daily status", () => {
    const dailyStats = new Map([
      ["api", [makeDay("api", "2026-11-27", 98, 2), makeDay("api", "2026-11-25", 0, 1)]],
      ["web", [makeDay("web", "2026-11-25", 999, 1), makeDay("web", "2026-11-27", 100, 0)]],
    ]);
    for (const monitors of [
      [MON_A, MON_B],
      [MON_B, MON_A],
    ]) {
      const view = buildStatusPageView({
        page: PAGE,
        monitors,
        snapshot: { states: new Map(), dailyStats },
        iconUrl: "/icons/example.svg",
        nowMs: TEST_NOW,
      });
      assert.deepEqual(
        view.heroDays.slice(-3).map((day) => day.status),
        ["down", "none", "degraded"],
      );
      const api = view.services.find((service) => service.id === "api");
      assert.equal(api?.summary, "2 INCIDENT DAYS · LAST NOV 27");
    }
  });

  it("formats JUST NOW and clamps degraded day readouts below 100.0%", () => {
    const view = buildStatusPageView({
      page: PAGE,
      monitors: [MON_A],
      snapshot: {
        states: new Map([["api", makeState("api", "up", TEST_NOW - 15_000, 28)]]),
        dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 2879, 1, 28)]]]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    const rendered = getTemplate("default").render(view);
    assert.ok(rendered.includes("JUST NOW"));
    assert.ok(rendered.includes("99.9% UP"));
    assert.ok(rendered.includes("ALL SYSTEMS OPERATIONAL"));
    assert.ok(rendered.includes('data-bar="hero"'));
    assert.ok(rendered.includes('data-bar="svc-api"'));
    assert.ok(rendered.includes(`data-last-checked="${TEST_NOW - 15_000}"`));
    assert.ok(rendered.includes('data-cadence="5"'));
    assert.equal(rendered.includes("data-readout="), false);
    assert.equal(rendered.includes("/assets/fyr.js"), false);
  });

  it("clamps 90-day uptime below 100.00% whenever any failure occurred", () => {
    const view = buildStatusPageView({
      page: PAGE,
      monitors: [MON_A],
      snapshot: {
        states: new Map([["api", makeState("api", "up", TEST_NOW - 15_000, 28)]]),
        dailyStats: new Map([
          [
            "api",
            [makeDay("api", "2026-11-26", 25632, 0, 28), makeDay("api", "2026-11-27", 287, 1, 28)],
          ],
        ]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(view.combinedUptimePct, 99.99);
    assert.equal(view.services[0]?.uptimePct, 99.99);
    assert.equal(view.services[0]?.summary, "1 BRIEF DEGRADATION · NOV 27");
    const rendered = getTemplate("default").render(view);
    assert.ok(rendered.includes("99.99%"));
    assert.equal(rendered.includes("100.00%"), false);
  });

  it("computes nextCheckAt from the earliest per-monitor due time across mixed intervals", () => {
    const t20 = Date.UTC(2026, 10, 27, 12, 20, 0);
    const t30 = Date.UTC(2026, 10, 27, 12, 30, 0);
    const now = Date.UTC(2026, 10, 27, 12, 31, 0);

    const mixedView = buildStatusPageView({
      page: PAGE,
      monitors: [
        makeMonitor({ id: "fast", intervalMinutes: 20 }),
        makeMonitor({ id: "slow", intervalMinutes: 30 }),
      ],
      snapshot: {
        states: new Map([
          ["fast", makeState("fast", "up", t20, 20)],
          ["slow", makeState("slow", "up", t30, 30)],
        ]),
        dailyStats: new Map(),
      },
      iconUrl: "/icons/example.svg",
      nowMs: now,
    });
    assert.equal(mixedView.lastCheckedAt, t30);
    assert.equal(mixedView.cadenceMinutes, 20);
    // Earliest due check is fast (12:20 + 20m = 12:40), not slow (12:30 + 30m = 13:00)
    assert.equal(mixedView.nextCheckAt, Date.UTC(2026, 10, 27, 12, 40, 0));

    // A newly added unchecked monitor alongside an existing checked monitor is due immediately
    const partialUncheckedView = buildStatusPageView({
      page: PAGE,
      monitors: [
        makeMonitor({ id: "fast", intervalMinutes: 20 }),
        makeMonitor({ id: "brand-new", intervalMinutes: 20 }),
      ],
      snapshot: {
        states: new Map([["fast", makeState("fast", "up", t20, 20)]]),
        dailyStats: new Map(),
      },
      iconUrl: "/icons/example.svg",
      nowMs: now,
    });
    assert.equal(partialUncheckedView.nextCheckAt, now);
    assert.equal(partialUncheckedView.overallStatus, "unknown");
  });

  it("summarizes unconfirmed initial failures as awaiting confirmation and avoids labeling unconfirmed failed days as outages", () => {
    const firstFailurePending = buildStatusPageView({
      page: PAGE,
      monitors: [MON_A],
      snapshot: {
        states: new Map([["api", makeState("api", "unknown", TEST_NOW - 60_000, null)]]),
        dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 0, 1, 500)]]]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(firstFailurePending.services[0]?.status, "unknown");
    assert.equal(firstFailurePending.services[0]?.uptimePct, 0);
    assert.equal(firstFailurePending.services[0]?.summary, "AWAITING CONFIRMATION");

    const singleBlipAfterMidnight = buildStatusPageView({
      page: PAGE,
      monitors: [MON_A],
      snapshot: {
        states: new Map([["api", makeState("api", "up", TEST_NOW - 60_000, 35)]]),
        dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 5, 1, 50)]]]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(singleBlipAfterMidnight.services[0]?.status, "up");
    assert.equal(singleBlipAfterMidnight.services[0]?.summary, "1 FAILED CHECK · NOV 27");
    assert.equal(singleBlipAfterMidnight.services[0]?.summary.includes("OUTAGE"), false);

    const twoHourlyBlips = buildStatusPageView({
      page: PAGE,
      monitors: [makeMonitor({ intervalMinutes: 60 })],
      snapshot: {
        states: new Map([["api", makeState("api", "up", TEST_NOW - 60_000, 35)]]),
        dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 22, 2, 50)]]]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(twoHourlyBlips.services[0]?.status, "up");
    assert.equal(twoHourlyBlips.services[0]?.summary, "2 FAILED CHECKS · NOV 27");

    // Stale unconfirmed failures and unconfirmed failures after prior successes still summarize history.
    const staleUnknown = buildStatusPageView({
      page: PAGE,
      monitors: [MON_A],
      snapshot: {
        states: new Map([["api", makeState("api", "unknown", TEST_NOW - 15 * 60_000, null)]]),
        dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 0, 1, 500)]]]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(staleUnknown.services[0]?.stale, true);
    assert.equal(staleUnknown.services[0]?.summary, "1 FAILED CHECK · NOV 27");

    const unknownAfterSuccess = buildStatusPageView({
      page: PAGE,
      monitors: [MON_A],
      snapshot: {
        states: new Map([["api", makeState("api", "unknown", TEST_NOW - 60_000, null)]]),
        dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 5, 1, 50)]]]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(unknownAfterSuccess.services[0]?.summary, "1 FAILED CHECK · NOV 27");

    const legacyDegraded = buildStatusPageView({
      page: PAGE,
      monitors: [MON_A],
      snapshot: {
        states: new Map([["api", makeState("api", "degraded", TEST_NOW - 60_000, null)]]),
        dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 0, 1, 500)]]]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    assert.equal(legacyDegraded.services[0]?.summary, "AWAITING CONFIRMATION");
  });
});
