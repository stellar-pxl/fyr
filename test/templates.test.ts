import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import type { PageSnapshot } from "../src/db.ts";
import { html } from "../src/html.ts";
import { defineTemplate } from "../src/templates/define.ts";
import {
  formatPageDescription,
  formatRelativeTime,
  formatTickReadout,
  formatUptimePercent,
  safeHttpUrl,
  safeIconUrl,
} from "../src/templates/helpers.ts";
import { getTemplate, listTemplateNames } from "../src/templates/index.ts";
import { FALLBACK_ICON_URL } from "../src/templates/types.ts";
import { buildStatusPageView } from "../src/view.ts";
import { buildHtmlCsp } from "../src/worker.ts";
import { makeDay, makeMonitor, makePage, makeState, TEST_NOW } from "./helpers.ts";

function normalizeHtmlNewlines(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

function sha256Directive(content: string): string {
  const digest = createHash("sha256").update(normalizeHtmlNewlines(content)).digest("base64");
  return `'sha256-${digest}'`;
}

describe("registered template contract", () => {
  for (const name of listTemplateNames()) {
    describe(`template "${name}"`, () => {
      const template = getTemplate(name);

      it("renders valid HTML for all overall states and escapes untrusted strings", () => {
        const xssTitle = `Acme <script>alert("xss")</script> & Co`;
        const xssServiceName = `API <b>"Main"</b>`;
        const xssDescription = `Handles <img src=x onerror=alert(1)> traffic`;
        const scenarios: ReadonlyArray<{
          readonly label: string;
          readonly monitors: ReturnType<typeof makeMonitor>[];
          readonly snapshot: PageSnapshot;
          readonly expectedStatus: string;
        }> = [
          {
            label: "unknown",
            monitors: [],
            snapshot: { states: new Map(), dailyStats: new Map() },
            expectedStatus: "unknown",
          },
          {
            label: "operational",
            monitors: [
              makeMonitor({ id: "api", name: xssServiceName, description: xssDescription }),
            ],
            snapshot: {
              states: new Map([["api", makeState("api", "up", TEST_NOW - 60_000, 32)]]),
              dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 100, 0, 32)]]]),
            },
            expectedStatus: "operational",
          },
          {
            label: "degraded",
            monitors: [
              makeMonitor({ id: "api", name: xssServiceName }),
              makeMonitor({ id: "web", name: "Web" }),
            ],
            snapshot: {
              states: new Map([
                ["api", makeState("api", "up", TEST_NOW - 60_000, 30)],
                ["web", makeState("web", "down", TEST_NOW - 60_000, 400)],
              ]),
              dailyStats: new Map([
                ["api", [makeDay("api", "2026-11-27", 100, 0, 30)]],
                ["web", [makeDay("web", "2026-11-27", 98, 2, 400)]],
              ]),
            },
            expectedStatus: "degraded",
          },
          {
            label: "outage",
            monitors: [makeMonitor({ id: "api", name: xssServiceName })],
            snapshot: {
              states: new Map([["api", makeState("api", "down", TEST_NOW - 60_000, 500)]]),
              dailyStats: new Map([["api", [makeDay("api", "2026-11-27", 0, 10, 500)]]]),
            },
            expectedStatus: "outage",
          },
        ];

        for (const scenario of scenarios) {
          const view = buildStatusPageView({
            page: makePage({
              title: xssTitle,
              template: name,
              siteUrl: "javascript:alert(1)",
            }),
            monitors: scenario.monitors,
            snapshot: scenario.snapshot,
            iconUrl: "https://evil.example/icon.svg",
            nowMs: TEST_NOW,
          });
          assert.equal(view.overallStatus, scenario.expectedStatus, scenario.label);

          const rendered = template.render(view);
          assert.ok(rendered.startsWith("<!doctype html>"), scenario.label);
          assert.ok(rendered.includes("</html>"), scenario.label);
          assert.equal(rendered.includes("<script>alert"), false, scenario.label);
          assert.equal(rendered.includes('<b>"Main"</b>'), false, scenario.label);
          assert.equal(rendered.includes("<img src=x onerror"), false, scenario.label);
          assert.equal(rendered.includes("javascript:alert"), false, scenario.label);
          assert.equal(rendered.includes("https://evil.example/icon.svg"), false, scenario.label);
          assert.ok(rendered.includes(FALLBACK_ICON_URL), scenario.label);
        }
      });

      it("produces inline CSP SHA-256 hashes matching rendered <style> and <script> blocks", async () => {
        const view = buildStatusPageView({
          page: makePage({ template: name }),
          monitors: [makeMonitor()],
          snapshot: { states: new Map(), dailyStats: new Map() },
          iconUrl: "/icons/example.svg",
          nowMs: TEST_NOW,
        });

        const rendered = template.render(view);
        const hashes = await template.getInlineAssetHashes();
        const csp = buildHtmlCsp(hashes);

        assert.equal(csp.includes("unsafe-inline"), false);
        assert.ok(csp.startsWith("default-src 'none'"));

        const styleMatches = [...rendered.matchAll(/<style>([\s\S]*?)<\/style>/g)];
        assert.ok(styleMatches.length <= 1);
        if (styleMatches[0]?.[1]) {
          const expected = sha256Directive(styleMatches[0][1]);
          assert.equal(hashes.style, expected);
          assert.ok(csp.includes(`style-src ${expected}`));
        } else {
          assert.equal(hashes.style, null);
          assert.equal(csp.includes("style-src"), false);
        }

        const scriptMatches = [...rendered.matchAll(/<script>([\s\S]*?)<\/script>/g)];
        assert.ok(scriptMatches.length <= 1);
        if (scriptMatches[0]?.[1]) {
          const expected = sha256Directive(scriptMatches[0][1]);
          assert.equal(hashes.script, expected);
          assert.ok(csp.includes(`script-src ${expected}`));
        } else {
          assert.equal(hashes.script, null);
          assert.equal(csp.includes("script-src"), false);
        }
      });

      it("handles pending/null optional fields cleanly without leaking null/undefined/NaN or unsafe data: URLs", () => {
        const pageWithoutSite = makePage({ template: name });
        const { siteUrl: _omitSite, ...barePage } = pageWithoutSite;
        const monWithoutDesc = makeMonitor({ id: "pending-api", name: 'API "><script>x</script>' });
        const { description: _omitDesc, ...bareMonitor } = monWithoutDesc;

        const pendingView = buildStatusPageView({
          page: barePage,
          monitors: [bareMonitor],
          snapshot: { states: new Map(), dailyStats: new Map() },
          iconUrl: "/icons/example.svg",
          nowMs: TEST_NOW,
        });
        const pendingHtml = template.render(pendingView);
        const visibleBody = (/<body[^>]*>([\s\S]*?)<\/body>/i.exec(pendingHtml)?.[1] ?? pendingHtml)
          .replace(/<script[\s\S]*?<\/script>/gi, "")
          .replace(/<style[\s\S]*?<\/style>/gi, "")
          .replace(/<[^>]+>/g, " ");

        assert.equal(/\b(null|undefined|NaN)\b/.test(visibleBody), false);
        assert.equal(pendingHtml.includes('href=""'), false);
        assert.equal(pendingHtml.includes('"><script>x</script>'), false);

        const dataUrlView = buildStatusPageView({
          page: makePage({ template: name, siteUrl: "data:text/html,<script>alert(1)</script>" }),
          monitors: [],
          snapshot: { states: new Map(), dailyStats: new Map() },
          iconUrl: "/icons/example.svg",
          nowMs: TEST_NOW,
        });
        const dataUrlHtml = template.render(dataUrlView);
        assert.equal(dataUrlHtml.includes("data:text/html"), false);
      });
    });
  }
});

