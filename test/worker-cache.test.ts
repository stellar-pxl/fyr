import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseConfig } from "../src/config.ts";
import type { StatusPageView } from "../src/status.ts";
import { type CacheLike, computeCacheTtlSeconds } from "../src/worker.ts";
import { makeMonitor, TEST_NOW } from "./helpers.ts";
import { createTestWorker, MULTI_PAGE_CONFIG } from "./worker-fixture.ts";

function createMemoryCache() {
  const entries = new Map<string, () => Response>();
  const matchedKeys: string[] = [];
  const putKeys: string[] = [];
  const cache: CacheLike = {
    async match(request) {
      const key = `${request.method} ${request.url}`;
      matchedKeys.push(key);
      return entries.get(key)?.();
    },
    async put(request, response) {
      const key = `${request.method} ${request.url}`;
      putKeys.push(key);
      const body = await response.arrayBuffer();
      const { status, headers } = response;
      entries.set(key, () => new Response(body, { status, headers }));
    },
  };
  return { cache, matchedKeys, putKeys };
}

describe("Edge caching", () => {
  it("caches a HEAD request with the minimum TTL before the first check and skips caching on previews", async (t) => {
    const { cache, putKeys } = createMemoryCache();
    const { request } = createTestWorker(t, { cache });
    const response = await request("https://status.alpha.example/", "HEAD");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "public, max-age=0, s-maxage=15");
    assert.equal(await response.text(), "");
    assert.deepEqual(putKeys, ["GET https://status.alpha.example/"]);

    const previewHead = await request("http://localhost:8787/", "HEAD");
    assert.equal(previewHead.status, 200);
    assert.equal(previewHead.headers.get("cache-control"), "no-store");
    assert.equal(await previewHead.text(), "");
    assert.equal(putKeys.length, 1);
  });

  it("reuses a canonical GET entry across query strings and HEAD requests", async (t) => {
    const { cache, putKeys } = createMemoryCache();
    const { request, db, tick } = createTestWorker(t, { cache });
    await tick();
    const queries = t.mock.method(db, "prepare").mock;
    const firstGet = await request("https://status.alpha.example/?utm_source=hn");
    assert.equal(firstGet.status, 200);
    assert.ok(queries.callCount() > 0);
    assert.deepEqual(putKeys, ["GET https://status.alpha.example/"]);
    const firstHtml = await firstGet.text();

    queries.resetCalls();
    const secondGet = await request("https://status.alpha.example/?rand=999&fbclid=abc");
    assert.equal(secondGet.status, 200);
    assert.equal(queries.callCount(), 0);
    assert.equal(await secondGet.text(), firstHtml);

    const cachedHead = await request("https://status.alpha.example/?probe=1", "HEAD");
    assert.equal(cachedHead.status, 200);
    assert.equal(queries.callCount(), 0);
    assert.match(cachedHead.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(cachedHead.headers.get("cache-control"), "public, max-age=0, s-maxage=300");
    assert.equal(await cachedHead.text(), "");
  });

  it("warms the API cache on HEAD without returning a body", async (t) => {
    const { cache, putKeys } = createMemoryCache();
    const { request, db, tick } = createTestWorker(t, { cache });
    await tick();
    const queries = t.mock.method(db, "prepare").mock;
    const coldHead = await request("https://status.beta.example/api/status?v=1", "HEAD");
    assert.equal(coldHead.status, 200);
    assert.equal(coldHead.headers.get("x-robots-tag"), "noindex");
    assert.equal(await coldHead.text(), "");
    assert.ok(queries.callCount() > 0);
    assert.ok(putKeys.includes("GET https://status.beta.example/api/status"));

    queries.resetCalls();
    const warmedApiGet = await request("https://status.beta.example/api/status?utm_source=x");
    assert.equal(warmedApiGet.status, 200);
    assert.equal(warmedApiGet.headers.get("x-robots-tag"), "noindex");
    assert.equal(queries.callCount(), 0);
    const apiBody = (await warmedApiGet.json()) as StatusPageView;
    assert.equal(apiBody.overallStatus, "operational");

    const badgeRes = await request(
      "https://status.beta.example/badge.svg?service=beta-health&utm_source=readme",
    );
    assert.equal(badgeRes.status, 200);
    assert.ok(putKeys.includes("GET https://status.beta.example/badge.svg?service=beta-health"));

    queries.resetCalls();
    const cachedBadge = await request(
      "https://status.beta.example/badge.svg?service=beta-health&rand=123",
    );
    assert.equal(cachedBadge.status, 200);
    assert.equal(queries.callCount(), 0);
  });

  it("bypasses the cache for previews and unknown hosts", async (t) => {
    const { cache, matchedKeys, putKeys } = createMemoryCache();
    const { request, tick } = createTestWorker(t, {
      config: {
        ...MULTI_PAGE_CONFIG,
        pages: [
          ...MULTI_PAGE_CONFIG.pages,
          { host: "127.0.0.1", title: "Loopback", groups: ["alpha"], template: "default" },
          {
            host: "fyr.demo.workers.dev",
            title: "Workers Preview",
            groups: ["alpha"],
            template: "default",
          },
        ],
      },
      cache,
    });
    await tick();
    for (const url of [
      "http://localhost:8787/?host=status.beta.example",
      "http://localhost:8787/api/status?host=status.beta.example",
      "http://127.0.0.1/",
      "https://fyr.demo.workers.dev/",
    ]) {
      const response = await request(url);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
      if (url.includes("host=status.beta.example")) assert.match(await response.text(), /Beta/);
    }
    assert.equal((await request("https://unknown.example.com/")).status, 404);
    assert.deepEqual(matchedKeys, []);
    assert.deepEqual(putKeys, []);
  });

  it("serves GET and HEAD from D1 when cache reads and writes fail", async (t) => {
    const warnings = t.mock.method(console, "warn", () => {}).mock;
    const cache = {
      match: t.mock.fn(async () => {
        throw new Error("cache unavailable");
      }),
      put: t.mock.fn(async () => {
        throw new Error("cache write unavailable");
      }),
    };
    const { request, tick } = createTestWorker(t, { cache });
    await tick();
    const get = await request("https://status.alpha.example/");
    assert.equal(get.status, 200);
    assert.match(await get.text(), /Alpha/);
    const head = await request("https://status.alpha.example/", "HEAD");
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(cache.match.mock.callCount(), 2);
    assert.equal(cache.put.mock.callCount(), 2);
    assert.equal(warnings.callCount(), 4);
  });
});

