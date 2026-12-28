import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderStatusBadge } from "../src/badge.ts";
import { buildStatusPageView } from "../src/view.ts";
import { makeDay, makeMonitor, makePage, makeState, TEST_NOW } from "./helpers.ts";

describe("renderStatusBadge", () => {
  it("renders valid, escaped SVG pills for all page statuses", () => {
    const scenarios = [
      {
        label: "pending",
        states: new Map(),
        stats: new Map(),
        expectedText: "PENDING",
        expectedColor: "#858a94",
      },
      {
        label: "operational",
        states: new Map([["api", makeState("api", "up", TEST_NOW - 60_000, 30)]]),
        stats: new Map([["api", [makeDay("api", "2026-11-27", 100, 0, 30)]]]),
        expectedText: "OPERATIONAL · 100.00%",
        expectedColor: "#32d74b",
      },
      {
        label: "degraded",
        states: new Map([
          ["api", makeState("api", "up", TEST_NOW - 60_000, 30)],
          ["web", makeState("web", "down", TEST_NOW - 60_000, 400)],
        ]),
        stats: new Map([
          ["api", [makeDay("api", "2026-11-27", 99, 1, 30)]],
          ["web", [makeDay("web", "2026-11-27", 95, 5, 400)]],
        ]),
        expectedText: "DEGRADED · 97.00%",
        expectedColor: "#f59e0b",
      },
      {
        label: "outage",
        states: new Map([
          ["api", makeState("api", "down", TEST_NOW - 60_000, 500)],
          ["web", makeState("web", "down", TEST_NOW - 60_000, 500)],
        ]),
        stats: new Map([["api", [makeDay("api", "2026-11-27", 0, 10, 500)]]]),
        expectedText: "OUTAGE · 0.00%",
        expectedColor: "#ff4520",
      },
      {
        label: "unknown",
        states: new Map([["api", makeState("api", "unknown", TEST_NOW - 60_000, null)]]),
        stats: new Map(),
        expectedText: "UNKNOWN",
        expectedColor: "#858a94",
      },
    ] as const;

    for (const scenario of scenarios) {
      const monitors =
        scenario.label === "degraded" || scenario.label === "outage"
          ? [makeMonitor({ id: "api" }), makeMonitor({ id: "web", name: "Web" })]
          : [makeMonitor({ id: "api" })];
      const view = buildStatusPageView({
        page: makePage({ title: 'Harbor <Prod> & "Co"' }),
        monitors,
        snapshot: { states: scenario.states, dailyStats: scenario.stats },
        iconUrl: "/icons/example.svg",
        nowMs: TEST_NOW,
      });

      const svg = renderStatusBadge(view);
      assert.ok(svg.startsWith("<svg "), scenario.label);
      assert.ok(svg.endsWith("</svg>"), scenario.label);
      assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'), scenario.label);
      assert.ok(svg.includes("HARBOR &lt;PROD&gt; &amp; &quot;CO&quot;"), scenario.label);
      assert.ok(svg.includes(scenario.expectedText), scenario.label);
      assert.ok(svg.includes(scenario.expectedColor), scenario.label);
      assert.equal(svg.includes("<Prod>"), false, scenario.label);
    }
  });

  it("renders per-service badges including active, down, overdue, pending, and truncates long labels", () => {
    const longName = "Very Long Service Name Exceeding Maximum Label Width";
    const view = buildStatusPageView({
      page: makePage({ title: "Harbor" }),
      monitors: [
        makeMonitor({ id: "up-svc", name: longName }),
        makeMonitor({ id: "down-svc", name: "Public API" }),
        makeMonitor({ id: "stale-svc", name: "Worker", intervalMinutes: 5 }),
        makeMonitor({ id: "pending-svc", name: "Queue" }),
      ],
      snapshot: {
        states: new Map([
          ["up-svc", makeState("up-svc", "up", TEST_NOW - 60_000, 42)],
          ["down-svc", makeState("down-svc", "down", TEST_NOW - 60_000, 500)],
          ["stale-svc", makeState("stale-svc", "up", TEST_NOW - 15 * 60_000, 42)],
        ]),
        dailyStats: new Map([
          ["up-svc", [makeDay("up-svc", "2026-11-27", 99, 1, 42)]],
          ["down-svc", [makeDay("down-svc", "2026-11-27", 80, 20, 500)]],
        ]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });

    const upSvg = renderStatusBadge(view, view.services[0]);
    assert.ok(upSvg.includes("…"));
    assert.ok(upSvg.includes("ACTIVE · 99.00%"));
    assert.ok(upSvg.includes("#32d74b"));

    const downSvg = renderStatusBadge(view, view.services[1]);
    assert.ok(downSvg.includes("PUBLIC API"));
    assert.ok(downSvg.includes("DOWN · 80.00%"));
    assert.ok(downSvg.includes("#ff4520"));

    const staleSvg = renderStatusBadge(view, view.services[2]);
    assert.ok(staleSvg.includes("WORKER"));
    assert.ok(staleSvg.includes("OVERDUE"));
    assert.ok(staleSvg.includes("#858a94"));

    const pendingSvg = renderStatusBadge(view, view.services[3]);
    assert.ok(pendingSvg.includes("QUEUE"));
    assert.ok(pendingSvg.includes("PENDING"));

    const cjkView = buildStatusPageView({
      page: makePage({ title: "東京ステータス" }),
      monitors: [makeMonitor({ id: "api" })],
      snapshot: { states: new Map(), dailyStats: new Map() },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    const cjkSvg = renderStatusBadge(cjkView);
    assert.ok(cjkSvg.includes("東京ステータス"));
  });
});
