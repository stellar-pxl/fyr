import type { ExpectConfig, MonitorConfig } from "./config.ts";

export interface ProbeResult {
  readonly monitorId: string;
  readonly checkedAt: number;
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly latencyMs: number;
  readonly error: string | null;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_PROBE_BODY_BYTES = 512 * 1024;
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchesJsonValue(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((item, index) => matchesJsonValue(actual[index], item));
  }
  if (isPlainRecord(expected)) {
    if (!isPlainRecord(actual)) return false;
    for (const [key, expectedVal] of Object.entries(expected)) {
      if (!Object.hasOwn(actual, key)) return false;
      if (!matchesJsonValue(actual[key], expectedVal)) return false;
    }
    return true;
  }
  return actual === expected || (Number.isNaN(actual) && Number.isNaN(expected));
}

async function cancelBodyQuietly(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await cancelBodyQuietly(response);
    return { ok: false, error: "response body exceeded size limit" };
  }

  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      return { ok: false, error: "response body exceeded size limit" };
    }
    return { ok: true, text };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: "response body exceeded size limit" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(combined) };
}

async function evaluateBody(response: Response, expect: ExpectConfig): Promise<string | null> {
  if (expect.bodyContains === undefined && expect.json === undefined) {
    await cancelBodyQuietly(response);
    return null;
  }

  const body = await readBoundedText(response, MAX_PROBE_BODY_BYTES);
  if (!body.ok) return body.error;

  if (expect.bodyContains !== undefined && !body.text.includes(expect.bodyContains)) {
    return "expected response body marker missing";
  }

  if (expect.json !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return "response body is not valid JSON";
    }
    if (!matchesJsonValue(parsed, expect.json)) {
      return "response JSON did not match expected fields";
    }
  }
  return null;
}

function formatProbeError(err: unknown): string {
  const raw = err instanceof Error ? err.message || err.name : String(err);
  return (raw.trim() || "probe failed").slice(0, 200);
}

function validateRedirectTarget(
  location: string,
  baseUrl: URL,
): { ok: true; url: URL } | { ok: false; error: string } {
  let nextUrl: URL;
  try {
    nextUrl = new URL(location, baseUrl);
  } catch {
    return { ok: false, error: "invalid redirect location" };
  }
  if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
    return { ok: false, error: "redirect target must use http or https" };
  }
  if (nextUrl.username !== "" || nextUrl.password !== "") {
    return { ok: false, error: "redirect target must not contain credentials" };
  }
  return { ok: true, url: nextUrl };
}

async function fetchWithRedirects(
  monitor: MonitorConfig,
  userAgent: string,
  signal: AbortSignal,
  fetchImpl: FetchLike,
): Promise<{ ok: true; response: Response } | { ok: false; statusCode: number; error: string }> {
  let currentUrl = new URL(monitor.url);
  let currentHeaders = new Headers(monitor.headers);
  if (!currentHeaders.has("user-agent")) {
    currentHeaders.set("user-agent", userAgent);
  }

  for (let hops = 0; ; hops += 1) {
    const response = await fetchImpl(currentUrl.href, {
      method: monitor.method,
      headers: currentHeaders,
      redirect: "manual",
      cache: "no-store",
      signal,
    });

    if (!monitor.followRedirects || !REDIRECT_STATUSES.has(response.status)) {
      return { ok: true, response };
    }

    const location = response.headers.get("location");
    if (!location) {
      return { ok: true, response };
    }

    await cancelBodyQuietly(response);
    if (hops >= MAX_REDIRECT_HOPS) {
      return { ok: false, statusCode: response.status, error: "too many redirects" };
    }

    const validated = validateRedirectTarget(location, currentUrl);
    if (!validated.ok) {
      return { ok: false, statusCode: response.status, error: validated.error };
    }

    if (validated.url.origin !== currentUrl.origin) {
      currentHeaders = new Headers({ "user-agent": userAgent });
    }
    currentUrl = validated.url;
  }
}

export async function runProbe(
  monitor: MonitorConfig,
  userAgent: string,
  now: () => number = Date.now,
  fetchImpl: FetchLike = fetch,
): Promise<ProbeResult> {
  const startedAt = now();
  const makeResult = (
    statusCode: number | null,
    latencyMs: number,
    error: string | null,
  ): ProbeResult => ({
    monitorId: monitor.id,
    checkedAt: startedAt,
    ok: error === null,
    statusCode,
    latencyMs,
    error,
  });

  try {
    const signal = AbortSignal.timeout(monitor.timeoutMs);
    const fetched = await fetchWithRedirects(monitor, userAgent, signal, fetchImpl);
    if (!fetched.ok) {
      const latencyMs = Math.max(0, Math.round(now() - startedAt));
      return makeResult(fetched.statusCode, latencyMs, fetched.error);
    }

    const { response } = fetched;
    const statusCode = response.status;

    if (statusCode !== monitor.expect.status) {
      await cancelBodyQuietly(response);
      const latencyMs = Math.max(0, Math.round(now() - startedAt));
      return makeResult(
        statusCode,
        latencyMs,
        `expected HTTP ${monitor.expect.status}, got ${statusCode}`,
      );
    }

    const bodyError = await evaluateBody(response, monitor.expect);
    const latencyMs = Math.max(0, Math.round(now() - startedAt));
    return makeResult(statusCode, latencyMs, bodyError);
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(now() - startedAt));
    return makeResult(null, latencyMs, formatProbeError(err));
  }
}
