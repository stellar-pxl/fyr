export type DayStatus = "up" | "degraded" | "down" | "none";
export type OverallStatus = "operational" | "degraded" | "outage" | "unknown";
export type MonitorStatus = "up" | "down" | "unknown";

export interface DayBucket {
  readonly day: string;
  readonly label: string;
  readonly status: DayStatus;
  readonly totalChecks: number;
  readonly upChecks: number;
  readonly downChecks: number;
  readonly uptimePct: number | null;
  readonly avgLatencyMs: number | null;
}

export interface ServiceView {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly status: MonitorStatus;
  readonly stale: boolean;
  readonly uptimePct: number | null;
  readonly avgLatencyMs: number | null;
  readonly lastLatencyMs: number | null;
  readonly lastCheckedAt: number | null;
  readonly summary: string;
  readonly days: readonly DayBucket[];
}

export interface StatusPageView {
  readonly host: string | null;
  readonly title: string;
  readonly siteUrl: string | null;
  readonly siteHost: string | null;
  readonly iconUrl: string;
  readonly template: string;
  readonly cadenceMinutes: number;
  readonly overallStatus: OverallStatus;
  readonly combinedUptimePct: number | null;
  readonly avgLatencyMs: number | null;
  readonly lastCheckedAt: number | null;
  readonly nextCheckAt: number | null;
  readonly generatedAt: number;
  readonly heroDays: readonly DayBucket[];
  readonly services: readonly ServiceView[];
}

export interface MonitorTransition {
  readonly monitorId: string;
  readonly previousStatus: MonitorStatus;
  readonly status: "down" | "up";
  readonly checkedAt: number;
  readonly consecutiveFailures: number;
  readonly statusCode: number | null;
  readonly latencyMs: number;
  readonly error: string | null;
}
