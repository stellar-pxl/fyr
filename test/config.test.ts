import assert from "node:assert/strict";
import { describe, it } from "node:test";
import schema from "../monitors.schema.json" with { type: "json" };
import { parseConfig, validateConfigIntegrity } from "../src/config.ts";
import {
  isLocalHost,
  isPreviewHost,
  isWorkersDevHost,
  monitorsForPage,
  pageIconKey,
} from "../src/pages.ts";
import { computeCronExpression, isMonitorDue } from "../src/schedule.ts";
import { envRef } from "./helpers.ts";

const VALID = {
  worker: { name: "fyr", databaseName: "fyr-db" },
  defaults: { intervalMinutes: 5, timeoutMs: 8000, failureThreshold: 2 },
  pages: [
    {
      host: "status.alpha.example",
      title: "Alpha",
      siteUrl: "https://alpha.example",
      groups: ["alpha"],
    },
    {
      host: "status.beta.example",
      title: "Beta",
      siteUrl: "https://beta.example",
      groups: ["beta"],
    },
  ],
  monitors: [
    {
      id: "alpha-api",
      name: "API",
      description: "Core HTTP API",
      group: "alpha",
      url: "https://alpha.example/healthz",
      expect: { status: 200, json: { ok: true } },
    },
    {
      id: "beta-health",
      name: "App",
      group: "beta",
      url: "https://beta.example/healthz",
    },
    {
      id: "beta-login",
      name: "Sign-in",
      group: "beta",
      url: "https://beta.example/login",
      intervalMinutes: 15,
      expect: { status: 200 },
    },
  ],
};

