import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { discordAlertAdapter } from "../src/alerts/discord.ts";
import {
  type DispatchAlertsOptions,
  dispatchAlerts,
  parseAlertTargetUrl,
  sanitizeAlertError,
} from "../src/alerts/dispatch.ts";
import { getAlertAdapter, listAlertAdapterTypes } from "../src/alerts/index.ts";
import { slackAlertAdapter } from "../src/alerts/slack.ts";
import type { AlertEvent } from "../src/alerts/types.ts";
import { webhookAlertAdapter } from "../src/alerts/webhook.ts";
import { parseConfig } from "../src/config.ts";
import type { MonitorTransition } from "../src/status.ts";
import { envRef, makeAlert, TEST_NOW } from "./helpers.ts";

function dispatchTransitions({
  transitions,
  ...options
}: Omit<DispatchAlertsOptions, "deliveries"> & { transitions: readonly MonitorTransition[] }) {
  const deliveries = options.config.alerts.flatMap(({ id, adapter, urlEnv }) =>
    transitions.map((transition) => ({ ...transition, alertId: id, adapter, urlEnv, attempts: 1 })),
  );
  return dispatchAlerts({ ...options, deliveries: deliveries.map((d, id) => ({ ...d, id })) });
}

function makeEvent(overrides: Partial<AlertEvent> = {}): AlertEvent {
  return {
    transition: "down",
    previousStatus: "up",
    occurredAt: new Date(TEST_NOW).toISOString(),
    checkedAt: TEST_NOW,
    monitor: {
      id: "alpha-api",
      name: "API & Web",
      description: "Core HTTP API",
      group: "alpha",
      url: "https://alpha.example/healthz",
    },
    page: {
      host: "status.alpha.example",
      title: "Alpha",
      url: "https://status.alpha.example",
    },
    probe: {
      statusCode: 503,
      latencyMs: 142,
      error: "expected HTTP 200, got 503",
      consecutiveFailures: 2,
    },
    ...overrides,
  };
}

describe("alert adapter registry & contract", () => {
  it("lists built-in adapters and rejects Object.prototype keys", () => {
    const types = listAlertAdapterTypes();
    assert.deepEqual(types, ["webhook", "slack", "discord"]);
    assert.equal(getAlertAdapter("webhook"), webhookAlertAdapter);
    assert.equal(getAlertAdapter("slack"), slackAlertAdapter);
    assert.equal(getAlertAdapter("discord"), discordAlertAdapter);
    assert.equal(getAlertAdapter("unknown"), undefined);
    assert.equal(getAlertAdapter("toString"), undefined);
    assert.equal(getAlertAdapter("constructor"), undefined);
    assert.equal(getAlertAdapter("__proto__"), undefined);
  });

  for (const type of listAlertAdapterTypes()) {
    describe(`adapter "${type}"`, () => {
      const adapter = getAlertAdapter(type)!;
      const alert = makeAlert({ id: `test-${type}`, adapter: type });

      it("returns no requests for empty events and valid JSON POSTs for down/up events", () => {
        assert.deepEqual(adapter.formatRequests([], alert), []);

        for (const event of [
          makeEvent({ transition: "down" }),
          makeEvent({
            transition: "up",
            previousStatus: "down",
            probe: { statusCode: 200, latencyMs: 38, error: null, consecutiveFailures: 0 },
          }),
        ]) {
          const requests = adapter.formatRequests([event], alert);
          assert.equal(requests.length, 1);
          const req = requests[0]!;
          assert.equal(req.method, "POST");
          assert.match(req.headers["content-type"] ?? "", /application\/json/);
          assert.doesNotThrow(() => JSON.parse(req.body));
        }
      });

      it("preserves well-formed Unicode without U+FFFD corruption and accounts for all events in large batches", () => {
        const { page: _omit, ...noPageEvent } = makeEvent({
          monitor: {
            id: "astral-api",
            name: `A${"🐝".repeat(120)} & API`,
            group: "core",
            url: "https://example.com/healthz",
          },
          probe: {
            statusCode: 503,
            latencyMs: 99,
            error: `err ${"🔥".repeat(120)}`,
            consecutiveFailures: 2,
          },
        });
        const single = adapter.formatRequests([noPageEvent], alert);
        assert.equal(single.length, 1);
        assert.equal(single[0]!.body.isWellFormed(), true);
        assert.equal(single[0]!.body.includes("\uFFFD"), false);
        assert.doesNotThrow(() => JSON.parse(single[0]!.body));

        const batch = Array.from({ length: 30 }, (_, idx) =>
          makeEvent({
            transition: idx % 2 === 0 ? "down" : "up",
            previousStatus: idx % 2 === 0 ? "up" : "down",
            monitor: {
              id: `svc-${idx}`,
              name: `Service ${idx} ${"🐝".repeat(25)}`,
              group: "core",
              url: `https://svc-${idx}.example/healthz`,
            },
            probe:
              idx % 2 === 0
                ? { statusCode: 503, latencyMs: 120, error: "HTTP 503", consecutiveFailures: 2 }
                : { statusCode: 200, latencyMs: 35, error: null, consecutiveFailures: 0 },
          }),
        );
        const batchReqs = adapter.formatRequests(batch, alert);
        assert.ok(batchReqs.length >= 1);
        assert.equal(
          batchReqs.reduce((sum, req) => sum + req.eventCount, 0),
          batch.length,
        );
        for (const req of batchReqs) {
          assert.equal(req.method, "POST");
          assert.equal(req.body.isWellFormed(), true);
          assert.equal(req.body.includes("\uFFFD"), false);
          assert.ok(req.body.length <= 32_768, `adapter "${type}" payload exceeded 32 KiB`);
          assert.doesNotThrow(() => JSON.parse(req.body));
        }
      });
    });
  }
});

