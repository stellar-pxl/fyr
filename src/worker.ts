import { deliverPendingAlerts } from "./alerts/dispatch.ts";
import { renderStatusBadge } from "./badge.ts";
import { type FetchLike, type ProbeResult, runProbe } from "./checker.ts";
import { runBounded } from "./concurrency.ts";
import type { Config, MonitorConfig, PageConfig } from "./config.ts";
import {
  type Database,
  indexSubscriptions,
  loadLastScheduledTimes,
  loadPageSnapshot,
  pruneDailyStats,
  recordCheckResults,
} from "./db.ts";
import {
  isLocalHost,
  isPreviewHost,
  isWorkersDevHost,
  monitorsForPage,
  pageIconKey,
} from "./pages.ts";
import { isMonitorDue } from "./schedule.ts";
import type { StatusPageView } from "./status.ts";
import { getTemplate } from "./templates/index.ts";
import { FALLBACK_ICON_URL, type InlineAssetHashes, type PageTemplate } from "./templates/types.ts";
import { buildDayKeys, buildStatusPageView, historyStartDay, WINDOW_DAYS } from "./view.ts";

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface WorkerScheduledEvent {
  readonly scheduledTime: number;
}

export interface WorkerEnv {
  readonly DB: Database;
  readonly [key: string]: unknown;
}

export interface CacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface WorkerManifest {
  readonly config: Config;
  readonly icons: Readonly<Record<string, string>>;
}

export interface WorkerDependencies extends WorkerManifest {
  readonly now?: () => number;
  readonly fetchImpl?: FetchLike;
  readonly cache?: CacheLike | null;
}

export interface WorkerHandler {
  fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response>;
  scheduled(controller: WorkerScheduledEvent, env: WorkerEnv): Promise<void>;
}

interface IndexedPage {
  readonly page: PageConfig;
  readonly monitors: readonly MonitorConfig[];
  readonly monitorIds: readonly string[];
  readonly iconUrl: string;
  readonly template: PageTemplate;
}

const MIN_CACHE_TTL_SECONDS = 15;
const CACHE_CRON_BUFFER_MS = 15_000;
const MAX_PROBE_CONCURRENCY = 6;
const PROBE_BATCH_WINDOW_MS = 1_000;

const BASE_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'";
const SVG_CSP = `${BASE_CSP}; sandbox`;

type RouteKind = "html" | "api" | "badge";

export function buildHtmlCsp(hashes: InlineAssetHashes): string {
  const directives = ["default-src 'none'"];
  if (hashes.style) directives.push(`style-src ${hashes.style}`);
  if (hashes.script) directives.push(`script-src ${hashes.script}`);
  directives.push(
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  );
  return directives.join("; ");
}

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": BASE_CSP,
};

export function computeCacheTtlSeconds(view: StatusPageView, nowMs = view.generatedAt): number {
  let ttl: number;
  if (view.overallStatus === "unknown" || view.nextCheckAt === null) {
    ttl = MIN_CACHE_TTL_SECONDS;
  } else {
    const cadenceSeconds = Math.max(MIN_CACHE_TTL_SECONDS, view.cadenceMinutes * 60);
    const deadlineMs = view.nextCheckAt + CACHE_CRON_BUFFER_MS;
    const remainingSeconds = Math.ceil((deadlineMs - nowMs) / 1000);
    ttl = Math.max(MIN_CACHE_TTL_SECONDS, Math.min(cadenceSeconds, remainingSeconds));
  }
  // The rolling history changes at midnight even when no check is due.
  const midnight = new Date(view.generatedAt).setUTCHours(24, 0, 0, 0);
  return Math.max(0, Math.min(ttl, Math.floor((midnight - nowMs) / 1000)));
}

function getDefaultCache(): CacheLike | null {
  try {
    const cacheStorage = (globalThis as { caches?: { default?: CacheLike } }).caches;
    return cacheStorage?.default ?? null;
  } catch (error) {
    console.warn("Edge cache unavailable:", error);
    return null;
  }
}

function textErrorResponse(
  status: number,
  message: string,
  isHead = false,
  extra: Readonly<Record<string, string>> = {},
): Response {
  return new Response(isHead ? null : message, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex",
      ...SECURITY_HEADERS,
      ...extra,
    },
  });
}