describe("config parsing and scheduling", () => {
  it("parses valid config and inherits default intervals", () => {
    const config = parseConfig(VALID);
    assert.equal(config.worker.name, "fyr");
    assert.equal(config.worker.pruneHistory, false);
    assert.equal(config.pages[0]!.template, "default");
    assert.equal(config.monitors[0]!.intervalMinutes, 5);
    assert.equal(config.monitors[1]!.intervalMinutes, 5);
    assert.equal(config.monitors[2]!.intervalMinutes, 15);

    const withDefaults = parseConfig({
      worker: VALID.worker,
      pages: [{ host: "status.example.com", title: "Ex", groups: ["g"], template: "custom" }],
      monitors: [
        {
          id: "m1",
          name: "M1",
          group: "g",
          url: "https://example.com",
          headers: { "x-key": "abc" },
          timeoutMs: 3000,
          failureThreshold: 3,
        },
      ],
    });
    assert.equal(withDefaults.defaults.intervalMinutes, 5);
    assert.equal(withDefaults.pages[0]!.template, "custom");
    assert.equal(withDefaults.monitors[0]!.headers["x-key"], "abc");
    assert.equal(withDefaults.monitors[0]!.failureThreshold, 3);
    assert.equal(withDefaults.monitors[0]!.followRedirects, false);
  });

  it("computes the coarsest valid cron expression via GCD", () => {
    const config = parseConfig(VALID);
    assert.equal(computeCronExpression(config.monitors), "*/5 * * * *");

    const oneMin = parseConfig({
      ...VALID,
      monitors: [{ ...VALID.monitors[0]!, intervalMinutes: 1 }],
    });
    assert.equal(computeCronExpression(oneMin.monitors), "* * * * *");

    const primeMin = parseConfig({
      ...VALID,
      monitors: [{ ...VALID.monitors[0]!, intervalMinutes: 7 }],
    });
    assert.equal(computeCronExpression(primeMin.monitors), "* * * * *");

    const hourly = parseConfig({
      ...VALID,
      monitors: [{ ...VALID.monitors[0]!, intervalMinutes: 60 }],
    });
    assert.equal(computeCronExpression(hourly.monitors), "0 * * * *");
  });

  it("determines whether a monitor is due based on the previous scheduled time with jitter tolerance", () => {
    const config = parseConfig(VALID);
    const fiveMin = config.monitors[0]!;
    const fifteenMin = config.monitors[2]!;
    const t0 = 1_000_000_000;

    assert.equal(isMonitorDue(fiveMin, t0, null), true);
    assert.equal(isMonitorDue(fifteenMin, t0, null), true);
    assert.equal(isMonitorDue(fiveMin, t0 + 4 * 60_000, t0), false);
    assert.equal(isMonitorDue(fiveMin, t0 + 5 * 60_000 - 10_000, t0), true);
    assert.equal(isMonitorDue(fifteenMin, t0 + 10 * 60_000, t0), false);
    assert.equal(isMonitorDue(fifteenMin, t0 + 15 * 60_000, t0), true);
  });

  it("classifies local, workers.dev, and preview hostnames accurately", () => {
    assert.equal(isLocalHost("localhost"), true);
    assert.equal(isLocalHost("127.0.0.1"), true);
    assert.equal(isLocalHost("LOCALHOST"), true);
    assert.equal(isLocalHost("status.example.com"), false);

    assert.equal(isWorkersDevHost("fyr.demo.workers.dev"), true);
    assert.equal(isWorkersDevHost("FYR.DEMO.WORKERS.DEV"), true);
    assert.equal(isWorkersDevHost(".workers.dev"), false);
    assert.equal(isWorkersDevHost("workers.dev"), false);
    assert.equal(isWorkersDevHost("status.example.com"), false);

    assert.equal(isPreviewHost("localhost"), true);
    assert.equal(isPreviewHost("127.0.0.1"), true);
    assert.equal(isPreviewHost("fyr.demo.workers.dev"), true);
    assert.equal(isPreviewHost(".workers.dev"), false);
    assert.equal(isPreviewHost("status.alpha.example"), false);
  });

  it("allows omitting page host for a single workers.dev default page and rejects duplicates", () => {
    const workersDevOnly = parseConfig({
      worker: VALID.worker,
      pages: [{ title: "Default Page", groups: ["alpha"] }],
      monitors: [VALID.monitors[0]],
    });
    assert.equal(workersDevOnly.pages[0]?.host, undefined);
    assert.equal(pageIconKey(workersDevOnly.pages[0]!), "default");
    assert.deepEqual(validateConfigIntegrity(workersDevOnly, ["default"], ["webhook", "slack"]), {
      errors: [],
      warnings: [],
    });

    const mixed = parseConfig({
      worker: VALID.worker,
      pages: [
        { title: "Default Page", groups: ["alpha"] },
        { host: "status.beta.example", title: "Beta", groups: ["beta"] },
      ],
      monitors: VALID.monitors,
    });
    assert.equal(pageIconKey(mixed.pages[0]!), "default");
    assert.equal(pageIconKey(mixed.pages[1]!), "status.beta.example");

    assert.throws(
      () =>
        parseConfig({
          worker: VALID.worker,
          pages: [
            { title: "First", groups: ["alpha"] },
            { title: "Second", groups: ["beta"] },
          ],
          monitors: VALID.monitors,
        }),
      /at most one page may omit host/i,
    );

    assert.throws(
      () =>
        parseConfig({
          worker: VALID.worker,
          pages: [{ title: "Dup Groups", groups: ["alpha", "alpha"] }],
          monitors: [VALID.monitors[0]],
        }),
      /duplicate group "alpha"/i,
    );

    const brokenHostless = validateConfigIntegrity(
      parseConfig({
        worker: VALID.worker,
        pages: [{ title: "Hostless Broken", template: "missing", groups: ["nope"] }],
        monitors: [VALID.monitors[0]],
      }),
      ["default"],
      ["webhook", "slack"],
    );
    assert.ok(brokenHostless.errors.some((e) => e.includes('page "Hostless Broken"')));
    assert.equal(
      brokenHostless.errors.some((e) => e.includes("undefined")),
      false,
    );
  });

  it("selects monitors belonging to a page's configured groups", () => {
    const config = parseConfig(VALID);
    assert.deepEqual(
      monitorsForPage(config, config.pages[0]!).map((m) => m.id),
      ["alpha-api"],
    );
    assert.deepEqual(
      monitorsForPage(config, config.pages[1]!).map((m) => m.id),
      ["beta-health", "beta-login"],
    );
  });

  it("rejects invalid configs clearly", () => {
    assert.throws(() => parseConfig(null), /config must be a JSON object/);
    assert.throws(() => parseConfig({}), /worker must be an object/);
    assert.throws(
      () => parseConfig({ ...VALID, worker: { name: "Bad Name", databaseName: "db" } }),
      /worker\.name/,
    );
    assert.throws(
      () => parseConfig({ ...VALID, worker: { name: "fyr", databaseName: "Bad DB" } }),
      /worker\.databaseName/,
    );
    assert.throws(() => parseConfig({ ...VALID, defaults: "bad" }), /defaults must be an object/);
    assert.throws(
      () => parseConfig({ ...VALID, defaults: { intervalMinutes: 0 } }),
      /defaults\.intervalMinutes/,
    );
    assert.throws(() => parseConfig({ ...VALID, pages: [] }), /pages must be a non-empty array/);
    assert.throws(
      () => parseConfig({ ...VALID, pages: [{ host: "bad host", title: "X", groups: ["a"] }] }),
      /valid hostname/,
    );
    assert.throws(
      () => parseConfig({ ...VALID, pages: [{ host: "a.example.com", title: "X", groups: [] }] }),
      /groups must be a non-empty array/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          pages: [VALID.pages[0], VALID.pages[0]],
        }),
      /duplicate page host/,
    );
    assert.throws(
      () => parseConfig({ ...VALID, monitors: [] }),
      /monitors must be a non-empty array/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], url: "ftp://example.com" }],
        }),
      /must use http or https/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], url: "not a url" }],
        }),
      /valid URL/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], url: "https://user:pass@example.com/healthz" }],
        }),
      /embedded credentials/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          pages: [{ ...VALID.pages[0], siteUrl: "https://user@example.com" }],
        }),
      /embedded credentials/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], followRedirects: "yes" }],
        }),
      /followRedirects must be a boolean/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [VALID.monitors[0], VALID.monitors[0]],
        }),
      /duplicate monitor id/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], method: "POST" }],
        }),
      /must be GET or HEAD/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], headers: { a: 123 } }],
        }),
      /must be a string/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], headers: { "bad header": "1" } }],
        }),
      /valid HTTP header/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], headers: { "x-test": "a\r\nb" } }],
        }),
      /control characters/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          defaults: { userAgent: "fyr\r\nx-injected: 1" },
        }),
      /control characters/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], expect: { bodyContains: "   " } }],
        }),
      /must be a non-empty string/,
    );
    const preservedWhitespace = parseConfig({
      ...VALID,
      monitors: [{ ...VALID.monitors[0], expect: { status: 200, bodyContains: " ok " } }],
    });
    assert.equal(preservedWhitespace.monitors[0]?.expect.bodyContains, " ok ");
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], expect: { json: "nope" } }],
        }),
      /expect\.json must be an object/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [
            {
              ...VALID.monitors[0],
              method: "HEAD",
              expect: { status: 200, json: { ok: true } },
            },
          ],
        }),
      /cannot assert body or json with HEAD/,
    );
  });

  it("validates cross-references between pages, templates, and monitor groups", () => {
    const clean = validateConfigIntegrity(parseConfig(VALID), ["default"], ["webhook", "slack"]);
    assert.deepEqual(clean, { errors: [], warnings: [] });

    const broken = validateConfigIntegrity(
      parseConfig({
        ...VALID,
        pages: [
          {
            host: "status.empty.dev",
            title: "Empty",
            template: "missing",
            groups: ["typo-group"],
          },
        ],
        monitors: [
          {
            id: "orphan-mon",
            name: "Orphan",
            group: "unused",
            url: "https://example.com/healthz",
          },
        ],
        alerts: [
          {
            id: "bad-alert",
            adapter: "pagerduty",
            url: envRef("PAGER_URL"),
            monitors: ["missing-mon"],
          },
        ],
      }),
      ["default"],
      ["webhook", "slack"],
    );

    assert.equal(broken.errors.length, 4);
    assert.ok(broken.errors.some((e) => e.includes('unknown template "missing"')));
    assert.ok(broken.errors.some((e) => e.includes('group "typo-group" which has no monitors')));
    assert.ok(broken.errors.some((e) => e.includes('unknown adapter "pagerduty"')));
    assert.ok(broken.errors.some((e) => e.includes('unknown monitor "missing-mon"')));
    assert.equal(broken.warnings.length, 1);
    assert.match(broken.warnings[0] ?? "", /orphan-mon/);
  });

  it("parses and validates optional alerts with env placeholders and many-to-many monitor refs", () => {
    // Omitted alerts defaults to empty array
    assert.deepEqual(parseConfig(VALID).alerts, []);
    assert.deepEqual(parseConfig({ ...VALID, alerts: [] }).alerts, []);

    // Supports 1 site, 5 monitors, 10 alerts (1 monitor -> multiple alerts)
    const monitors = Array.from({ length: 5 }, (_, i) => ({
      id: `mon-${i + 1}`,
      name: `Monitor ${i + 1}`,
      group: "core",
      url: `https://example.com/m${i + 1}`,
    }));
    const alerts = Array.from({ length: 10 }, (_, i) => ({
      id: `alert-${i + 1}`,
      adapter: i % 2 === 0 ? "slack" : "webhook",
      url: `\${ALERT_${i + 1}_URL}`,
      monitors: [`mon-${(i % 5) + 1}`, `mon-${((i + 1) % 5) + 1}`],
    }));

    const parsed = parseConfig({
      worker: VALID.worker,
      pages: [{ host: "status.example.com", title: "Ex", groups: ["core"] }],
      monitors,
      alerts,
    });
    assert.equal(parsed.alerts.length, 10);
    assert.deepEqual(parsed.alerts[0], {
      id: "alert-1",
      adapter: "slack",
      urlEnv: "ALERT_1_URL",
      monitors: ["mon-1", "mon-2"],
    });
    assert.deepEqual(validateConfigIntegrity(parsed, ["default"], ["webhook", "slack"]), {
      errors: [],
      warnings: [],
    });

    // Rejects invalid alert shapes and secret URLs in monitors.json
    assert.throws(() => parseConfig({ ...VALID, alerts: "bad" }), /alerts must be an array/);
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          alerts: [
            {
              id: "raw-url",
              adapter: "slack",
              url: "https://hooks.slack.com/services/T/B/X",
              monitors: ["alpha-api"],
            },
          ],
        }),
      /env placeholder/i,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          alerts: [
            {
              id: "spaced",
              adapter: "slack",
              url: ` ${envRef("SLACK_URL")} `,
              monitors: ["alpha-api"],
            },
          ],
        }),
      /env placeholder/i,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          alerts: [
            { id: "reserved", adapter: "slack", url: envRef("DB"), monitors: ["alpha-api"] },
          ],
        }),
      /reserved/i,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          alerts: [
            { id: "dup", adapter: "slack", url: envRef("A_URL"), monitors: ["alpha-api"] },
            { id: "dup", adapter: "webhook", url: envRef("B_URL"), monitors: ["alpha-api"] },
          ],
        }),
      /duplicate alert id/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          alerts: [{ id: "empty-mon", adapter: "slack", url: envRef("A_URL"), monitors: [] }],
        }),
      /alerts\[0\]\.monitors must be a non-empty array/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          alerts: [
            {
              id: "dup-mon",
              adapter: "slack",
              url: envRef("A_URL"),
              monitors: ["alpha-api", "alpha-api"],
            },
          ],
        }),
      /duplicate monitor id "alpha-api"/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          alerts: [
            {
              id: "extra",
              adapter: "slack",
              url: envRef("A_URL"),
              monitors: ["alpha-api"],
              groups: ["a"],
            },
          ],
        }),
      /alerts\[0\] has unknown key: "groups"/,
    );
  });

  it("rejects unknown keys at every closed config scope", () => {
    assert.throws(
      () => parseConfig({ ...VALID, default: { intervalMinutes: 1 } }),
      /config has unknown key: "default"/,
    );
    assert.throws(
      () => parseConfig({ ...VALID, $schema: 123 }),
      /config\.\$schema must be a string/,
    );
    assert.throws(
      () => parseConfig({ ...VALID, worker: { ...VALID.worker, workersDev: true } }),
      /worker has unknown key: "workersDev"/,
    );
    assert.throws(
      () => parseConfig({ ...VALID, defaults: { intervelMinutes: 1 } }),
      /defaults has unknown key: "intervelMinutes"/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          pages: [{ ...VALID.pages[0], intervelMinutes: 10 }],
        }),
      /pages\[0\] has unknown key: "intervelMinutes"/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], intervelMinutes: 2, private: true }],
        }),
      /monitors\[0\] has unknown keys: "intervelMinutes", "private"/,
    );
    assert.throws(
      () =>
        parseConfig({
          ...VALID,
          monitors: [{ ...VALID.monitors[0], expect: { status: 200, bodyContain: "ok" } }],
        }),
      /monitors\[0\]\.expect has unknown key: "bodyContain"/,
    );
  });

  it("allows $schema at root, arbitrary keys in headers/expect.json, and stays in sync with monitors.schema.json", () => {
    const schemaProps = schema.properties;
    const maximal = {
      $schema: "./monitors.schema.json",
      worker: { name: "fyr", databaseName: "fyr-db", pruneHistory: true },
      defaults: {
        intervalMinutes: 5,
        timeoutMs: 8000,
        failureThreshold: 2,
        userAgent: "fyr-monitor/1.0",
      },
      pages: [
        {
          host: "status.example.com",
          title: "Example",
          siteUrl: "https://example.com",
          template: "default",
          groups: ["core"],
        },
      ],
      monitors: [
        {
          id: "api",
          name: "API",
          description: "Core API",
          group: "core",
          url: "https://example.com/healthz",
          method: "GET",
          intervalMinutes: 5,
          timeoutMs: 4000,
          failureThreshold: 2,
          followRedirects: true,
          headers: { "x-custom-token": "abc", accept: "application/json" },
          expect: {
            status: 200,
            bodyContains: "ok",
            json: { ok: true, nested: { healthy: true } },
          },
        },
      ],
      alerts: [
        {
          id: "ops-slack",
          adapter: "slack",
          url: envRef("SLACK_OPS_URL"),
          monitors: ["api"],
        },
      ],
    };

    const sorted = (obj: Record<string, unknown>) => Object.keys(obj).sort();
    assert.deepEqual(sorted(maximal), sorted(schema.properties));
    assert.deepEqual(sorted(maximal.worker), sorted(schemaProps.worker.properties));
    assert.deepEqual(sorted(maximal.defaults), sorted(schemaProps.defaults.properties));
    assert.deepEqual(sorted(maximal.pages[0]!), sorted(schemaProps.pages.items.properties));
    assert.deepEqual(sorted(maximal.monitors[0]!), sorted(schemaProps.monitors.items.properties));
    assert.deepEqual(
      sorted(maximal.monitors[0]!.expect),
      sorted(schemaProps.monitors.items.properties.expect.properties),
    );
    assert.deepEqual(sorted(maximal.alerts[0]!), sorted(schemaProps.alerts.items.properties));

    const parsed = parseConfig(maximal);
    assert.equal(parsed.worker.pruneHistory, true);
    assert.throws(
      () => parseConfig({ ...VALID, worker: { ...VALID.worker, pruneHistory: "false" } }),
      /worker\.pruneHistory must be a boolean/,
    );
    assert.equal(parsed.monitors[0]!.followRedirects, true);
    assert.equal(parsed.monitors[0]!.headers["x-custom-token"], "abc");
    assert.deepEqual(parsed.monitors[0]!.expect.json, { ok: true, nested: { healthy: true } });
    assert.deepEqual(parsed.alerts, [
      { id: "ops-slack", adapter: "slack", urlEnv: "SLACK_OPS_URL", monitors: ["api"] },
    ]);
  });
});