describe("webhookAlertAdapter", () => {
  it("emits one flat JSON POST per transition with optional page omitted when absent", () => {
    const downEvent = makeEvent();
    const { page: _omitted, ...withoutPage } = makeEvent({
      transition: "up",
      previousStatus: "down",
      monitor: {
        id: "beta-health",
        name: "App & Database",
        group: "beta",
        url: "https://beta.example/healthz",
      },
      probe: { statusCode: 200, latencyMs: 41, error: null, consecutiveFailures: 0 },
    });

    const requests = webhookAlertAdapter.formatRequests([downEvent, withoutPage], makeAlert());
    assert.equal(requests.length, 2);

    const first = JSON.parse(requests[0]!.body) as Record<string, unknown>;
    assert.equal(first.event, "monitor.down");
    assert.equal(first.occurredAt, new Date(TEST_NOW).toISOString());
    assert.equal(first.previousStatus, "up");
    assert.deepEqual(first.monitor, downEvent.monitor);
    assert.deepEqual(first.page, downEvent.page);
    assert.deepEqual(first.probe, downEvent.probe);

    const second = JSON.parse(requests[1]!.body) as Record<string, unknown>;
    assert.equal(second.event, "monitor.up");
    assert.equal("page" in second, false);
  });
});

describe("slackAlertAdapter", () => {
  it("formats single outage and recovery messages with escaped mrkdwn and status colors", () => {
    const alert = makeAlert({ id: "ops-slack", adapter: "slack" });

    const downEvent = makeEvent({
      monitor: {
        id: "alpha-api",
        name: "API & <!channel> <https://evil.example|click>",
        group: "alpha",
        url: "https://alpha.example/healthz",
      },
      page: {
        host: "status.alpha.example",
        title: "Alpha <Prod> & Co",
        url: "https://status.alpha.example",
      },
      probe: {
        statusCode: 503,
        latencyMs: 125,
        error: "line1\n`<!here>`\r\nline2",
        consecutiveFailures: 2,
      },
    });
    const downReq = slackAlertAdapter.formatRequests([downEvent], alert)[0]!;
    const downPayload = JSON.parse(downReq.body) as {
      text: string;
      attachments: { color: string; blocks: unknown[] }[];
    };
    assert.equal(downPayload.attachments[0]?.color, "#ef4444");
    assert.ok(downPayload.text.includes("[DOWN]"));
    assert.equal(downReq.body.includes("<!channel>"), false);
    assert.equal(downReq.body.includes("<!here>"), false);
    assert.equal(downReq.body.includes("<https://evil.example|click>"), false);
    assert.ok(downReq.body.includes("&lt;!channel&gt;"));
    assert.ok(downReq.body.includes("<https://status.alpha.example|Alpha &lt;Prod&gt; &amp; Co>"));

    const upEvent = makeEvent({
      transition: "up",
      previousStatus: "down",
      page: {
        host: "status.alpha.example",
        title: "Alpha",
        url: "javascript:alert(1)",
      },
      probe: { statusCode: 200, latencyMs: 32, error: null, consecutiveFailures: 0 },
    });
    const upReq = slackAlertAdapter.formatRequests([upEvent], alert)[0]!;
    const upPayload = JSON.parse(upReq.body) as {
      text: string;
      attachments: { color: string; blocks: unknown[] }[];
    };
    assert.equal(upPayload.attachments[0]?.color, "#22c55e");
    assert.ok(upPayload.text.includes("[UP]"));
    assert.equal(upReq.body.includes("javascript:alert"), false);
  });

  it("bundles multiple same-tick transitions into one Slack message and caps overflow", () => {
    const alert = makeAlert({ id: "ops-slack", adapter: "slack" });

    // All down -> red
    const twoDown = slackAlertAdapter.formatRequests(
      [
        makeEvent({ monitor: { id: "m1", name: "API", group: "g", url: "https://a.example" } }),
        makeEvent({
          monitor: { id: "m2", name: "Web", group: "g", url: "https://b.example" },
          probe: { statusCode: null, latencyMs: 8000, error: "timeout", consecutiveFailures: 2 },
        }),
      ],
      alert,
    );
    assert.equal(twoDown.length, 1);
    const twoDownPayload = JSON.parse(twoDown[0]!.body) as {
      text: string;
      attachments: { color: string }[];
    };
    assert.equal(twoDownPayload.attachments[0]?.color, "#ef4444");
    assert.ok(twoDownPayload.text.includes("2 services are down"));

    // All up -> green
    const twoUp = slackAlertAdapter.formatRequests(
      [
        makeEvent({
          transition: "up",
          previousStatus: "down",
          probe: { statusCode: 200, latencyMs: 30, error: null, consecutiveFailures: 0 },
        }),
        makeEvent({
          transition: "up",
          previousStatus: "down",
          monitor: { id: "m2", name: "Web", group: "g", url: "https://b.example" },
          probe: { statusCode: 200, latencyMs: 40, error: null, consecutiveFailures: 0 },
        }),
      ],
      alert,
    );
    assert.equal(twoUp.length, 1);
    const twoUpPayload = JSON.parse(twoUp[0]!.body) as {
      text: string;
      attachments: { color: string }[];
    };
    assert.equal(twoUpPayload.attachments[0]?.color, "#22c55e");
    assert.ok(twoUpPayload.text.includes("2 services recovered"));

    // Mixed + >15 overflow -> amber and capped list with overflow summary
    const mixed = Array.from({ length: 18 }, (_, i) =>
      makeEvent({
        transition: i % 2 === 0 ? "down" : "up",
        previousStatus: i % 2 === 0 ? "up" : "down",
        monitor: { id: `m-${i}`, name: `Service ${i}`, group: "g", url: `https://s${i}.example` },
        probe:
          i % 2 === 0
            ? { statusCode: 500, latencyMs: 100, error: "HTTP 500", consecutiveFailures: 2 }
            : { statusCode: 200, latencyMs: 25, error: null, consecutiveFailures: 0 },
      }),
    );
    const mixedReqs = slackAlertAdapter.formatRequests(mixed, alert);
    assert.equal(mixedReqs.length, 1);
    const mixedPayload = JSON.parse(mixedReqs[0]!.body) as {
      text: string;
      attachments: { color: string; blocks: { text?: { text: string } }[] }[];
    };
    assert.equal(mixedPayload.attachments[0]?.color, "#f59e0b");
    assert.ok(mixedPayload.text.includes("9 down, 9 recovered"));
    assert.ok(mixedReqs[0]!.body.includes("and 3 more"));
    assert.equal(mixedReqs[0]!.eventCount, 18);

    // Enforces Slack's 3,000-char section limit even with verbose names/errors
    const verboseEvents = Array.from({ length: 15 }, (_, i) =>
      makeEvent({
        monitor: {
          id: `v-${i}`,
          name: `Very Long Service Name ${i} ${"x".repeat(80)}`,
          group: "g",
          url: `https://v${i}.example`,
        },
        page: {
          host: "status.very-long-example-domain.dev",
          title: `Page Title ${"y".repeat(80)}`,
          url: "https://status.very-long-example-domain.dev/path|spoof",
        },
        probe: {
          statusCode: 503,
          latencyMs: 500,
          error: `${"z".repeat(158)}&<>`,
          consecutiveFailures: 1,
        },
      }),
    );
    const verboseReq = slackAlertAdapter.formatRequests(verboseEvents, alert)[0]!;
    const verbosePayload = JSON.parse(verboseReq.body) as {
      attachments: { blocks: { text?: { text: string } }[] }[];
    };
    const sectionText = verbosePayload.attachments[0]?.blocks[0]?.text?.text ?? "";
    assert.ok(sectionText.length <= 3000, `section length was ${sectionText.length}`);
    assert.ok(sectionText.includes("1 consecutive failure)"));
    assert.ok(sectionText.includes("and "));
    assert.equal(sectionText.includes("|spoof|"), false);
    assert.ok(sectionText.includes("%7Cspoof"));

    // Handles missing page, null error on down, null status on up, and unparseable/credentialed URLs
    const { page: _noPage, ...noPageDown } = makeEvent({
      probe: { statusCode: 502, latencyMs: 100, error: null, consecutiveFailures: 1 },
    });
    const noPageDownReq = slackAlertAdapter.formatRequests([noPageDown], alert)[0]!;
    assert.ok(noPageDownReq.body.includes("HTTP 502 (1 consecutive failure)"));

    const credUrlUp = makeEvent({
      transition: "up",
      previousStatus: "down",
      page: { host: "x", title: "Cred", url: "https://user:pass@status.example.com" },
      probe: { statusCode: null, latencyMs: 15, error: null, consecutiveFailures: 0 },
    });
    const credUrlReq = slackAlertAdapter.formatRequests([credUrlUp], alert)[0]!;
    assert.ok(credUrlReq.body.includes("healthy · 15ms"));
    assert.equal(credUrlReq.body.includes("user:pass"), false);

    const badUrlDown = makeEvent({
      page: { host: "x", title: "Bad", url: "not a url" },
      probe: { statusCode: null, latencyMs: 15, error: null, consecutiveFailures: 2 },
    });
    const badUrlReq = slackAlertAdapter.formatRequests([badUrlDown], alert)[0]!;
    assert.ok(badUrlReq.body.includes("probe failed (2 consecutive failures)"));

    // Hostless workers.dev page renders title cleanly without broken link
    const hostlessPageDown = makeEvent({
      page: { title: "Workers Page" },
      probe: { statusCode: 503, latencyMs: 15, error: "HTTP 503", consecutiveFailures: 2 },
    });
    const hostlessReq = slackAlertAdapter.formatRequests([hostlessPageDown], alert)[0]!;
    assert.ok(hostlessReq.body.includes("(Workers Page)"));
    assert.equal(hostlessReq.body.includes("undefined"), false);
  });
});