function unavailableResponse(kind: RouteKind, isHead: boolean, isLiveHost: boolean): Response {
  const isApi = kind === "api";
  const headers = new Headers({
    "cache-control": "no-store",
    "content-type": isApi ? "application/json; charset=utf-8" : "text/plain; charset=utf-8",
    "x-robots-tag": "noindex",
    ...SECURITY_HEADERS,
    ...(kind !== "html" && isLiveHost ? { "access-control-allow-origin": "*" } : {}),
  });
  const body = isHead
    ? null
    : isApi
      ? JSON.stringify({ error: "Service temporarily unavailable" })
      : "Service temporarily unavailable";
  return new Response(body, { status: 503, headers });
}

function toHeadResponse(response: Response, ctx: WorkerExecutionContext): Response {
  if (response.body) {
    ctx.waitUntil(response.body.cancel().catch(() => {}));
  }
  return new Response(null, { status: response.status, headers: response.headers });
}

function putInCache(
  cache: CacheLike,
  cacheKey: Request,
  response: Response,
  ctx: WorkerExecutionContext,
): void {
  ctx.waitUntil(
    cache.put(cacheKey, response).catch((error) => {
      console.warn("Edge cache write failed:", error);
    }),
  );
}

async function loadPageView(
  entry: IndexedPage,
  resolvedHost: string | null,
  defaultIntervalMinutes: number,
  now: () => number,
  db: Database,
  serviceMonitor?: MonitorConfig,
): Promise<StatusPageView> {
  const nowMs = now();
  const dayKeys = buildDayKeys(nowMs, WINDOW_DAYS);
  const monitors = serviceMonitor ? [serviceMonitor] : entry.monitors;
  const monitorIds = serviceMonitor ? [serviceMonitor.id] : entry.monitorIds;
  const snapshot = await loadPageSnapshot(db, monitorIds, dayKeys[0] ?? "");
  return buildStatusPageView({
    page: entry.page,
    host: resolvedHost,
    monitors,
    snapshot,
    iconUrl: entry.iconUrl,
    nowMs,
    dayKeys,
    defaultIntervalMinutes,
  });
}

interface BuildPageResponseOptions {
  readonly view: StatusPageView;
  readonly template: PageTemplate;
  readonly kind: RouteKind;
  readonly serviceId: string | null;
  readonly isLiveHost: boolean;
  readonly cacheTtlSeconds: number;
  readonly omitBody: boolean;
  readonly assetHashes: InlineAssetHashes | null;
}

const ROUTE_CONTENT_TYPES: Readonly<Record<RouteKind, string>> = {
  html: "text/html; charset=utf-8",
  api: "application/json; charset=utf-8",
  badge: "image/svg+xml; charset=utf-8",
};

function buildPageResponse(options: BuildPageResponseOptions): Response {
  const { view, template, kind, serviceId, isLiveHost, cacheTtlSeconds, omitBody, assetHashes } =
    options;
  const isPublicData = kind !== "html";
  const robotsTag = !isLiveHost ? "noindex, nofollow" : isPublicData ? "noindex" : null;
  const csp = kind === "badge" ? SVG_CSP : assetHashes ? buildHtmlCsp(assetHashes) : null;
  const headers = new Headers({
    "cache-control":
      isLiveHost && cacheTtlSeconds > 0
        ? `public, max-age=0, s-maxage=${cacheTtlSeconds}`
        : "no-store",
    "content-type": ROUTE_CONTENT_TYPES[kind],
    ...SECURITY_HEADERS,
    ...(isPublicData && isLiveHost ? { "access-control-allow-origin": "*" } : {}),
    ...(robotsTag ? { "x-robots-tag": robotsTag } : {}),
    ...(csp ? { "content-security-policy": csp } : {}),
  });
  let body: string | null = null;
  if (!omitBody) {
    if (kind === "api") body = JSON.stringify(view);
    else if (kind === "badge") {
      const service =
        serviceId !== null ? view.services.find((s) => s.id === serviceId) : undefined;
      body = renderStatusBadge(view, service);
    } else body = template.render(view);
  }
  return new Response(body, { status: 200, headers });
}

