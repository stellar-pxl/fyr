import type { MonitorConfig } from "./config.ts";

const CRON_JITTER_TOLERANCE_MS = 15_000;

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x;
}

export function computeCronExpression(monitors: readonly MonitorConfig[]): string {
  const step = monitors.reduce((acc, monitor) => gcd(acc, monitor.intervalMinutes), 60);
  if (step === 60) return "0 * * * *";
  return step > 1 ? `*/${step} * * * *` : "* * * * *";
}

export function minimumCheckGapMs(monitor: MonitorConfig): number {
  return monitor.intervalMinutes * 60_000 - CRON_JITTER_TOLERANCE_MS;
}

export function staleAfterMs(monitor: MonitorConfig): number {
  return 2 * monitor.intervalMinutes * 60_000;
}

export function isMonitorDue(
  monitor: MonitorConfig,
  scheduledTimeMs: number,
  lastScheduledAtMs: number | null,
): boolean {
  return (
    lastScheduledAtMs === null || scheduledTimeMs - lastScheduledAtMs >= minimumCheckGapMs(monitor)
  );
}
