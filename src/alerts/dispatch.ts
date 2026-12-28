import type { FetchLike } from "../checker.ts";
import { runBounded } from "../concurrency.ts";
import type { AlertConfig, Config, PageConfig } from "../config.ts";
import { claimAlerts, type Database, type PendingAlert, settleAlerts } from "../db.ts";
import { getAlertAdapter } from "./index.ts";
import type { AlertDeliveryResult, AlertEvent, AlertPageContext, AlertRequest } from "./types.ts";

export interface DispatchAlertsOptions {
  readonly config: Config;
  readonly deliveries: readonly PendingAlert[];
  readonly env: Readonly<Record<string, unknown>>;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
}

interface PendingAlertSend {
  readonly alert: AlertConfig;
  readonly targetUrl: string;
  readonly request: AlertRequest;
  readonly deliveryIds: readonly number[];
}

const DEFAULT_ALERT_TIMEOUT_MS = 5_000;
const MAX_ALERT_CONCURRENCY = 4;
const MAX_ERROR_LENGTH = 200;
const ANY_HTTP_URL = /https?:\/\/\S+/gi;
const FORBIDDEN_URL_CHARS = /[\p{Cc}\s\\]/u;

export function parseAlertTargetUrl(raw: string): string | null {
  if (raw === "" || FORBIDDEN_URL_CHARS.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    if (parsed.hostname.length === 0) return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function sanitizeAlertError(error: unknown, targetUrl: string): string {
  const raw = error instanceof Error ? error.message || error.name : String(error);
  let redacted = raw.replaceAll(targetUrl, "[REDACTED]").replace(ANY_HTTP_URL, "[REDACTED_URL]");
  try {
    const parsed = new URL(targetUrl);
    if (parsed.search.length > 1) {
      redacted = redacted.replaceAll(parsed.search, "[REDACTED]");
    }
    if (parsed.pathname.length > 1) {
      redacted = redacted.replaceAll(parsed.pathname, "[REDACTED]");
    }
    if (parsed.host.length > 0) {
      redacted = redacted.replaceAll(parsed.host, "[REDACTED_HOST]");
    }
  } catch {
    // targetUrl was already replaced verbatim above
  }
  return (redacted.replace(/\s+/g, " ").trim() || "alert delivery failed").slice(
    0,
    MAX_ERROR_LENGTH,
  );
}

function indexFirstPageByGroup(
  pages: readonly PageConfig[],
): ReadonlyMap<string, AlertPageContext> {
  const byGroup = new Map<string, AlertPageContext>();
  for (const page of pages) {
    const context: AlertPageContext = {
      title: page.title,
      ...(page.host !== undefined ? { host: page.host, url: `https://${page.host}` } : {}),
    };
    for (const group of page.groups) {
      if (!byGroup.has(group)) {
        byGroup.set(group, context);
      }
    }
  }
  return byGroup;
}

interface RoutedEvent {
  readonly alert: AlertConfig;
  readonly deliveryId: number;
  readonly event: AlertEvent;
}

function routeEvents(config: Config, deliveries: readonly PendingAlert[]) {
  const monitorById = new Map(config.monitors.map((m) => [m.id, m]));
  const alertById = new Map(config.alerts.map((alert) => [alert.id, alert]));
  const pageByGroup = indexFirstPageByGroup(config.pages);
  const events: RoutedEvent[] = [];

  for (const transition of deliveries) {
    const monitor = monitorById.get(transition.monitorId);
    const alert = alertById.get(transition.alertId);
    // Never forward pending events to a changed or removed subscription.
    if (
      !monitor ||
      !alert ||
      alert.adapter !== transition.adapter ||
      alert.urlEnv !== transition.urlEnv ||
      !alert.monitors.includes(monitor.id)
    ) {
      continue;
    }
    const page = pageByGroup.get(monitor.group);
    events.push({
      alert,
      deliveryId: transition.id,
      event: {
        transition: transition.status,
        previousStatus: transition.previousStatus,
        occurredAt: new Date(transition.checkedAt).toISOString(),
        checkedAt: transition.checkedAt,
        monitor: {
          id: monitor.id,
          name: monitor.name,
          ...(monitor.description !== undefined ? { description: monitor.description } : {}),
          group: monitor.group,
          url: monitor.url,
        },
        ...(page ? { page } : {}),
        probe: {
          statusCode: transition.statusCode,
          latencyMs: transition.latencyMs,
          error: transition.error,
          consecutiveFailures: transition.consecutiveFailures,
        },
      },
    });
  }
  return Map.groupBy(events, (item) => item.alert);
}

function failedResult(
  alert: AlertConfig,
  deliveryIds: readonly number[],
  error: string,
  statusCode: number | null = null,
): AlertDeliveryResult {
  return {
    alertId: alert.id,
    adapter: alert.adapter,
    urlEnv: alert.urlEnv,
    ok: false,
    statusCode,
    error,
    deliveryIds,
    eventCount: deliveryIds.length,
  };
}

function prepareAlertSends(
  alert: AlertConfig,
  matching: readonly RoutedEvent[],
  env: Readonly<Record<string, unknown>>,
): {
  readonly sends: readonly PendingAlertSend[];
  readonly immediateFailure?: AlertDeliveryResult;
} {
  const deliveryIds = matching.map((item) => item.deliveryId);
  const adapter = getAlertAdapter(alert.adapter);
  if (!adapter) {
    console.warn(`Alert "${alert.id}" skipped: unknown adapter "${alert.adapter}"`);
    return { sends: [], immediateFailure: failedResult(alert, deliveryIds, "unknown adapter") };
  }

  const rawSecret = Object.hasOwn(env, alert.urlEnv) ? env[alert.urlEnv] : undefined;
  if (typeof rawSecret !== "string" || rawSecret.trim() === "") {
    console.warn(`Alert "${alert.id}" skipped: secret "${alert.urlEnv}" is not set`);
    return {
      sends: [],
      immediateFailure: failedResult(alert, deliveryIds, "secret not configured"),
    };
  }

  const targetUrl = parseAlertTargetUrl(rawSecret);
  if (!targetUrl) {
    console.warn(`Alert "${alert.id}" skipped: secret "${alert.urlEnv}" is not a valid https URL`);
    return {
      sends: [],
      immediateFailure: failedResult(alert, deliveryIds, "invalid target URL"),
    };
  }

  try {
    const requests = adapter.formatRequests(
      matching.map((item) => item.event),
      alert,
    );
    // Adapters partition events in order. Slack combines them, webhooks send one each.
    let offset = 0;
    const sends = requests.map((request) => {
      const ids = deliveryIds.slice(offset, offset + request.eventCount);
      offset += request.eventCount;
      return { alert, targetUrl, request, deliveryIds: ids };
    });
    if (offset !== deliveryIds.length) throw new Error("adapter event count mismatch");
    return { sends };
  } catch (error) {
    const detail = sanitizeAlertError(error, targetUrl);
    console.warn(`Alert "${alert.id}" (${alert.adapter}) formatting failed: ${detail}`);
    return { sends: [], immediateFailure: failedResult(alert, deliveryIds, detail) };
  }
}

async function sendAlertRequest(
  send: PendingAlertSend,
  userAgent: string,
  timeoutMs: number,
  fetchImpl: FetchLike,
): Promise<AlertDeliveryResult> {
  const { alert, targetUrl, request, deliveryIds } = send;
  try {
    const headers = new Headers(request.headers);
    if (!headers.has("user-agent")) {
      headers.set("user-agent", userAgent);
    }
    const response = await fetchImpl(targetUrl, {
      method: request.method,
      headers,
      body: request.body,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel().catch(() => {});
    const isRedirect = response.status >= 300 && response.status < 400;
    if (!response.ok || isRedirect) {
      const error = isRedirect
        ? `redirect not allowed (HTTP ${response.status})`
        : `HTTP ${response.status}`;
      console.warn(
        `Alert "${alert.id}" (${alert.adapter}, ${alert.urlEnv}) delivery failed: ${error}`,
      );
      return failedResult(alert, deliveryIds, error, response.status);
    }
    return {
      alertId: alert.id,
      adapter: alert.adapter,
      urlEnv: alert.urlEnv,
      ok: true,
      statusCode: response.status,
      error: null,
      deliveryIds,
      eventCount: request.eventCount,
    };
  } catch (error) {
    const detail = sanitizeAlertError(error, targetUrl);
    console.warn(
      `Alert "${alert.id}" (${alert.adapter}, ${alert.urlEnv}) delivery failed: ${detail}`,
    );
    return failedResult(alert, deliveryIds, detail);
  }
}

export async function dispatchAlerts(
  options: DispatchAlertsOptions,
): Promise<readonly AlertDeliveryResult[]> {
  const {
    config,
    deliveries,
    env,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_ALERT_TIMEOUT_MS,
  } = options;
  const immediateFailures: AlertDeliveryResult[] = [];
  const pendingSends: PendingAlertSend[] = [];

  for (const [alert, matching] of routeEvents(config, deliveries)) {
    const prepared = prepareAlertSends(alert, matching, env);
    if (prepared.immediateFailure) immediateFailures.push(prepared.immediateFailure);
    pendingSends.push(...prepared.sends);
  }

  const delivered = await runBounded(pendingSends, MAX_ALERT_CONCURRENCY, (send) =>
    sendAlertRequest(send, config.defaults.userAgent, timeoutMs, fetchImpl),
  );
  return [...immediateFailures, ...delivered];
}

export async function deliverPendingAlerts(
  db: Database,
  options: Omit<DispatchAlertsOptions, "deliveries">,
  now: () => number,
  scheduledTime: number,
): Promise<void> {
  const deliveries = await claimAlerts(db, options.config.alerts, now(), scheduledTime);
  if (deliveries.length === 0) return;
  const results = await dispatchAlerts({ ...options, deliveries });
  const retryIds = new Set<number>();
  for (const result of results) {
    const code = result.statusCode;
    if (!result.ok && (code === null || code === 408 || code === 429 || code >= 500)) {
      for (const id of result.deliveryIds) retryIds.add(id);
    }
  }
  await settleAlerts(db, deliveries, retryIds, now());
}