describe("Cache lifetime", () => {
  const baseView: StatusPageView = {
    host: "status.alpha.example",
    title: "Alpha",
    siteUrl: "https://alpha.example",
    siteHost: "alpha.example",
    iconUrl: "/icons/fyr-default.svg",
    template: "default",
    cadenceMinutes: 5,
    overallStatus: "operational",
    combinedUptimePct: 100,
    avgLatencyMs: 42,
    lastCheckedAt: TEST_NOW,
    nextCheckAt: TEST_NOW + 300_000,
    generatedAt: TEST_NOW,
    heroDays: [],
    services: [],
  };

  it("uses the minimum TTL for unknown status or unscheduled pages, still clamped by UTC midnight", () => {
    assert.equal(computeCacheTtlSeconds({ ...baseView, overallStatus: "unknown" }), 15);
    assert.equal(computeCacheTtlSeconds({ ...baseView, nextCheckAt: null }), 15);
    const midnight = TEST_NOW + 12 * 3_600_000;
    const unknownNearMidnight = {
      ...baseView,
      overallStatus: "unknown" as const,
      generatedAt: midnight - 7_500,
    };
    assert.equal(computeCacheTtlSeconds(unknownNearMidnight, midnight - 7_500), 7);
    assert.equal(computeCacheTtlSeconds(unknownNearMidnight, midnight - 999), 0);
  });

  it("expires daily history at UTC midnight even inside the usual minimum TTL", () => {
    const midnight = TEST_NOW + 12 * 3_600_000;
    const daily = {
      ...baseView,
      cadenceMinutes: 1440,
      generatedAt: midnight - 60_000,
      nextCheckAt: midnight + 12 * 3_600_000,
    };
    assert.equal(computeCacheTtlSeconds(daily), 60);
    assert.equal(computeCacheTtlSeconds(daily, midnight - 7_500), 7);
    assert.equal(computeCacheTtlSeconds(daily, midnight - 999), 0);
    assert.equal(computeCacheTtlSeconds(daily, midnight + 1), 0);
  });

  it("limits the cron buffer by the page cadence and a 15-second floor", () => {
    assert.equal(computeCacheTtlSeconds(baseView, TEST_NOW + 10_000), 300);
    assert.equal(computeCacheTtlSeconds(baseView, TEST_NOW + 180_000), 135);
    assert.equal(computeCacheTtlSeconds(baseView, TEST_NOW + 320_000), 15);
  });

  it("expires each page according to its earliest due service", async (t) => {
    let now = TEST_NOW;
    const config = parseConfig({
      worker: { name: "fyr", databaseName: "fyr-db" },
      pages: [
        { host: "status.mixed.dev", title: "Mixed", groups: ["mixed"] },
        { host: "status.five.dev", title: "Five", groups: ["five"] },
      ],
      monitors: [
        makeMonitor({ id: "m20", group: "mixed", intervalMinutes: 20 }),
        makeMonitor({ id: "m30", group: "mixed", intervalMinutes: 30 }),
        makeMonitor({ id: "m5", group: "five", intervalMinutes: 5 }),
      ],
    });
    const { request, tick } = createTestWorker(t, { config, now: () => now });
    for (const minute of [0, 20, 30]) {
      now = TEST_NOW + minute * 60_000;
      await tick();
    }

    // At 12:31 the next checks are at 12:40 and 12:35. Both pages get a 15-second buffer.
    now = TEST_NOW + 31 * 60_000;
    const mixedRes = await request("https://status.mixed.dev/");
    assert.equal(mixedRes.headers.get("cache-control"), "public, max-age=0, s-maxage=555");

    const fiveRes = await request("https://status.five.dev/api/status");
    assert.equal(fiveRes.headers.get("cache-control"), "public, max-age=0, s-maxage=255");
  });

  it("queries only the requested monitor for single-service badges and uses its own TTL", async (t) => {
    let now = TEST_NOW;
    const config = parseConfig({
      worker: { name: "fyr", databaseName: "fyr-db" },
      pages: [{ host: "status.mixed.dev", title: "Mixed", groups: ["mixed"] }],
      monitors: [
        makeMonitor({ id: "fast", name: "Fast API", group: "mixed", intervalMinutes: 5 }),
        makeMonitor({ id: "slow", name: "Slow Batch", group: "mixed", intervalMinutes: 30 }),
      ],
    });
    const { db, request, tick } = createTestWorker(t, { config, now: () => now });
    await tick();

    const boundArgs: unknown[][] = [];
    const originalPrepare = db.prepare.bind(db);
    t.mock.method(db, "prepare", (query: string) => {
      const stmt = originalPrepare(query);
      const originalBind = stmt.bind.bind(stmt);
      return {
        ...stmt,
        bind(...values: unknown[]) {
          boundArgs.push(values);
          return originalBind(...values);
        },
      };
    });

    now = TEST_NOW + 60_000;
    const badge = await request("https://status.mixed.dev/badge.svg?service=slow");
    assert.equal(badge.status, 200);
    assert.equal(badge.headers.get("cache-control"), "public, max-age=0, s-maxage=1755");
    assert.ok((await badge.text()).includes("SLOW BATCH"));
    assert.ok(boundArgs.length > 0);
    assert.ok(boundArgs.every((args) => args.includes("slow") && !args.includes("fast")));
  });
});
