import type { MonitorConfig, PageConfig } from "./config.ts";
import { type DailyStatRow, type MonitorStateRow, type PageSnapshot, utcDayKey } from "./db.ts";
import { staleAfterMs } from "./schedule.ts";
import type { DayBucket, DayStatus, OverallStatus, ServiceView, StatusPageView } from "./status.ts";

export const WINDOW_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DEGRADED_UPTIME_PCT = 99.99;
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

interface ServiceEntry {
  readonly service: ServiceView;
  readonly intervalMinutes: number;
  readonly nextCheckAt: number | null;
  readonly totalChecks: number;
  readonly upChecks: number;
  readonly latencySum: number;
}

export function historyStartDay(nowMs: number): string {
  return utcDayKey(nowMs - (WINDOW_DAYS - 1) * DAY_MS);
}

export function buildDayKeys(nowMs: number, count = WINDOW_DAYS): readonly string[] {
  const date = new Date(nowMs);
  const todayUtc = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const days: string[] = [];
  for (let offset = count - 1; offset >= 0; offset--) {
    days.push(utcDayKey(todayUtc - offset * DAY_MS));
  }
  return days;
}

function formatDayLabel(day: string): string {
  const monthIdx = Number(day.slice(5, 7)) - 1;
  const dateNum = Number(day.slice(8, 10));
  return `${MONTHS[monthIdx] ?? "???"} ${dateNum}`;
}

function roundPct(up: number, total: number): number | null {
  if (total === 0) return null;
  const rounded = Math.round((up / total) * 10_000) / 100;
  return up < total ? Math.min(MAX_DEGRADED_UPTIME_PCT, rounded) : rounded;
}

function avgMs(sum: number, total: number): number | null {
  return total === 0 ? null : Math.round(sum / total);
}

function classifyDay(total: number, up: number, down: number): DayStatus {
  if (down === 0) return "up";
  return up / total >= 0.95 ? "degraded" : "down";
}

interface DayTotals {
  readonly day: string;
  readonly label: string;
  readonly index: number;
  status: DayStatus;
  totalChecks: number;
  upChecks: number;
  downChecks: number;
  latencySumMs: number;
}

function createDayBucket(
  { day, label }: DayTotals,
  status: DayStatus,
  totalChecks: number,
  upChecks: number,
  downChecks: number,
  latencySumMs: number,
): DayBucket {
  return {
    day,
    label,
    status,
    totalChecks,
    upChecks,
    downChecks,
    uptimePct: roundPct(upChecks, totalChecks),
    avgLatencyMs: avgMs(latencySumMs, totalChecks),
  };
}

function toBucket(day: DayTotals): DayBucket {
  return createDayBucket(
    day,
    day.status,
    day.totalChecks,
    day.upChecks,
    day.downChecks,
    day.latencySumMs,
  );
}

function summarizeService(
  days: readonly DayBucket[],
  totalChecks: number,
  upChecks: number,
  state: MonitorStateRow | undefined,
  stale: boolean,
): string {
  if (totalChecks === 0) {
    if (stale) return "NO RECENT CHECKS";
    return state ? "AWAITING CONFIRMATION" : "AWAITING FIRST CHECK";
  }
  if (!stale && state && state.status !== "up" && state.status !== "down" && upChecks === 0) {
    return "AWAITING CONFIRMATION";
  }
  const incidentDays = days.filter((d) => d.status === "down" || d.status === "degraded");
  if (incidentDays.length === 0) {
    return `${totalChecks} SUCCESSFUL CHECK${totalChecks === 1 ? "" : "S"}`;
  }
  const last = incidentDays[incidentDays.length - 1];
  if (incidentDays.length === 1 && last) {
    if (last.status === "down") {
      return `${last.downChecks} FAILED CHECK${last.downChecks === 1 ? "" : "S"} · ${last.label}`;
    }
    return `1 BRIEF DEGRADATION · ${last.label}`;
  }
  return `${incidentDays.length} INCIDENT DAYS · LAST ${last?.label ?? ""}`.trim();
}

