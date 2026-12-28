import type { AlertConfig } from "../config.ts";
import type { MonitorStatus } from "../status.ts";

export type AlertTransitionKind = "down" | "up";
export type AlertEventType = "monitor.down" | "monitor.up";

export interface AlertPageContext {
  readonly title: string;
  readonly host?: string;
  readonly url?: string;
}

export interface AlertMonitorContext {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly group: string;
  readonly url: string;
}

export interface AlertProbeContext {
  readonly statusCode: number | null;
  readonly latencyMs: number;
  readonly error: string | null;
  readonly consecutiveFailures: number;
}

export interface AlertEvent {
  readonly transition: AlertTransitionKind;
  readonly previousStatus: MonitorStatus;
  readonly occurredAt: string;
  readonly checkedAt: number;
  readonly monitor: AlertMonitorContext;
  readonly page?: AlertPageContext;
  readonly probe: AlertProbeContext;
}

export interface AlertRequest {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly eventCount: number;
}

export interface AlertAdapter {
  readonly name: string;
  formatRequests(events: readonly AlertEvent[], alert: AlertConfig): readonly AlertRequest[];
}

export interface AlertDeliveryResult {
  readonly deliveryIds: readonly number[];
  readonly alertId: string;
  readonly adapter: string;
  readonly urlEnv: string;
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly error: string | null;
  readonly eventCount: number;
}
