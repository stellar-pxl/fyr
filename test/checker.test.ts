import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type FetchLike, runProbe } from "../src/checker.ts";
import { makeMonitor } from "./helpers.ts";

describe("runProbe", () => {
  it("succeeds on matching status, nested JSON objects, and JSON arrays", async () => {
    let seenUa: string | null = null;
    let seenCache: RequestInit["cache"];
    const fakeFetch: FetchLike = async (_input, init) => {
      seenUa = new Headers(init?.headers).get("user-agent");
      seenCache = init?.cache;
      return Response.json(
        { ok: true, tags: ["edge", "d1"], checks: { database: { ok: true } } },
        { status: 200 },
      );
    };
    let tick = 1000;
    const result = await runProbe(
      makeMonitor({
        id: "test-mon",
        expect: {
          status: 200,
          json: { ok: true, tags: ["edge", "d1"], checks: { database: { ok: true } } },
        },
      }),
      "fyr-monitor/1.0",
      () => {
        const current = tick;
        tick += 42;
        return current;
      },
      fakeFetch,
    );

    assert.equal(seenUa, "fyr-monitor/1.0");
    assert.equal(seenCache, "no-store");
    assert.equal(result.ok, true);
    assert.equal(result.statusCode, 200);
    assert.equal(result.latencyMs, 42);
    assert.equal(result.error, null);
  });

  it("preserves custom headers including a monitor-specific user-agent", async () => {
    let seenHeaders: Headers | null = null;
    const fakeFetch: FetchLike = async (_input, init) => {
      seenHeaders = new Headers(init?.headers);
      return new Response("ok", { status: 200 });
    };
    const result = await runProbe(
      makeMonitor({
        headers: { "user-agent": "custom-probe/2.0", "x-probe": "1" },
      }),
      "fyr-monitor/1.0",
      () => 1000,
      fakeFetch,
    );

    assert.equal(result.ok, true);
    assert.equal(seenHeaders!.get("user-agent"), "custom-probe/2.0");
    assert.equal(seenHeaders!.get("x-probe"), "1");
  });

  it("fails on unexpected HTTP status code", async () => {
    const fakeFetch: FetchLike = async () => new Response("down", { status: 503 });
    const result = await runProbe(makeMonitor(), "fyr-monitor/1.0", () => 1000, fakeFetch);
    assert.equal(result.ok, false);
    assert.equal(result.statusCode, 503);
    assert.equal(result.error, "expected HTTP 200, got 503");
  });

  it("fails when expected bodyContains marker is missing", async () => {
    const fakeFetch: FetchLike = async () => new Response("<h1>Other</h1>", { status: 200 });
    const result = await runProbe(
      makeMonitor({ expect: { status: 200, bodyContains: "Example App" } }),
      "fyr-monitor/1.0",
      () => 1000,
      fakeFetch,
    );
    assert.equal(result.ok, false);
    assert.equal(result.statusCode, 200);
    assert.match(result.error ?? "", /body marker missing/);
  });

  it("fails on malformed JSON, non-object JSON, array mismatches, and prototype keys", async () => {
    const badJson = await runProbe(
      makeMonitor({ expect: { status: 200, json: { ok: true } } }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => new Response("not-json", { status: 200 }),
    );
    assert.equal(badJson.ok, false);
    assert.match(badJson.error ?? "", /not valid JSON/);

    const arrayJson = await runProbe(
      makeMonitor({ expect: { status: 200, json: { ok: true } } }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => Response.json([1, 2, 3], { status: 200 }),
    );
    assert.equal(arrayJson.ok, false);
    assert.match(arrayJson.error ?? "", /did not match/);

    const nestedMismatch = await runProbe(
      makeMonitor({
        expect: { status: 200, json: { ok: true, checks: { database: { ok: true } } } },
      }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => Response.json({ ok: true, checks: { database: { ok: false } } }, { status: 200 }),
    );
    assert.equal(nestedMismatch.ok, false);
    assert.match(nestedMismatch.error ?? "", /did not match/);

    const arrayMismatch = await runProbe(
      makeMonitor({ expect: { status: 200, json: { tags: ["edge", "d1"] } } }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => Response.json({ tags: ["edge"] }, { status: 200 }),
    );
    assert.equal(arrayMismatch.ok, false);

    const protoKey = await runProbe(
      makeMonitor({ expect: { status: 200, json: { toString: Object.prototype.toString } } }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => Response.json({ ok: true }, { status: 200 }),
    );
    assert.equal(protoKey.ok, false);
  });

  it("enforces bounded response body size limits", async () => {
    const headerTooBig = await runProbe(
      makeMonitor({ expect: { status: 200, bodyContains: "ok" } }),
      "fyr-monitor/1.0",
      () => 1000,
      async () =>
        new Response("ok", {
          status: 200,
          headers: { "content-length": String(1024 * 1024) },
        }),
    );
    assert.equal(headerTooBig.ok, false);
    assert.match(headerTooBig.error ?? "", /size limit/);

    const streamedTooBig = await runProbe(
      makeMonitor({ expect: { status: 200, bodyContains: "ok" } }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => new Response("a".repeat(600 * 1024), { status: 200 }),
    );
    assert.equal(streamedTooBig.ok, false);
    assert.match(streamedTooBig.error ?? "", /size limit/);
  });

  it("verifies bodyContains and negative 404 expectations", async () => {
    const htmlFetch: FetchLike = async () => new Response("<h1>Example App</h1>", { status: 200 });
    const ok = await runProbe(
      makeMonitor({ expect: { status: 200, bodyContains: "Example App" } }),
      "fyr-monitor/1.0",
      () => 1000,
      htmlFetch,
    );
    assert.equal(ok.ok, true);

    const leakGuardFetch: FetchLike = async () => new Response("Not Found", { status: 404 });
    const leakOk = await runProbe(
      makeMonitor({ expect: { status: 404 } }),
      "fyr-monitor/1.0",
      () => 1000,
      leakGuardFetch,
    );
    assert.equal(leakOk.ok, true);
    assert.equal(leakOk.statusCode, 404);
  });

  it("captures Error, empty Error, invalid header, and non-Error failures without throwing", async () => {
    const result = await runProbe(
      makeMonitor(),
      "fyr-monitor/1.0",
      () => 1000,
      async () => {
        throw new Error("connection refused");
      },
    );
    assert.equal(result.ok, false);
    assert.equal(result.statusCode, null);
    assert.match(result.error ?? "", /connection refused/);

    const emptyErr = await runProbe(
      makeMonitor(),
      "fyr-monitor/1.0",
      () => 1000,
      async () => {
        throw new Error("");
      },
    );
    assert.equal(emptyErr.ok, false);
    assert.equal(emptyErr.error, "Error");

    const badHeader = await runProbe(
      makeMonitor({ headers: { "bad header": "value" } }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => new Response("ok", { status: 200 }),
    );
    assert.equal(badHeader.ok, false);
    assert.equal(badHeader.statusCode, null);

    const nonError = await runProbe(
      makeMonitor(),
      "fyr-monitor/1.0",
      () => 1000,
      async () => {
        throw "socket closed";
      },
    );
    assert.equal(nonError.ok, false);
    assert.equal(nonError.error, "socket closed");
  });

  it("uses redirect: manual by default so 3xx expectations pass and 302-to-login fails", async () => {
    const modes: (RequestInit["redirect"] | undefined)[] = [];
    const fakeFetch: FetchLike = async (_input, init) => {
      modes.push(init?.redirect);
      return new Response("", {
        status: 302,
        headers: { location: "https://auth.example.com/login" },
      });
    };

    const unexpectedRedirect = await runProbe(
      makeMonitor({ expect: { status: 200 } }),
      "fyr-monitor/1.0",
      () => 1000,
      fakeFetch,
    );
    assert.equal(unexpectedRedirect.ok, false);
    assert.equal(unexpectedRedirect.statusCode, 302);
    assert.equal(unexpectedRedirect.error, "expected HTTP 200, got 302");

    const expectedRedirect = await runProbe(
      makeMonitor({ expect: { status: 302 } }),
      "fyr-monitor/1.0",
      () => 1000,
      fakeFetch,
    );
    assert.equal(expectedRedirect.ok, true);
    assert.equal(expectedRedirect.statusCode, 302);
    assert.deepEqual(modes, ["manual", "manual"]);
  });

  it("follows redirects when opted in, stripping custom headers cross-origin and enforcing hop/target safety", async () => {
    // Same-origin hop preserves custom headers; cross-origin hop strips them and keeps them stripped
    const seen: {
      url: string;
      headers: Headers;
      signal: AbortSignal | null | undefined;
      cache: RequestInit["cache"];
    }[] = [];
    const chainFetch: FetchLike = async (input, init) => {
      const url = String(input);
      seen.push({
        url,
        headers: new Headers(init?.headers),
        signal: init?.signal,
        cache: init?.cache,
      });
      if (url === "https://example.com/start") {
        return new Response("", { status: 301, headers: { location: "/same-origin" } });
      }
      if (url === "https://example.com/same-origin") {
        return new Response("", {
          status: 302,
          headers: { location: "https://cdn.other.example/hop" },
        });
      }
      if (url === "https://cdn.other.example/hop") {
        return new Response("", {
          status: 307,
          headers: { location: "https://example.com/final" },
        });
      }
      return new Response("healthy", { status: 200 });
    };

    const chainResult = await runProbe(
      makeMonitor({
        url: "https://example.com/start",
        followRedirects: true,
        headers: { "x-api-key": "secret", "user-agent": "custom-ua/1.0" },
        expect: { status: 200, bodyContains: "healthy" },
      }),
      "fyr-monitor/1.0",
      () => 1000,
      chainFetch,
    );
    assert.equal(chainResult.ok, true);
    assert.equal(seen.length, 4);
    assert.equal(seen[0]?.headers.get("x-api-key"), "secret");
    assert.equal(seen[1]?.headers.get("x-api-key"), "secret");
    assert.equal(seen[1]?.headers.get("user-agent"), "custom-ua/1.0");
    assert.equal(seen[2]?.headers.get("x-api-key"), null);
    assert.equal(seen[2]?.headers.get("user-agent"), "fyr-monitor/1.0");
    // Bouncing back to origin after cross-origin hop must not re-attach stripped headers
    assert.equal(seen[3]?.headers.get("x-api-key"), null);
    assert.equal(seen[0]?.signal, seen[3]?.signal);
    assert.ok(seen.every((hop) => hop.cache === "no-store"));

    // Redirect without Location header stops and is checked against expect.status
    const missingLocation = await runProbe(
      makeMonitor({ followRedirects: true, expect: { status: 302 } }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => new Response("", { status: 302 }),
    );
    assert.equal(missingLocation.ok, true);
    assert.equal(missingLocation.statusCode, 302);

    // Exceeding MAX_REDIRECT_HOPS (5) fails cleanly
    let hopNum = 0;
    const loopResult = await runProbe(
      makeMonitor({ followRedirects: true }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => {
        hopNum += 1;
        return new Response("", { status: 302, headers: { location: `/hop-${hopNum}` } });
      },
    );
    assert.equal(loopResult.ok, false);
    assert.equal(loopResult.statusCode, 302);
    assert.equal(loopResult.error, "too many redirects");
    assert.equal(hopNum, 6);

    // Rejects non-http(s), credentialed, and malformed redirect targets
    const badProtocol = await runProbe(
      makeMonitor({ followRedirects: true }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => new Response("", { status: 302, headers: { location: "ftp://example.com/a" } }),
    );
    assert.equal(badProtocol.ok, false);
    assert.match(badProtocol.error ?? "", /http or https/);

    const credentialedTarget = await runProbe(
      makeMonitor({ followRedirects: true }),
      "fyr-monitor/1.0",
      () => 1000,
      async () =>
        new Response("", {
          status: 302,
          headers: { location: "https://user:pass@other.example/ok" },
        }),
    );
    assert.equal(credentialedTarget.ok, false);
    assert.match(credentialedTarget.error ?? "", /credentials/);

    const malformedLocation = await runProbe(
      makeMonitor({ followRedirects: true }),
      "fyr-monitor/1.0",
      () => 1000,
      async () => new Response("", { status: 302, headers: { location: "http://[::1" } }),
    );
    assert.equal(malformedLocation.ok, false);
    assert.match(malformedLocation.error ?? "", /invalid redirect location/);
  });
});