describe("discordAlertAdapter", () => {
  it("formats single outage and recovery embeds with disabled mentions, safe URLs, and status colors", () => {
    const alert = makeAlert({ id: "ops-discord", adapter: "discord" });

    const downEvent = makeEvent({
      monitor: {
        id: "alpha-api",
        name: "API @everyone [click](https://evil.example) \\||spoiler||",
        group: "alpha",
        url: "https://alpha.example/healthz",
      },
      page: {
        host: "status.alpha.example",
        title: "Alpha *Prod*\\",
        url: "https://status.alpha.example/",
      },
      probe: {
        statusCode: 503,
        latencyMs: 125,
        error: "line1\n`@here`\r\nline2",
        consecutiveFailures: 2,
      },
    });
    const downReq = discordAlertAdapter.formatRequests([downEvent], alert)[0]!;
    const downPayload = JSON.parse(downReq.body) as {
      allowed_mentions: { parse: string[] };
      embeds: {
        title: string;
        url?: string;
        description: string;
        color: number;
        footer: { text: string };
        timestamp: string;
      }[];
    };
    assert.deepEqual(downPayload.allowed_mentions, { parse: [] });
    assert.equal(downPayload.embeds[0]?.color, 0xef4444);
    assert.equal(downPayload.embeds[0]?.url, "https://status.alpha.example/");
    assert.ok(downPayload.embeds[0]?.title.startsWith("[DOWN] "));
    assert.equal(downPayload.embeds[0]?.title.includes("[click]"), false);
    assert.equal(downPayload.embeds[0]?.title.includes("\\"), false);
    assert.equal(downPayload.embeds[0]?.title.includes("|"), false);
    assert.equal(downPayload.embeds[0]?.description.includes("`"), false);
    assert.equal(downPayload.embeds[0]?.description.includes("\n"), false);
    assert.equal(downPayload.embeds[0]?.timestamp, downEvent.occurredAt);
    assert.equal(downPayload.embeds[0]?.footer.text, "Alpha Prod · group: alpha");

    const upEvent = makeEvent({
      transition: "up",
      previousStatus: "down",
      page: {
        host: "status.alpha.example",
        title: "Alpha",
        url: "javascript:alert(1)",
      },
      probe: { statusCode: 200, latencyMs: 32, error: null, consecutiveFailures: 0 },
    });
    const upReq = discordAlertAdapter.formatRequests([upEvent], alert)[0]!;
    const upPayload = JSON.parse(upReq.body) as {
      embeds: { title: string; url?: string; description: string; color: number }[];
    };
    assert.equal(upPayload.embeds[0]?.color, 0x22c55e);
    assert.equal(upPayload.embeds[0]?.url, undefined);
    assert.ok(upPayload.embeds[0]?.title.startsWith("[UP] "));
    assert.equal(upPayload.embeds[0]?.description, "HTTP 200 · 32ms");
  });

  it("bundles multiple transitions into one Discord embed with overflow and char caps", () => {
    const alert = makeAlert({ id: "ops-discord", adapter: "discord" });

    const twoDown = discordAlertAdapter.formatRequests(
      [
        makeEvent({ monitor: { id: "m1", name: "API", group: "g", url: "https://a.example" } }),
        makeEvent({
          monitor: { id: "m2", name: "Web", group: "g", url: "https://b.example" },
          probe: { statusCode: null, latencyMs: 8000, error: "timeout", consecutiveFailures: 2 },
        }),
      ],
      alert,
    );
    assert.equal(twoDown.length, 1);
    const twoDownPayload = JSON.parse(twoDown[0]!.body) as {
      allowed_mentions: { parse: string[] };
      embeds: { title: string; color: number }[];
    };
    assert.deepEqual(twoDownPayload.allowed_mentions, { parse: [] });
    assert.equal(twoDownPayload.embeds[0]?.color, 0xef4444);
    assert.equal(twoDownPayload.embeds[0]?.title, "2 services are down");

    const twoUp = discordAlertAdapter.formatRequests(
      [
        makeEvent({
          transition: "up",
          previousStatus: "down",
          probe: { statusCode: 200, latencyMs: 30, error: null, consecutiveFailures: 0 },
        }),
        makeEvent({
          transition: "up",
          previousStatus: "down",
          monitor: { id: "m2", name: "Web", group: "g", url: "https://b.example" },
          probe: { statusCode: 200, latencyMs: 40, error: null, consecutiveFailures: 0 },
        }),
      ],
      alert,
    );
    const twoUpPayload = JSON.parse(twoUp[0]!.body) as {
      embeds: { title: string; color: number }[];
    };
    assert.equal(twoUpPayload.embeds[0]?.color, 0x22c55e);
    assert.equal(twoUpPayload.embeds[0]?.title, "2 services recovered");

    const mixed = Array.from({ length: 18 }, (_, i) =>
      makeEvent({
        transition: i % 2 === 0 ? "down" : "up",
        previousStatus: i % 2 === 0 ? "up" : "down",
        monitor: { id: `m-${i}`, name: `Service ${i}`, group: "g", url: `https://s${i}.example` },
        probe:
          i % 2 === 0
            ? { statusCode: 500, latencyMs: 100, error: "HTTP 500", consecutiveFailures: 2 }
            : { statusCode: 200, latencyMs: 25, error: null, consecutiveFailures: 0 },
      }),
    );
    const mixedReq = discordAlertAdapter.formatRequests(mixed, alert)[0]!;
    const mixedPayload = JSON.parse(mixedReq.body) as {
      embeds: { title: string; description: string; color: number }[];
    };
    assert.equal(mixedPayload.embeds[0]?.color, 0xf59e0b);
    assert.equal(mixedPayload.embeds[0]?.title, "9 down, 9 recovered");
    assert.ok(mixedPayload.embeds[0]?.description.includes("and 3 more"));
    assert.equal(mixedReq.eventCount, 18);

    const verboseEvents = Array.from({ length: 15 }, (_, i) =>
      makeEvent({
        monitor: {
          id: `v-${i}`,
          name: `Very Long Service Name ${i} ${"x".repeat(80)}`,
          group: "g",
          url: `https://v${i}.example`,
        },
        page: {
          host: "status.very-long-example-domain.dev",
          title: `Page [Title] ${"y".repeat(80)}`,
          url: "https://status.very-long-example-domain.dev/path(spoof)",
        },
        probe: {
          statusCode: 503,
          latencyMs: 500,
          error: "z".repeat(160),
          consecutiveFailures: 1,
        },
      }),
    );
    const verboseReq = discordAlertAdapter.formatRequests(verboseEvents, alert)[0]!;
    const verbosePayload = JSON.parse(verboseReq.body) as {
      embeds: { description: string }[];
    };
    const desc = verbosePayload.embeds[0]?.description ?? "";
    assert.ok(desc.length <= 3_500, `description length was ${desc.length}`);
    assert.ok(desc.includes("1 consecutive failure)"));
    assert.ok(desc.includes("%28spoof%29"));

    // Handles missing page, null errors/status, credentialed/invalid URLs, and hostless pages
    const { page: _noPage, ...noPageDown } = makeEvent({
      probe: { statusCode: 502, latencyMs: 100, error: null, consecutiveFailures: 1 },
    });
    assert.ok(
      discordAlertAdapter
        .formatRequests([noPageDown], alert)[0]!
        .body.includes("HTTP 502 (1 consecutive failure)"),
    );

    const credUrlUp = makeEvent({
      transition: "up",
      previousStatus: "down",
      page: { host: "x", title: "Cred", url: "https://user:pass@status.example.com" },
      probe: { statusCode: null, latencyMs: 15, error: null, consecutiveFailures: 0 },
    });
    const credReq = discordAlertAdapter.formatRequests([credUrlUp], alert)[0]!;
    assert.ok(credReq.body.includes("healthy · 15ms"));
    assert.equal(credReq.body.includes("user:pass"), false);

    const badUrlDown = makeEvent({
      page: { host: "x", title: "Bad", url: "not a url" },
      probe: { statusCode: null, latencyMs: 15, error: null, consecutiveFailures: 2 },
    });
    assert.ok(
      discordAlertAdapter
        .formatRequests([badUrlDown], alert)[0]!
        .body.includes("probe failed (2 consecutive failures)"),
    );

    const hostlessDown = makeEvent({
      page: { title: "Workers Page" },
      probe: {
        statusCode: 503,
        latencyMs: 15,
        error: "[link](https://evil.example)",
        consecutiveFailures: 2,
      },
    });
    const hostlessReq = discordAlertAdapter.formatRequests([hostlessDown, noPageDown], alert)[0]!;
    assert.ok(hostlessReq.body.includes("(Workers Page)"));
    assert.equal(hostlessReq.body.includes("[link]"), false);
    assert.equal(hostlessReq.body.includes("undefined"), false);
  });
});

