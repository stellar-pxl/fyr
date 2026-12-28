import type { DayBucket, OverallStatus, StatusPageView } from "../status.ts";
import { FALLBACK_ICON_URL } from "./types.ts";

const PAGE_STATUS_SUMMARY: Readonly<Record<OverallStatus, string>> = {
  operational: "All Systems Operational",
  degraded: "Partial Service Degradation",
  outage: "Major Service Outage",
  unknown: "Status Unconfirmed",
};

export function safeHttpUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.username === "" &&
      parsed.password === ""
      ? url
      : null;
  } catch {
    return null;
  }
}

const ORIGIN_SENTINEL = "https://fyr.invalid";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function safeIconUrl(url: string): string {
  if (
    !url.startsWith("/") ||
    url.startsWith("//") ||
    url.startsWith("/\\") ||
    hasControlChar(url)
  ) {
    return FALLBACK_ICON_URL;
  }
  try {
    return new URL(url, ORIGIN_SENTINEL).origin === ORIGIN_SENTINEL ? url : FALLBACK_ICON_URL;
  } catch {
    return FALLBACK_ICON_URL;
  }
}

export function formatUptimePercent(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(2)}%`;
}

export function formatPageDescription(view: StatusPageView): string {
  const status = view.lastCheckedAt === null ? "Pending" : PAGE_STATUS_SUMMARY[view.overallStatus];
  if (view.combinedUptimePct !== null && view.services.length > 0) {
    const noun = view.services.length === 1 ? "service" : "services";
    return `${status} · ${formatUptimePercent(view.combinedUptimePct)} 90-day uptime across ${view.services.length} ${noun}.`;
  }
  return `${status} · Live service status and 90-day uptime history for ${view.title}.`;
}

export function formatTickReadout(day: DayBucket): string {
  const DEGRADED_CAP_THRESHOLD_PCT = 99.95;
  const DEGRADED_CAP_DISPLAY_PCT = 99.9;
  if (day.totalChecks === 0) return `${day.label} · NO DATA RECORDED`;
  const pct =
    day.uptimePct !== null
      ? day.downChecks > 0 && day.uptimePct >= DEGRADED_CAP_THRESHOLD_PCT
        ? DEGRADED_CAP_DISPLAY_PCT
        : day.uptimePct
      : null;
  const uptimePart = pct !== null ? `${pct.toFixed(1)}% UP` : "";
  const latencyPart = day.avgLatencyMs !== null ? ` · ${day.avgLatencyMs} MS` : "";
  return `${day.label} · ${uptimePart} · ${day.upChecks}/${day.totalChecks} CHECKS${latencyPart}`;
}

export function formatRelativeTime(checkedAtMs: number | null, nowMs: number): string {
  if (checkedAtMs === null || !Number.isFinite(checkedAtMs)) return "PENDING FIRST RUN";
  const elapsedSec = Math.max(0, Math.floor((nowMs - checkedAtMs) / 1000));
  if (elapsedSec < 60) return "JUST NOW";
  if (elapsedSec < 3600) return `${Math.floor(elapsedSec / 60)} MIN AGO`;
  if (elapsedSec < 86400) return `${Math.floor(elapsedSec / 3600)} HR AGO`;
  return `${Math.floor(elapsedSec / 86400)}D AGO`;
}