describe("defineTemplate", () => {
  it("supports CSS-only (zero-JS) and bare templates with matching CSP", async () => {
    const view = buildStatusPageView({
      page: makePage({ title: "Minimal", siteUrl: "https://example.com" }),
      monitors: [],
      snapshot: { states: new Map(), dailyStats: new Map() },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });

    const cssOnly = defineTemplate({
      themeColor: "#0e0f10",
      css: "body { color: #111; }",
      renderBody(v, ctx) {
        return html`<main><a href="${ctx.siteUrl}">${v.title}</a></main>`;
      },
    });
    const cssOnlyHtml = cssOnly.render(view);
    assert.ok(cssOnlyHtml.includes('<meta name="theme-color" content="#0e0f10" />'));
    assert.ok(cssOnlyHtml.includes("<style>body { color: #111; }</style>"));
    assert.equal(cssOnlyHtml.includes("<script>"), false);
    assert.ok(cssOnlyHtml.includes(`<a href="https://example.com">Minimal</a>`));

    const cssOnlyHashes = await cssOnly.getInlineAssetHashes();
    assert.equal(cssOnlyHashes.style, sha256Directive("body { color: #111; }"));
    assert.equal(cssOnlyHashes.script, null);
    assert.equal(buildHtmlCsp(cssOnlyHashes).includes("script-src"), false);
    assert.ok(buildHtmlCsp(cssOnlyHashes).includes(`style-src ${cssOnlyHashes.style}`));

    const bare = defineTemplate({
      renderBody(v) {
        return html`<p>${v.title}</p>`;
      },
    });
    const bareHtml = bare.render(view);
    assert.equal(bareHtml.includes('name="theme-color"'), false);
    assert.equal(bareHtml.includes("<style>"), false);
    assert.equal(bareHtml.includes("<script>"), false);
    const bareHashes = await bare.getInlineAssetHashes();
    assert.deepEqual(bareHashes, { style: null, script: null });
    assert.equal(buildHtmlCsp(bareHashes).includes("style-src"), false);
    assert.equal(buildHtmlCsp(bareHashes).includes("script-src"), false);
  });

  it("normalizes CRLF and lone CR line endings in inline CSS and script for CSP parity", async () => {
    const view = buildStatusPageView({
      page: makePage({ title: "CRLF" }),
      monitors: [],
      snapshot: { states: new Map(), dailyStats: new Map() },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });

    const crlfTemplate = defineTemplate({
      css: "body {\r\n  color: #fff;\r}\r\n",
      script: "const a = 1;\r\nconst b = 2;\r",
      renderBody(v) {
        return html`<main>${v.title}</main>`;
      },
    });

    const rendered = crlfTemplate.render(view);
    const styleBody = /<style>([\s\S]*?)<\/style>/.exec(rendered)?.[1];
    const scriptBody = /<script>([\s\S]*?)<\/script>/.exec(rendered)?.[1];
    assert.equal(styleBody, "body {\n  color: #fff;\n}\n");
    assert.equal(scriptBody, "const a = 1;\nconst b = 2;\n");

    const hashes = await crlfTemplate.getInlineAssetHashes();
    assert.equal(hashes.style, sha256Directive("body {\n  color: #fff;\n}\n"));
    assert.equal(hashes.script, sha256Directive("const a = 1;\nconst b = 2;\n"));
  });

  it("memoizes hashes and resets cache if WebCrypto digest fails", async () => {
    const tpl = defineTemplate({
      css: "h1 { margin: 0; }",
      script: "console.warn('ok');",
      renderBody(v) {
        return html`<h1>${v.title}</h1>`;
      },
    });

    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    let attempts = 0;
    crypto.subtle.digest = (async (...args: Parameters<SubtleCrypto["digest"]>) => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient crypto failure");
      return originalDigest(...args);
    }) as SubtleCrypto["digest"];

    try {
      await assert.rejects(() => tpl.getInlineAssetHashes(), /transient crypto failure/);
      const firstSuccess = await tpl.getInlineAssetHashes();
      const secondSuccess = await tpl.getInlineAssetHashes();
      assert.equal(firstSuccess, secondSuccess);
      assert.equal(firstSuccess.style, sha256Directive("h1 { margin: 0; }"));
      assert.equal(firstSuccess.script, sha256Directive("console.warn('ok');"));
    } finally {
      crypto.subtle.digest = originalDigest;
    }
  });
  it("rejects unsafe closing tags in inline CSS and script definitions", () => {
    assert.throws(
      () =>
        defineTemplate({
          css: "body { content: '</STYLE><script>alert(1)</script>'; }",
          renderBody: () => html`<main></main>`,
        }),
      /must not contain "<\/style"/i,
    );
    assert.throws(
      () =>
        defineTemplate({
          script: "const x = '</script><img src=x>';",
          renderBody: () => html`<main></main>`,
        }),
      /must not contain "<\/script"/i,
    );
    assert.throws(
      () =>
        defineTemplate({
          script: "<!-- html comment breakout",
          renderBody: () => html`<main></main>`,
        }),
      /must not contain "<\/script" or "<!--"/i,
    );
  });

  it("emits escaped OpenGraph and Twitter meta tags with live status and optional og:url", () => {
    const view = buildStatusPageView({
      page: makePage({ title: 'Harbor & "Friends"', host: "status.example.com" }),
      monitors: [makeMonitor({ id: "api" }), makeMonitor({ id: "web", name: "Web" })],
      snapshot: {
        states: new Map([
          ["api", makeState("api", "up", TEST_NOW - 60_000, 30)],
          ["web", makeState("web", "up", TEST_NOW - 60_000, 40)],
        ]),
        dailyStats: new Map([
          ["api", [makeDay("api", "2026-11-27", 99, 1, 30)]],
          ["web", [makeDay("web", "2026-11-27", 100, 0, 40)]],
        ]),
      },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });

    const rendered = getTemplate("default").render(view);
    const expectedDesc = "All Systems Operational · 99.50% 90-day uptime across 2 services.";
    assert.equal(formatPageDescription(view), expectedDesc);
    assert.ok(rendered.includes('<meta property="og:type" content="website" />'));
    assert.ok(
      rendered.includes(
        '<meta property="og:title" content="Harbor &amp; &quot;Friends&quot; Status" />',
      ),
    );
    assert.ok(rendered.includes(`<meta property="og:description" content="${expectedDesc}" />`));
    assert.ok(
      rendered.includes('<meta property="og:url" content="https://status.example.com/" />'),
    );
    assert.ok(rendered.includes('<meta name="twitter:card" content="summary" />'));
    assert.ok(
      rendered.includes(
        '<meta name="twitter:title" content="Harbor &amp; &quot;Friends&quot; Status" />',
      ),
    );
    assert.ok(rendered.includes(`<meta name="twitter:description" content="${expectedDesc}" />`));

    const pendingView = buildStatusPageView({
      page: makePage({ title: "Demo" }),
      host: null,
      monitors: [makeMonitor({ id: "api" })],
      snapshot: { states: new Map(), dailyStats: new Map() },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    const pendingHtml = getTemplate("default").render(pendingView);
    assert.equal(
      formatPageDescription(pendingView),
      "Pending · Live service status and 90-day uptime history for Demo.",
    );
    assert.equal(pendingHtml.includes('property="og:url"'), false);

    assert.equal(
      formatPageDescription({
        ...view,
        overallStatus: "degraded",
        services: view.services.slice(0, 1),
        combinedUptimePct: 98,
      }),
      "Partial Service Degradation · 98.00% 90-day uptime across 1 service.",
    );
    assert.equal(
      formatPageDescription({ ...view, overallStatus: "outage", combinedUptimePct: 0 }),
      "Major Service Outage · 0.00% 90-day uptime across 2 services.",
    );
    assert.equal(
      formatPageDescription({ ...view, overallStatus: "unknown", combinedUptimePct: null }),
      'Status Unconfirmed · Live service status and 90-day uptime history for Harbor & "Friends".',
    );
  });

  it("ignores Object.prototype keys in getTemplate()", () => {
    const fallback = getTemplate("default");
    assert.equal(getTemplate("toString"), fallback);
    assert.equal(getTemplate("constructor"), fallback);
    assert.equal(getTemplate("__proto__"), fallback);
  });
});

describe("shared template helpers", () => {
  it("sanitizes URLs and icons strictly", () => {
    assert.equal(safeHttpUrl(null), null);
    assert.equal(safeHttpUrl("not a url"), null);
    assert.equal(safeHttpUrl("javascript:alert(1)"), null);
    assert.equal(safeHttpUrl("https://user:pass@example.com"), null);
    assert.equal(safeHttpUrl("https://user@example.com"), null);
    assert.equal(safeHttpUrl("http://example.com"), "http://example.com");
    assert.equal(safeHttpUrl("https://example.com/status"), "https://example.com/status");

    assert.equal(safeIconUrl("/icons/a.svg"), "/icons/a.svg");
    assert.equal(safeIconUrl("//evil.example/a.svg"), FALLBACK_ICON_URL);
    assert.equal(safeIconUrl("/\\evil.example/a.svg"), FALLBACK_ICON_URL);
    assert.equal(safeIconUrl("/\t/evil.example/a.svg"), FALLBACK_ICON_URL);
    assert.equal(safeIconUrl("/\n/evil.example/a.svg"), FALLBACK_ICON_URL);
    assert.equal(safeIconUrl("https://evil.example/a.svg"), FALLBACK_ICON_URL);
  });

  it("formats uptime, tick readouts, and relative times consistently", () => {
    assert.equal(formatUptimePercent(null), "—");
    assert.equal(formatUptimePercent(99.95), "99.95%");

    assert.equal(
      formatTickReadout({
        day: "2026-11-27",
        label: "NOV 27",
        status: "none",
        totalChecks: 0,
        upChecks: 0,
        downChecks: 0,
        uptimePct: null,
        avgLatencyMs: null,
      }),
      "NOV 27 · NO DATA RECORDED",
    );
    assert.equal(
      formatTickReadout({
        day: "2026-11-27",
        label: "NOV 27",
        status: "degraded",
        totalChecks: 2880,
        upChecks: 2879,
        downChecks: 1,
        uptimePct: 99.97,
        avgLatencyMs: 42,
      }),
      "NOV 27 · 99.9% UP · 2879/2880 CHECKS · 42 MS",
    );
    assert.equal(
      formatTickReadout({
        day: "2026-11-27",
        label: "NOV 27",
        status: "up",
        totalChecks: 10,
        upChecks: 10,
        downChecks: 0,
        uptimePct: 100,
        avgLatencyMs: null,
      }),
      "NOV 27 · 100.0% UP · 10/10 CHECKS",
    );

    assert.equal(formatRelativeTime(null, TEST_NOW), "PENDING FIRST RUN");
    assert.equal(formatRelativeTime(Number.NaN, TEST_NOW), "PENDING FIRST RUN");
    assert.equal(formatRelativeTime(TEST_NOW - 10_000, TEST_NOW), "JUST NOW");
    assert.equal(formatRelativeTime(TEST_NOW - 5 * 60_000, TEST_NOW), "5 MIN AGO");
    assert.equal(formatRelativeTime(TEST_NOW - 2 * 3600_000, TEST_NOW), "2 HR AGO");
    assert.equal(formatRelativeTime(TEST_NOW - 3 * 86_400_000, TEST_NOW), "3D AGO");
  });

  it("keeps inline client script formatting helpers self-contained and identical to SSR helpers", () => {
    const view = buildStatusPageView({
      page: makePage(),
      monitors: [makeMonitor()],
      snapshot: { states: new Map(), dailyStats: new Map() },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    const rendered = getTemplate("default").render(view);
    const scriptBody = /<script>([\s\S]*?)<\/script>/.exec(rendered)?.[1];
    assert.ok(scriptBody);
    assert.equal(scriptBody.includes("__name("), false);

    // Extract the helper declarations from the client IIFE and verify exact output parity.
    const helperBlock = scriptBody.match(
      /function formatRelativeTime[\s\S]*?function formatTickReadout[\s\S]*?\n {2}\}/,
    )?.[0];
    assert.ok(helperBlock, "expected inline formatRelativeTime and formatTickReadout functions");

    const clientHelpers = runInNewContext(
      `(() => {\n${helperBlock}\nreturn { formatRelativeTime, formatTickReadout };\n})()`,
      {},
    ) as {
      formatRelativeTime: typeof formatRelativeTime;
      formatTickReadout: typeof formatTickReadout;
    };

    for (const checkedAt of [
      null,
      Number.NaN,
      TEST_NOW + 10_000,
      TEST_NOW,
      TEST_NOW - 59_000,
      TEST_NOW - 60_000,
      TEST_NOW - 3_599_000,
      TEST_NOW - 3_600_000,
      TEST_NOW - 86_399_000,
      TEST_NOW - 86_400_000,
      TEST_NOW - 5 * 86_400_000,
    ]) {
      assert.equal(
        clientHelpers.formatRelativeTime(checkedAt, TEST_NOW),
        formatRelativeTime(checkedAt, TEST_NOW),
      );
    }

    for (const bucket of [
      {
        day: "2026-11-27",
        label: "NOV 27",
        status: "none" as const,
        totalChecks: 0,
        upChecks: 0,
        downChecks: 0,
        uptimePct: null,
        avgLatencyMs: null,
      },
      {
        day: "2026-11-27",
        label: "NOV 27",
        status: "degraded" as const,
        totalChecks: 2880,
        upChecks: 2879,
        downChecks: 1,
        uptimePct: 99.97,
        avgLatencyMs: 42,
      },
      {
        day: "2026-11-27",
        label: "NOV 27",
        status: "degraded" as const,
        totalChecks: 2000,
        upChecks: 1999,
        downChecks: 1,
        uptimePct: 99.95,
        avgLatencyMs: 42,
      },
      {
        day: "2026-11-27",
        label: "NOV 27",
        status: "degraded" as const,
        totalChecks: 2000,
        upChecks: 1999,
        downChecks: 1,
        uptimePct: 99.94,
        avgLatencyMs: 42,
      },
      {
        day: "2026-11-27",
        label: "NOV 27",
        status: "up" as const,
        totalChecks: 2000,
        upChecks: 2000,
        downChecks: 0,
        uptimePct: 99.99,
        avgLatencyMs: 42,
      },
      {
        day: "2026-11-27",
        label: "NOV 27",
        status: "degraded" as const,
        totalChecks: 100,
        upChecks: 99,
        downChecks: 1,
        uptimePct: 99,
        avgLatencyMs: 35,
      },
      {
        day: "2026-11-27",
        label: "NOV 27",
        status: "up" as const,
        totalChecks: 10,
        upChecks: 10,
        downChecks: 0,
        uptimePct: 100,
        avgLatencyMs: null,
      },
    ]) {
      assert.equal(clientHelpers.formatTickReadout(bucket), formatTickReadout(bucket));
    }
  });
});
