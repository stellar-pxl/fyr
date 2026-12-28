import type { AlertAdapter, AlertEvent, AlertEventType, AlertRequest } from "./types.ts";

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json; charset=utf-8",
};

function toEventType(transition: AlertEvent["transition"]): AlertEventType {
  return transition === "down" ? "monitor.down" : "monitor.up";
}

function formatWebhookBody(event: AlertEvent): string {
  return JSON.stringify({
    event: toEventType(event.transition),
    occurredAt: event.occurredAt,
    previousStatus: event.previousStatus,
    monitor: event.monitor,
    ...(event.page ? { page: event.page } : {}),
    probe: event.probe,
  });
}

export const webhookAlertAdapter: AlertAdapter = {
  name: "webhook",
  formatRequests(events): readonly AlertRequest[] {
    return events.map((event) => ({
      method: "POST",
      headers: JSON_HEADERS,
      body: formatWebhookBody(event),
      eventCount: 1,
    }));
  },
};