describe("alert URL validation, error sanitization, and dispatcher", () => {
  it("enforces strict https URLs without embedded credentials and sanitizes errors", () => {
    assert.equal(
      parseAlertTargetUrl("https://hooks.slack.com/services/T00/B00/SECRET"),
      "https://hooks.slack.com/services/T00/B00/SECRET",
    );
    assert.equal(
      parseAlertTargetUrl("HTTPS://Hooks.Slack.com:443/services/T00/B00/SECRET"),
      "https://hooks.slack.com/services/T00/B00/SECRET",
    );
    assert.equal(parseAlertTargetUrl("http://hooks.slack.com/services/T00/B00/SECRET"), null);
    assert.equal(parseAlertTargetUrl("https://user:pass@example.com/hook"), null);
    assert.equal(parseAlertTargetUrl("https://user@example.com/hook"), null);
    assert.equal(parseAlertTargetUrl("not-a-url"), null);
    assert.equal(parseAlertTargetUrl(" https://example.com/hook "), null);
    assert.equal(parseAlertTargetUrl("https://example.com/hook\n"), null);
    assert.equal(parseAlertTargetUrl("https://example.com/hook\t"), null);
    assert.equal(parseAlertTargetUrl("https:\\\\example.com/hook"), null);

    const secretUrl = "https://hooks.slack.com/services/T00/B00/SUPERSECRET?k=tok";
    const sanitized = sanitizeAlertError(
      new Error(`fetch failed for ${secretUrl} and https://other.example/tok`),
      secretUrl,
    );
    assert.equal(sanitized.includes("SUPERSECRET"), false);
    assert.equal(sanitized.includes("other.example"), false);
    assert.ok(sanitized.includes("[REDACTED]"));
    assert.ok(sanitized.includes("[REDACTED_URL]"));

    const hostPathLeak = sanitizeAlertError(
      new Error("connect ENOTFOUND hooks.slack.com /services/T00/B00/SUPERSECRET ?k=tok"),
      secretUrl,
    );
    assert.equal(hostPathLeak.includes("SUPERSECRET"), false);
    assert.equal(hostPathLeak.includes("hooks.slack.com"), false);
    assert.equal(hostPathLeak.includes("k=tok"), false);

    assert.equal(sanitizeAlertError("plain failure", secretUrl), "plain failure");
    assert.equal(sanitizeAlertError(new Error(""), secretUrl), "Error");
    assert.equal(sanitizeAlertError("   ", secretUrl), "alert delivery failed");
  });

  it("dispatches to matching alerts, cancels bodies, strips monitor headers, and redacts errors", async () => {
    const config = parseConfig({
      worker: { name: "fyr", databaseName: "fyr-db" },
      pages: [{ host: "status.alpha.example", title: "Alpha", groups: ["alpha"] }],
      monitors: [
        {
          id: "alpha-api",
          name: "API & Web",
          description: "Core API",
          group: "alpha",
          url: "https://alpha.example/healthz",
          headers: { authorization: "Bearer probe-secret-token" },
        },
        {
          id: "alpha-orphan",
          name: "Orphan",
          group: "hidden",
          url: "https://alpha.example/internal",
        },
      ],
      alerts: [
        { id: "ops-webhook", adapter: "webhook", url: envRef("HOOK_URL"), monitors: ["alpha-api"] },
        {
          id: "ops-slack",
          adapter: "slack",
          url: envRef("SLACK_URL"),
          monitors: ["alpha-api", "alpha-orphan"],
        },
        {
          id: "missing-secret",
          adapter: "webhook",
          url: envRef("MISSING_URL"),
          monitors: ["alpha-api"],
        },
        { id: "bad-url", adapter: "webhook", url: envRef("BAD_URL"), monitors: ["alpha-api"] },
      ],
    });

    const transitions: readonly MonitorTransition[] = [
      {
        monitorId: "alpha-api",
        previousStatus: "up",
        status: "down",
        checkedAt: TEST_NOW,
        consecutiveFailures: 2,
        statusCode: 503,
        latencyMs: 120,
        error: "expected HTTP 200, got 503",
      },
      {
        monitorId: "alpha-orphan",
        previousStatus: "down",
        status: "up",
        checkedAt: TEST_NOW,
        consecutiveFailures: 0,
        statusCode: 200,
        latencyMs: 40,
        error: null,
      },
    ];

    const calls: { url: string; init: RequestInit | undefined }[] = [];
    let cancelledBodies = 0;
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };

    try {
      const results = await dispatchTransitions({
        config,
        transitions,
        env: {
          HOOK_URL: "https://receiver.example/hooks/secret-token-1",
          SLACK_URL: "https://hooks.slack.com/services/T1/B1/secret-token-2",
          BAD_URL: "http://insecure.example/hook",
        },
        fetchImpl: async (input, init) => {
          const url = String(input);
          calls.push({ url, init });
          if (url.includes("hooks.slack.com")) {
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("rate_limited"));
                controller.close();
              },
              cancel() {
                cancelledBodies += 1;
              },
            });
            return new Response(stream, { status: 429 });
          }
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("ok"));
              controller.close();
            },
            cancel() {
              cancelledBodies += 1;
            },
          });
          return new Response(stream, { status: 200 });
        },
      });

      assert.equal(calls.length, 2);
      assert.equal(cancelledBodies, 2);

      const hookCall = calls.find((c) => c.url.includes("receiver.example"))!;
      assert.equal(hookCall.init?.redirect, "manual");
      const hookHeaders = new Headers(hookCall.init?.headers);
      assert.equal(hookHeaders.get("user-agent"), "fyr-monitor/1.0");
      assert.equal(String(hookCall.init?.body).includes("probe-secret-token"), false);

      assert.equal(results.length, 4);
      assert.equal(results.find((r) => r.alertId === "ops-webhook")?.ok, true);
      assert.equal(results.find((r) => r.alertId === "ops-slack")?.ok, false);
      assert.equal(results.find((r) => r.alertId === "ops-slack")?.statusCode, 429);
      assert.equal(results.find((r) => r.alertId === "missing-secret")?.ok, false);
      assert.equal(results.find((r) => r.alertId === "bad-url")?.ok, false);

      // No warning ever leaks the actual webhook secret URLs
      const allWarnings = warnings.join("\n");
      assert.equal(allWarnings.includes("secret-token-1"), false);
      assert.equal(allWarnings.includes("secret-token-2"), false);
      assert.equal(allWarnings.includes("insecure.example"), false);
      assert.ok(allWarnings.includes("MISSING_URL"));
      assert.ok(allWarnings.includes("BAD_URL"));
    } finally {
      console.warn = origWarn;
    }
  });

  it("handles fetch network rejections, unknown adapters, and empty inputs cleanly", async () => {
    const config = parseConfig({
      worker: { name: "fyr", databaseName: "fyr-db" },
      pages: [{ host: "status.example.com", title: "Ex", groups: ["core"] }],
      monitors: [{ id: "api", name: "API", group: "core", url: "https://example.com/healthz" }],
      alerts: [
        { id: "net-fail", adapter: "webhook", url: envRef("HOOK_URL"), monitors: ["api"] },
        {
          id: "unknown-adapter",
          adapter: "custom-missing",
          url: envRef("HOOK_URL"),
          monitors: ["api"],
        },
      ],
    });

    assert.deepEqual(await dispatchTransitions({ config, transitions: [], env: {} }), []);
    assert.deepEqual(
      await dispatchTransitions({
        config,
        transitions: [
          {
            monitorId: "unknown-monitor",
            previousStatus: "up",
            status: "down",
            checkedAt: TEST_NOW,
            consecutiveFailures: 2,
            statusCode: 500,
            latencyMs: 50,
            error: "HTTP 500",
          },
        ],
        env: {},
      }),
      [],
    );

    // Multi-event webhook dispatch reports eventCount: 1 per request
    const multiWebhookConfig = parseConfig({
      worker: { name: "fyr", databaseName: "fyr-db" },
      pages: [{ host: "status.example.com", title: "Ex", groups: ["core"] }],
      monitors: [
        { id: "m1", name: "M1", group: "core", url: "https://example.com/1" },
        { id: "m2", name: "M2", group: "core", url: "https://example.com/2" },
      ],
      alerts: [
        { id: "multi-hook", adapter: "webhook", url: envRef("HOOK_URL"), monitors: ["m1", "m2"] },
        { id: "unmatched", adapter: "webhook", url: envRef("HOOK_URL"), monitors: ["m2"] },
      ],
    });
    const multiResults = await dispatchTransitions({
      config: multiWebhookConfig,
      transitions: [
        {
          monitorId: "m1",
          previousStatus: "up",
          status: "down",
          checkedAt: TEST_NOW,
          consecutiveFailures: 2,
          statusCode: 500,
          latencyMs: 10,
          error: "HTTP 500",
        },
        {
          monitorId: "m2",
          previousStatus: "down",
          status: "up",
          checkedAt: TEST_NOW,
          consecutiveFailures: 0,
          statusCode: 200,
          latencyMs: 10,
          error: null,
        },
      ],
      env: { HOOK_URL: "https://receiver.example/hook" },
      fetchImpl: async () => new Response("ok", { status: 200 }),
    });
    assert.equal(multiResults.length, 3);
    assert.deepEqual(
      multiResults.map((r) => ({ id: r.alertId, count: r.eventCount, ok: r.ok })),
      [
        { id: "multi-hook", count: 1, ok: true },
        { id: "multi-hook", count: 1, ok: true },
        { id: "unmatched", count: 1, ok: true },
      ],
    );

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const secretUrl = "https://receiver.example/super-secret-path";
      const results = await dispatchTransitions({
        config,
        transitions: [
          {
            monitorId: "api",
            previousStatus: "up",
            status: "down",
            checkedAt: TEST_NOW,
            consecutiveFailures: 2,
            statusCode: 500,
            latencyMs: 50,
            error: "HTTP 500",
          },
        ],
        env: { HOOK_URL: secretUrl },
        fetchImpl: async () => {
          throw new Error(`connect failed to ${secretUrl}`);
        },
      });
      assert.equal(results.length, 2);
      const netFail = results.find((r) => r.alertId === "net-fail")!;
      assert.equal(netFail.ok, false);
      assert.equal(netFail.statusCode, null);
      assert.equal(netFail.error?.includes("super-secret-path"), false);
      assert.equal(warnings.join("\n").includes("super-secret-path"), false);
      assert.equal(results.find((r) => r.alertId === "unknown-adapter")?.ok, false);

      // 3xx redirect responses are rejected without following redirects
      let redirectBodyCancelled = false;
      const redirectResults = await dispatchTransitions({
        config: multiWebhookConfig,
        transitions: [
          {
            monitorId: "m1",
            previousStatus: "up",
            status: "down",
            checkedAt: TEST_NOW,
            consecutiveFailures: 2,
            statusCode: 503,
            latencyMs: 50,
            error: "HTTP 503",
          },
        ],
        env: { HOOK_URL: "https://receiver.example/redirect-secret" },
        fetchImpl: async (_input, init) => {
          assert.equal(init?.redirect, "manual");
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("moved"));
              controller.close();
            },
            cancel() {
              redirectBodyCancelled = true;
            },
          });
          return new Response(stream, {
            status: 302,
            headers: { location: "https://evil.example/steal" },
          });
        },
      });
      assert.equal(redirectBodyCancelled, true);
      assert.equal(redirectResults.length, 1);
      assert.equal(redirectResults[0]?.ok, false);
      assert.equal(redirectResults[0]?.statusCode, 302);
      assert.match(redirectResults[0]?.error ?? "", /redirect not allowed/i);

      // Hostless workers.dev page attaches page.title without host/url in alert payloads
      const hostlessConfig = parseConfig({
        worker: { name: "fyr", databaseName: "fyr-db" },
        pages: [{ title: "Hostless App", groups: ["core"] }],
        monitors: [{ id: "m1", name: "M1", group: "core", url: "https://example.com/1" }],
        alerts: [{ id: "hook", adapter: "webhook", url: envRef("HOOK_URL"), monitors: ["m1"] }],
      });
      const hostlessBodies: string[] = [];
      await dispatchTransitions({
        config: hostlessConfig,
        transitions: [
          {
            monitorId: "m1",
            previousStatus: "up",
            status: "down",
            checkedAt: TEST_NOW,
            consecutiveFailures: 2,
            statusCode: 503,
            latencyMs: 50,
            error: "HTTP 503",
          },
        ],
        env: { HOOK_URL: "https://receiver.example/hostless" },
        fetchImpl: async (_input, init) => {
          hostlessBodies.push(String(init?.body ?? ""));
          return new Response("ok", { status: 200 });
        },
      });
      assert.equal(hostlessBodies.length, 1);
      const parsedHostless = JSON.parse(hostlessBodies[0]!) as { page?: Record<string, unknown> };
      assert.deepEqual(parsedHostless.page, { title: "Hostless App" });
    } finally {
      console.warn = origWarn;
    }
  });
});