function buildServiceEntry(
  monitor: MonitorConfig,
  state: MonitorStateRow | undefined,
  rows: readonly DailyStatRow[],
  totalsByDay: ReadonlyMap<string, DayTotals>,
  emptyDays: readonly DayBucket[],
  nowMs: number,
): ServiceEntry {
  const days = emptyDays.slice();
  let totalChecks = 0;
  let upChecks = 0;
  let latencySum = 0;

  // D1 returns at most one row per monitor and UTC day, in any order.
  for (const row of rows) {
    const day = totalsByDay.get(row.day);
    if (!day || !row.total_checks) continue;
    const status = classifyDay(row.total_checks, row.up_checks, row.down_checks);
    days[day.index] = createDayBucket(
      day,
      status,
      row.total_checks,
      row.up_checks,
      row.down_checks,
      row.latency_sum_ms,
    );

    totalChecks += row.total_checks;
    upChecks += row.up_checks;
    latencySum += row.latency_sum_ms;

    // Combine the original sums, never the rounded averages displayed per service.
    day.totalChecks += row.total_checks;
    day.upChecks += row.up_checks;
    day.downChecks += row.down_checks;
    day.latencySumMs += row.latency_sum_ms;
    if (
      status === "down" ||
      day.status === "none" ||
      (day.status === "up" && status === "degraded")
    ) {
      day.status = status;
    }
  }

  const intervalMs = monitor.intervalMinutes * 60_000;
  const stale = state !== undefined && nowMs - state.last_checked_at >= staleAfterMs(monitor);
  const service: ServiceView = {
    id: monitor.id,
    name: monitor.name,
    description: monitor.description ?? null,
    status: stale || !state || state.status === "degraded" ? "unknown" : state.status,
    stale,
    uptimePct: roundPct(upChecks, totalChecks),
    avgLatencyMs: avgMs(latencySum, totalChecks),
    lastLatencyMs: state ? state.last_latency_ms : null,
    lastCheckedAt: state ? state.last_checked_at : null,
    summary: summarizeService(days, totalChecks, upChecks, state, stale),
    days,
  };
  return {
    service,
    intervalMinutes: monitor.intervalMinutes,
    nextCheckAt: state ? (state.last_scheduled_at ?? state.last_checked_at) + intervalMs : null,
    totalChecks,
    upChecks,
    latencySum,
  };
}

function resolveOverallStatus(services: readonly ServiceView[]): OverallStatus {
  if (services.length === 0) return "unknown";
  if (services.every((s) => s.status === "down")) return "outage";
  if (services.some((s) => s.status === "down")) return "degraded";
  return services.every((s) => s.status === "up") ? "operational" : "unknown";
}

function extractSiteHost(siteUrl?: string): string | null {
  if (!siteUrl) return null;
  try {
    const parsed = new URL(siteUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.host;
  } catch {
    return null;
  }
}

function resolveNextCheckAt(entries: readonly ServiceEntry[], nowMs: number): number | null {
  if (entries.length === 0 || entries.every((entry) => entry.service.lastCheckedAt === null)) {
    return null;
  }
  let earliest: number | null = null;
  for (const entry of entries) {
    const dueAt = entry.nextCheckAt ?? nowMs;
    if (earliest === null || dueAt < earliest) {
      earliest = dueAt;
    }
  }
  return earliest;
}

export function buildStatusPageView(params: {
  page: PageConfig;
  monitors: readonly MonitorConfig[];
  snapshot: PageSnapshot;
  iconUrl: string;
  nowMs: number;
  host?: string | null;
  dayKeys?: readonly string[];
  defaultIntervalMinutes?: number;
}): StatusPageView {
  const { page, monitors, snapshot, iconUrl, nowMs, defaultIntervalMinutes = 5 } = params;
  const dayKeys = params.dayKeys ?? buildDayKeys(nowMs, WINDOW_DAYS);
  const totalsByDay = new Map<string, DayTotals>();
  for (const [index, day] of dayKeys.entries()) {
    totalsByDay.set(day, {
      day,
      index,
      label: formatDayLabel(day),
      status: "none",
      totalChecks: 0,
      upChecks: 0,
      downChecks: 0,
      latencySumMs: 0,
    });
  }
  const emptyDays = Array.from(totalsByDay.values(), toBucket);
  const entries = monitors.map((monitor) =>
    buildServiceEntry(
      monitor,
      snapshot.states.get(monitor.id),
      snapshot.dailyStats.get(monitor.id) ?? [],
      totalsByDay,
      emptyDays,
      nowMs,
    ),
  );

  let combinedUp = 0;
  let combinedTotal = 0;
  let combinedLatencySum = 0;
  let lastCheckedAt: number | null = null;

  for (const entry of entries) {
    combinedTotal += entry.totalChecks;
    combinedUp += entry.upChecks;
    combinedLatencySum += entry.latencySum;
    const checked = entry.service.lastCheckedAt;
    if (checked !== null && (lastCheckedAt === null || checked > lastCheckedAt)) {
      lastCheckedAt = checked;
    }
  }

  const fastestInterval =
    entries.length > 0
      ? Math.min(...entries.map((entry) => entry.intervalMinutes))
      : defaultIntervalMinutes;
  const services = entries.map((e) => e.service);

  return {
    host: params.host !== undefined ? params.host : (page.host ?? null),
    title: page.title,
    siteUrl: page.siteUrl ?? null,
    siteHost: extractSiteHost(page.siteUrl),
    iconUrl,
    template: page.template,
    cadenceMinutes: fastestInterval,
    overallStatus: resolveOverallStatus(services),
    combinedUptimePct: roundPct(combinedUp, combinedTotal),
    avgLatencyMs: avgMs(combinedLatencySum, combinedTotal),
    lastCheckedAt,
    nextCheckAt: resolveNextCheckAt(entries, nowMs),
    generatedAt: nowMs,
    heroDays: Array.from(totalsByDay.values(), toBucket),
    services,
  };
}
