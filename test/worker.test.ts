import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config.ts";
import type { StatusPageView } from "../src/status.ts";
import { TEST_NOW } from "./helpers.ts";
import { createTestWorker } from "./worker-fixture.ts";

describe("Worker responses", () => {
  it("renders a host's services and icons with matching inline asset hashes", async (t) => {
    let now = TEST_NOW;
    const probedUrls: string[] = [];
    const { request, tick } = createTestWorker(t, {
      now: () => now,
      icons: {
        "status.alpha.example": "/icons/status-alpha-example.svg",
        "status.beta.example": "/icons/status-beta-example.svg",
      },
      fetchImpl: async (input) => {
        probedUrls.push(String(input));
        return Response.json({ ok: true });
      },
    });

    const beforeChecks = await request("https://status.alpha.example/");
    assert.equal(beforeChecks.headers.get("cache-control"), "public, max-age=0, s-maxage=15");
    assert.equal(probedUrls.length, 0);
    await tick();
    assert.equal(probedUrls.length, 2);
    now += 60_000;
    await tick();
    assert.equal(probedUrls.length, 2);

    const alphaRes = await request("https://status.alpha.example/");
    assert.equal(alphaRes.status, 200);
    assert.match(alphaRes.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(alphaRes.headers.get("cache-control"), "public, max-age=0, s-maxage=255");
    assert.equal(alphaRes.headers.get("x-robots-tag"), null);
    const alphaCsp = alphaRes.headers.get("content-security-policy") ?? "";
    assert.equal(alphaCsp.includes("connect-src"), false);
    assert.equal(alphaCsp.includes("unsafe-inline"), false);
    const alphaHtml = await alphaRes.text();
    const inlineStyleMatch = /<style>([\s\S]*?)<\/style>/.exec(alphaHtml);
    assert.ok(inlineStyleMatch?.[1]);
    const expectedStyleHash = createHash("sha256").update(inlineStyleMatch[1]).digest("base64");
    assert.ok(alphaCsp.includes(`style-src 'sha256-${expectedStyleHash}'`));
    const inlineScriptMatch = /<script>([\s\S]*?)<\/script>/.exec(alphaHtml);
    assert.ok(inlineScriptMatch?.[1]);
    const expectedScriptHash = createHash("sha256").update(inlineScriptMatch[1]).digest("base64");
    assert.ok(alphaCsp.includes(`script-src 'sha256-${expectedScriptHash}'`));
    assert.ok(alphaHtml.includes("Alpha &lt;Prod&gt;"));
    assert.ok(alphaHtml.includes("Core HTTP API and SQLite store"));
    assert.ok(!alphaHtml.includes("/healthz"));
    assert.ok(!alphaHtml.includes("/assets/fyr.js"));
    assert.ok(!alphaHtml.includes("data-readout="));
    assert.ok(alphaHtml.includes("/icons/status-alpha-example.svg"));
    assert.ok(!alphaHtml.includes("Beta"));

    const headRes = await request("https://status.alpha.example/", "HEAD");
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("x-robots-tag"), null);
    assert.equal(await headRes.text(), "");
  });

  it("only exposes the requested host's services through the public API", async (t) => {
    const { request, tick } = createTestWorker(t);
    await tick();
    const betaApi = await request("https://status.beta.example/api/status");
    assert.equal(betaApi.status, 200);
    assert.equal(betaApi.headers.get("access-control-allow-origin"), "*");
    assert.equal(betaApi.headers.get("x-robots-tag"), "noindex");
    assert.equal(
      betaApi.headers.get("content-security-policy"),
      "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'",
    );
    const betaJson = (await betaApi.json()) as StatusPageView;
    assert.equal(betaJson.overallStatus, "operational");
    assert.deepEqual(
      betaJson.services.map((s) => s.id),
      ["beta-health"],
    );
    assert.equal(betaJson.services[0]?.description, "Web server and PostgreSQL database");
  });

  it("serves sandboxed live status badges for pages and individual services", async (t) => {
    const { request, tick } = createTestWorker(t);
    await tick();

    const pageBadge = await request("https://status.alpha.example/badge.svg");
    assert.equal(pageBadge.status, 200);
    assert.equal(pageBadge.headers.get("content-type"), "image/svg+xml; charset=utf-8");
    assert.equal(pageBadge.headers.get("access-control-allow-origin"), "*");
    assert.equal(pageBadge.headers.get("x-robots-tag"), "noindex");
    assert.equal(pageBadge.headers.get("cache-control"), "public, max-age=0, s-maxage=300");
    assert.match(pageBadge.headers.get("content-security-policy") ?? "", /sandbox$/);
    const pageSvg = await pageBadge.text();
    assert.ok(pageSvg.includes("ALPHA &lt;PROD&gt;"));
    assert.ok(pageSvg.includes("OPERATIONAL · 100.00%"));

    const serviceBadge = await request("https://status.alpha.example/badge.svg?service=alpha-api");
    assert.equal(serviceBadge.status, 200);
    const serviceSvg = await serviceBadge.text();
    assert.ok(serviceSvg.includes("API &amp; WEB"));
    assert.ok(serviceSvg.includes("ACTIVE · 100.00%"));

    const headBadge = await request("https://status.alpha.example/badge.svg", "HEAD");
    assert.equal(headBadge.status, 200);
    assert.equal(headBadge.headers.get("content-type"), "image/svg+xml; charset=utf-8");
    assert.equal(await headBadge.text(), "");

    const wrongHostService = await request(
      "https://status.alpha.example/badge.svg?service=beta-health",
    );
    assert.equal(wrongHostService.status, 404);
    assert.equal(await wrongHostService.text(), "Unknown service");
  });

  it("rejects unknown hosts, routes and unsupported methods", async (t) => {
    const { request } = createTestWorker(t);
    const unknown = await request("https://other.example.com/");
    assert.equal(unknown.status, 404);
    assert.equal(unknown.headers.get("x-frame-options"), "DENY");

    const methodNotAllowed = await request("https://status.alpha.example/", "POST");
    assert.equal(methodNotAllowed.status, 405);
    assert.equal(methodNotAllowed.headers.get("allow"), "GET, HEAD");
    assert.equal(methodNotAllowed.headers.get("x-content-type-options"), "nosniff");
    assert.equal(methodNotAllowed.headers.get("x-robots-tag"), "noindex");

    const missingRoute = await request("https://status.alpha.example/unknown");
    assert.equal(missingRoute.status, 404);
    assert.equal(missingRoute.headers.get("x-content-type-options"), "nosniff");
    assert.equal(missingRoute.headers.get("x-robots-tag"), "noindex");
    assert.equal(
      missingRoute.headers.get("content-security-policy"),
      "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'",
    );

    const missingHead = await request("https://status.alpha.example/unknown", "HEAD");
    assert.equal(missingHead.status, 404);
    assert.equal(missingHead.headers.get("x-robots-tag"), "noindex");
    assert.equal(await missingHead.text(), "");
  });

  it("returns HTML and API errors with the appropriate headers when D1 fails", async (t) => {
    const { db, request } = createTestWorker(t);
    t.mock.method(console, "error", () => {});
    t.mock.method(db, "prepare", () => {
      throw new Error("D1 offline");
    });

    const api503 = await request("https://status.alpha.example/api/status");
    assert.equal(api503.status, 503);
    assert.equal(api503.headers.get("access-control-allow-origin"), "*");
    assert.equal(api503.headers.get("x-robots-tag"), "noindex");
    assert.deepEqual(await api503.json(), { error: "Service temporarily unavailable" });

    const html503 = await request("https://status.alpha.example/");
    assert.equal(html503.status, 503);
    assert.equal(html503.headers.get("access-control-allow-origin"), null);
    assert.equal(html503.headers.get("x-robots-tag"), "noindex");
    assert.equal(await html503.text(), "Service temporarily unavailable");

    const badge503 = await request("https://status.alpha.example/badge.svg");
    assert.equal(badge503.status, 503);
    assert.equal(badge503.headers.get("access-control-allow-origin"), "*");
    assert.equal(badge503.headers.get("x-robots-tag"), "noindex");
    assert.equal(badge503.headers.get("cache-control"), "no-store");
    assert.equal(await badge503.text(), "Service temporarily unavailable");
  });
});