interface PageIndex {
  readonly byHost: ReadonlyMap<string, IndexedPage>;
  readonly workersDevPage: IndexedPage | null;
  readonly defaultPage: IndexedPage | null;
}

function indexPages(config: Config, icons: Readonly<Record<string, string>>): PageIndex {
  const byHost = new Map<string, IndexedPage>();
  let workersDevPage: IndexedPage | null = null;
  let defaultPage: IndexedPage | null = null;
  for (const page of config.pages) {
    const monitors = monitorsForPage(config, page);
    const indexed: IndexedPage = {
      page,
      monitors,
      monitorIds: monitors.map((m) => m.id),
      iconUrl: icons[pageIconKey(page)] ?? FALLBACK_ICON_URL,
      template: getTemplate(page.template),
    };
    if (page.host !== undefined) {
      byHost.set(page.host, indexed);
    } else {
      workersDevPage = indexed;
    }
    defaultPage ??= indexed;
  }
  return { byHost, workersDevPage, defaultPage };
}

interface ResolvedPage {
  readonly entry: IndexedPage;
  readonly isLiveHost: boolean;
}

export function createWorker(deps: WorkerDependencies): WorkerHandler {
  const { config, icons, now = Date.now, fetchImpl = fetch } = deps;
  const { byHost: pagesByHost, workersDevPage, defaultPage } = indexPages(config, icons);
  const allMonitorIds = config.monitors.map((m) => m.id);
  const subscriptions = indexSubscriptions(config.alerts);
  const resolveCache = (): CacheLike | null =>
    deps.cache !== undefined ? deps.cache : getDefaultCache();

  function resolvePage(hostname: string, previewHost: string | null): ResolvedPage | null {
    const exact = pagesByHost.get(hostname);
    if (exact) {
      return { entry: exact, isLiveHost: !isPreviewHost(hostname) };
    }
    if (isLocalHost(hostname) && previewHost) {
      const target = pagesByHost.get(previewHost.toLowerCase());
      return target ? { entry: target, isLiveHost: false } : null;
    }
    if (!isPreviewHost(hostname)) return null;
    if (workersDevPage) {
      return { entry: workersDevPage, isLiveHost: isWorkersDevHost(hostname) };
    }
    return defaultPage ? { entry: defaultPage, isLiveHost: false } : null;
  }

  async function handleFetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContext,
  ): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return textErrorResponse(405, "Method Not Allowed", false, { allow: "GET, HEAD" });
    }

    const isHead = request.method === "HEAD";
    const url = new URL(request.url);
    const kind: RouteKind | null =
      url.pathname === "/"
        ? "html"
        : url.pathname === "/api/status"
          ? "api"
          : url.pathname === "/badge.svg"
            ? "badge"
            : null;
    if (!kind) {
      return textErrorResponse(404, "Not Found", isHead);
    }

    const hostname = url.hostname.toLowerCase();
    const resolved = resolvePage(hostname, url.searchParams.get("host"));
    if (!resolved) return textErrorResponse(404, "Unknown status host", isHead);

    const { entry, isLiveHost } = resolved;
    const serviceId = kind === "badge" ? url.searchParams.get("service") : null;
    const serviceMonitor =
      serviceId !== null ? entry.monitors.find((monitor) => monitor.id === serviceId) : undefined;
    if (serviceId !== null && !serviceMonitor) {
      return textErrorResponse(404, "Unknown service", isHead);
    }

    const canonicalHost = entry.page.host ?? hostname;
    const resolvedHost = entry.page.host ?? (isLiveHost ? hostname : null);
    const cache = isLiveHost ? resolveCache() : null;
    const cacheQuery = serviceId !== null ? `?service=${encodeURIComponent(serviceId)}` : "";
    const cacheKey = new Request(`https://${canonicalHost}${url.pathname}${cacheQuery}`, {
      method: "GET",
    });
    if (cache) {
      try {
        const cached = await cache.match(cacheKey);
        if (cached) return isHead ? toHeadResponse(cached, ctx) : cached;
      } catch (error) {
        console.warn("Edge cache lookup failed; falling back to origin render:", error);
      }
    }

    let view: StatusPageView;
    let assetHashes: InlineAssetHashes | null = null;
    try {
      if (kind !== "html") {
        view = await loadPageView(
          entry,
          resolvedHost,
          config.defaults.intervalMinutes,
          now,
          env.DB,
          serviceMonitor,
        );
      } else {
        [view, assetHashes] = await Promise.all([
          loadPageView(entry, resolvedHost, config.defaults.intervalMinutes, now, env.DB),
          entry.template.getInlineAssetHashes(),
        ]);
      }
    } catch (error) {
      console.error("Failed to load status page data:", error);
      return unavailableResponse(kind, isHead, isLiveHost);
    }

    const cacheTtlSeconds = computeCacheTtlSeconds(view, now());
    const shouldCache = cache !== null && cacheTtlSeconds > 0;
    const response = buildPageResponse({
      view,
      template: entry.template,
      kind,
      serviceId,
      isLiveHost,
      cacheTtlSeconds,
      omitBody: isHead && !shouldCache,
      assetHashes,
    });
    if (isHead) {
      if (shouldCache) {
        const headResponse = new Response(null, {
          status: response.status,
          headers: response.headers,
        });
        putInCache(cache, cacheKey, response, ctx);
        return headResponse;
      }
      return response;
    }

    if (shouldCache) {
      putInCache(cache, cacheKey, response.clone(), ctx);
    }
    return response;
  }

  async function checkMonitors(
    db: Database,
    monitors: readonly MonitorConfig[],
    scheduledTime: number,
  ): Promise<void> {
    // Coalesce quick responses, but don't hold them until the slowest probe finishes.
    let pending: ProbeResult[] = [];
    let deadline = Infinity;
    let timer: ReturnType<typeof setTimeout>;
    let writes = Promise.resolve();
    let writeError: unknown;
    function flush() {
      clearTimeout(timer);
      if (!pending.length) return;
      const results = pending;
      pending = [];
      deadline = Infinity;
      // Serialize D1 writes while the probe pool continues. Report failures after draining it.
      writes = writes
        .then(() => recordCheckResults(db, monitors, results, { scheduledTime, subscriptions }))
        .catch((error) => {
          writeError ??= error;
        });
    }

    try {
      await runBounded(monitors, MAX_PROBE_CONCURRENCY, async (monitor) => {
        const result = await runProbe(monitor, config.defaults.userAgent, now, fetchImpl);
        pending.push(result);
        const time = now();
        const flushBy = time + PROBE_BATCH_WINDOW_MS;
        // A delayed invocation may already be close to the next eligible tick.
        if (time >= deadline || isMonitorDue(monitor, flushBy, scheduledTime)) {
          flush();
        } else if (pending.length === 1) {
          deadline = flushBy;
          timer = setTimeout(flush, PROBE_BATCH_WINDOW_MS);
        }
      });
    } finally {
      flush();
      await writes;
    }
    if (writeError) throw writeError;
  }

  async function handleScheduled(controller: WorkerScheduledEvent, env: WorkerEnv): Promise<void> {
    const lastScheduled = await loadLastScheduledTimes(env.DB, allMonitorIds);
    const { scheduledTime } = controller;
    const dueMonitors = config.monitors.filter((monitor) =>
      isMonitorDue(monitor, scheduledTime, lastScheduled.get(monitor.id) ?? null),
    );

    try {
      if (dueMonitors.length > 0) {
        await checkMonitors(env.DB, dueMonitors, scheduledTime);
      }
    } finally {
      // Retry older alerts even on idle ticks and deliver any successfully committed batches.
      try {
        await deliverPendingAlerts(env.DB, { config, env, fetchImpl }, now, scheduledTime);
      } catch (error) {
        console.error("Failed to dispatch alerts:", error);
      }
    }

    // Every supported cron schedule includes the top of the hour.
    if (config.worker.pruneHistory && new Date(scheduledTime).getUTCMinutes() === 0) {
      await pruneDailyStats(env.DB, historyStartDay(scheduledTime));
    }
  }

  return { fetch: handleFetch, scheduled: handleScheduled };
}
