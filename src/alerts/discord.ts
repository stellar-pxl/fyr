import type { AlertAdapter, AlertEvent, AlertPageContext, AlertRequest } from "./types.ts";

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json; charset=utf-8",
};
const ALLOWED_MENTIONS = { parse: [] } as const;
const COLORS = {
  down: 0xef4444,
  up: 0x22c55e,
  mixed: 0xf59e0b,
} as const;
const MAX_BUNDLED_ITEMS = 15;
const MAX_DESCRIPTION_CHARS = 3_500;
const MAX_LABEL_LENGTH = 80;
const MAX_DETAIL_LENGTH = 160;
const CONTROL_CHARS = /\p{Cc}+/gu;
const DISCORD_MARKDOWN = /[`*_~[\]\\|]/g;

function sanitizeInline(text: string, maxLength: number): string {
  const normalized = text
    .replace(CONTROL_CHARS, " ")
    .replace(DISCORD_MARKDOWN, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(normalized).slice(0, maxLength).join("");
}

function safeDiscordUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    const normalized = parsed.href.replace(/\/$/, "") === raw ? raw : parsed.href;
    return normalized
      .replaceAll("(", "%28")
      .replaceAll(")", "%29")
      .replaceAll("<", "%3C")
      .replaceAll(">", "%3E");
  } catch {
    return null;
  }
}

function formatPageLink(page: AlertPageContext): string {
  const label = sanitizeInline(page.title, MAX_LABEL_LENGTH);
  const href = page.url ? safeDiscordUrl(page.url) : null;
  return href ? `[${label}](${href})` : label;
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
  const pageUrl = event.page?.url ? safeDiscordUrl(event.page.url) : null;
  const footerParts = [
    ...(event.page ? [sanitizeInline(event.page.title, MAX_LABEL_LENGTH)] : []),
    `group: ${sanitizeInline(event.monitor.group, MAX_LABEL_LENGTH)}`,
  ];

  return {
    allowed_mentions: ALLOWED_MENTIONS,
    embeds: [
      {
        title: `${tag} ${name} ${verb}`,
        ...(pageUrl ? { url: pageUrl } : {}),
        description: formatProbeDetail(event),
        color: isDown ? COLORS.down : COLORS.up,
        footer: { text: footerParts.join(" · ") },
        timestamp: event.occurredAt,
      },
    ],
  };
}

function formatBundledLines(events: readonly AlertEvent[]): string {
  const lines: string[] = [];
  let charCount = 0;
  const maxShown = Math.min(events.length, MAX_BUNDLED_ITEMS);

  for (let i = 0; i < maxShown; i++) {
    const event = events[i];
    if (!event) continue;
    const marker = event.transition === "down" ? "[DOWN]" : "[UP]";
    const name = sanitizeInline(event.monitor.name, MAX_LABEL_LENGTH);
    const detail = formatProbeDetail(event);
    const pagePart = event.page ? ` (${formatPageLink(event.page)})` : "";
    const line = `• ${marker} **${name}**${pagePart} — ${detail}`;
    const remaining = events.length - i;
    const overflowReserve = remaining > 1 ? `\n• …and ${remaining} more`.length : 0;
    const separator = lines.length > 0 ? 1 : 0;
    if (
      lines.length > 0 &&
      charCount + separator + line.length + overflowReserve > MAX_DESCRIPTION_CHARS
    ) {
      break;
    }
    lines.push(line);
    charCount += separator + line.length;
  }

  const overflow = events.length - lines.length;
  if (overflow > 0) {
    lines.push(`• …and ${overflow} more`);
  }
  return lines.join("\n");
}

function formatBundledPayload(events: readonly AlertEvent[]): Record<string, unknown> {
  const downCount = events.filter((e) => e.transition === "down").length;
  const upCount = events.length - downCount;
  const color =
    downCount > 0 && upCount > 0 ? COLORS.mixed : downCount > 0 ? COLORS.down : COLORS.up;
  const title =
    downCount > 0 && upCount > 0
      ? `${downCount} down, ${upCount} recovered`
      : downCount > 0
        ? `${downCount} services are down`
        : `${upCount} services recovered`;

  return {
    allowed_mentions: ALLOWED_MENTIONS,
    embeds: [
      {
        title,
        description: formatBundledLines(events),
        color,
        ...(events[0]?.occurredAt ? { timestamp: events[0].occurredAt } : {}),
      },
    ],
  };
}

export const discordAlertAdapter: AlertAdapter = {
  name: "discord",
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