describe("Hostless pages", () => {
  const config = parseConfig({
    worker: { name: "fyr", databaseName: "fyr-db" },
    pages: [
      { title: "Workers Default", siteUrl: "https://example.com", groups: ["core"] },
      { host: "status.custom.example", title: "Custom", groups: ["core"] },
    ],
    monitors: [{ id: "web", name: "Web", group: "core", url: "https://example.com" }],
  });

  it("serves the default page and ignores host overrides on workers.dev", async (t) => {
    const putKeys: string[] = [];
    const { request, tick } = createTestWorker(t, {
      config,
      icons: {
        default: "/icons/default-12345678.svg",
        "status.custom.example": "/icons/status-custom-example.svg",
      },
      cache: {
        async match() {
          return undefined;
        },
        async put(req, response) {
          putKeys.push(`${req.method} ${req.url}`);
          await response.arrayBuffer();
        },
      },
    });
    await tick();
    const liveRes = await request("https://fyr-status.acct.workers.dev/");
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.headers.get("cache-control"), "public, max-age=0, s-maxage=300");
    assert.equal(liveRes.headers.get("x-robots-tag"), null);
    assert.equal(liveRes.headers.get("access-control-allow-origin"), null);
    const liveHtml = await liveRes.text();
    assert.ok(liveHtml.includes("Workers Default"));
    assert.ok(liveHtml.includes("/icons/default-12345678.svg"));
    assert.deepEqual(putKeys, ["GET https://fyr-status.acct.workers.dev/"]);

    const liveApi = await request("https://fyr-status.acct.workers.dev/api/status");
    assert.equal(liveApi.status, 200);
    assert.equal(liveApi.headers.get("access-control-allow-origin"), "*");
    assert.equal(liveApi.headers.get("x-robots-tag"), "noindex");
    const liveJson = (await liveApi.json()) as StatusPageView;
    assert.equal(liveJson.host, "fyr-status.acct.workers.dev");
    assert.equal(liveJson.title, "Workers Default");

    const queryOnWorkersDev = await request(
      "https://fyr-status.acct.workers.dev/?host=status.custom.example",
    );
    assert.equal(queryOnWorkersDev.status, 200);
    assert.equal(queryOnWorkersDev.headers.get("cache-control"), "public, max-age=0, s-maxage=300");
    assert.equal(queryOnWorkersDev.headers.get("x-robots-tag"), null);
    assert.ok((await queryOnWorkersDev.text()).includes("Workers Default"));
    assert.deepEqual(putKeys, [
      "GET https://fyr-status.acct.workers.dev/",
      "GET https://fyr-status.acct.workers.dev/api/status",
      "GET https://fyr-status.acct.workers.dev/",
    ]);
  });

  it("allows local previews to switch hosts and rejects unknown external hosts", async (t) => {
    const { request, tick } = createTestWorker(t, { config });
    await tick();
    const localRes = await request("http://localhost:8787/api/status");
    assert.equal(localRes.status, 200);
    assert.equal(localRes.headers.get("cache-control"), "no-store");
    assert.equal(localRes.headers.get("access-control-allow-origin"), null);
    assert.equal(localRes.headers.get("x-robots-tag"), "noindex, nofollow");
    const localJson = (await localRes.json()) as StatusPageView;
    assert.equal(localJson.host, null);
    assert.equal(localJson.title, "Workers Default");

    const localCustomPreview = await request("http://localhost:8787/?host=status.custom.example");
    assert.equal(localCustomPreview.status, 200);
    assert.equal(localCustomPreview.headers.get("cache-control"), "no-store");
    assert.equal(localCustomPreview.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.ok((await localCustomPreview.text()).includes("Custom"));

    // Unknown external host still returns 404
    const unknownRes = await request("https://unknown.example.com/");
    assert.equal(unknownRes.status, 404);
  });
});
