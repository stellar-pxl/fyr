import type { AlertAdapter, AlertEvent, AlertPageContext, AlertRequest } from "./types.ts";

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json; charset=utf-8",
};
const COLORS = {
  down: "#ef4444",
  up: "#22c55e",
  mixed: "#f59e0b",
} as const;
const MAX_BUNDLED_ITEMS = 15;
const MAX_SECTION_CHARS = 2_900;
const MAX_LABEL_LENGTH = 80;
const MAX_DETAIL_LENGTH = 160;
const CONTROL_CHARS = /\p{Cc}+/gu;

function escapeMrkdwn(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function sanitizeInline(text: string, maxLength: number): string {
  const normalized = text
    .replace(CONTROL_CHARS, " ")
    .replaceAll("`", "'")
    .replaceAll("*", "")
    .replace(/\s+/g, " ")
    .trim();
  const truncated = Array.from(normalized).slice(0, maxLength).join("");
  return escapeMrkdwn(truncated);
}

function safeSlackUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    const normalized = parsed.href.replace(/\/$/, "") === raw ? raw : parsed.href;
    return normalized.replaceAll("|", "%7C").replaceAll("<", "%3C").replaceAll(">", "%3E");
  } catch {
    return null;
  }
}

function formatPageLink(page: AlertPageContext): string {
  const label = sanitizeInline(page.title, MAX_LABEL_LENGTH);
  const href = page.url ? safeSlackUrl(page.url) : null;
  return href ? `<${href}|${label}>` : label;
}

function formatProbeDetail(event: AlertEvent): string {
  if (event.transition === "down") {
    const reason = event.probe.error
      ? sanitizeInline(event.probe.error, MAX_DETAIL_LENGTH)
      : event.probe.statusCode !== null
        ? `HTTP ${event.probe.statusCode}`
        : "probe failed";
    const count = event.probe.consecutiveFailures;
    const unit = count === 1 ? "failure" : "failures";
    return `${reason} (${count} consecutive ${unit})`;
  }
  const status = event.probe.statusCode !== null ? `HTTP ${event.probe.statusCode}` : "healthy";
  return `${status} · ${event.probe.latencyMs}ms`;
}

function formatSinglePayload(event: AlertEvent): Record<string, unknown> {
  const isDown = event.transition === "down";
  const tag = isDown ? "[DOWN]" : "[UP]";
  const verb = isDown ? "is down" : "recovered";
  const name = sanitizeInline(event.monitor.name, MAX_LABEL_LENGTH);
  const detail = formatProbeDetail(event);
  const pageSuffix = event.page ? ` (${sanitizeInline(event.page.title, MAX_LABEL_LENGTH)})` : "";
  const text = `${tag} ${name}${pageSuffix} — ${detail}`;

  const contextItems = [
    ...(event.page ? [formatPageLink(event.page)] : []),
    `group: ${sanitizeInline(event.monitor.group, MAX_LABEL_LENGTH)}`,
    event.occurredAt,
  ];

  return {
    text,
    attachments: [
      {
        color: isDown ? COLORS.down : COLORS.up,
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: `*${name}* ${verb}\n${detail}` },
          },
          {
            type: "context",
            elements: [{ type: "mrkdwn", text: contextItems.join(" · ") }],
          },
        ],
      },
    ],
  };
}

function formatBundledLines(headline: string, events: readonly AlertEvent[]): string {
  const header = `*${headline}*`;
  const lines: string[] = [];
  let charCount = header.length;
  const maxShown = Math.min(events.length, MAX_BUNDLED_ITEMS);

  for (let i = 0; i < maxShown; i++) {
    const event = events[i];
    if (!event) continue;
    const marker = event.transition === "down" ? "[DOWN]" : "[UP]";
    const name = sanitizeInline(event.monitor.name, MAX_LABEL_LENGTH);
    const detail = formatProbeDetail(event);
    const pagePart = event.page ? ` (${formatPageLink(event.page)})` : "";
    const line = `• ${marker} *${name}*${pagePart} — ${detail}`;
    const remaining = events.length - i;
    const overflowReserve = remaining > 1 ? `\n• …and ${remaining} more`.length : 0;
    if (lines.length > 0 && charCount + 1 + line.length + overflowReserve > MAX_SECTION_CHARS) {
      break;
    }
    lines.push(line);
    charCount += 1 + line.length;
  }

  const overflow = events.length - lines.length;
  if (overflow > 0) {
    lines.push(`• …and ${overflow} more`);
  }
  return `${header}\n${lines.join("\n")}`;
}

function formatBundledPayload(events: readonly AlertEvent[]): Record<string, unknown> {
  const downCount = events.filter((e) => e.transition === "down").length;
  const upCount = events.length - downCount;
  const color =
    downCount > 0 && upCount > 0 ? COLORS.mixed : downCount > 0 ? COLORS.down : COLORS.up;
  const headline =
    downCount > 0 && upCount > 0
      ? `${downCount} down, ${upCount} recovered`
      : downCount > 0
        ? `${downCount} services are down`
        : `${upCount} services recovered`;

  return {
    text: `fyr alert: ${headline}`,
    attachments: [
      {
        color,
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: formatBundledLines(headline, events) },
          },
          {
            type: "context",
            elements: [{ type: "mrkdwn", text: events[0]?.occurredAt ?? "" }],
          },
        ],
      },
    ],
  };
}

export const slackAlertAdapter: AlertAdapter = {
  name: "slack",
  formatRequests(events): readonly AlertRequest[] {
    if (events.length === 0) return [];
    const payload =
      events.length === 1 && events[0]
        ? formatSinglePayload(events[0])
        : formatBundledPayload(events);
    return [
      {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify(payload),
        eventCount: events.length,
      },
    ];
  },
};
