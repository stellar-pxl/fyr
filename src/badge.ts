import { html } from "./html.ts";
import type { OverallStatus, ServiceView, StatusPageView } from "./status.ts";
import { formatUptimePercent } from "./templates/helpers.ts";

type BadgeTone = "up" | "degraded" | "down" | "unknown";

interface BadgeStyle {
  readonly bg: string;
  readonly dot: string;
  readonly text: string;
}

const BADGE_HEIGHT = 24;
const MAX_LABEL_CHARS = 28;
const CHAR_WIDTH_PX = 6.8;
const LABEL_PAD_X = 10;
const STATUS_PAD_LEFT = 22;
const STATUS_PAD_RIGHT = 10;

const TONE_STYLES: Readonly<Record<BadgeTone, BadgeStyle>> = {
  up: { bg: "#0e1f14", dot: "#32d74b", text: "#4ae862" },
  degraded: { bg: "#21190c", dot: "#f59e0b", text: "#fbbf24" },
  down: { bg: "#24110f", dot: "#ff4520", text: "#ff6b42" },
  unknown: { bg: "#181a1e", dot: "#858a94", text: "#9ca3af" },
};

const OVERALL_BADGE: Readonly<Record<OverallStatus, { label: string; tone: BadgeTone }>> = {
  operational: { label: "OPERATIONAL", tone: "up" },
  degraded: { label: "DEGRADED", tone: "degraded" },
  outage: { label: "OUTAGE", tone: "down" },
  unknown: { label: "UNKNOWN", tone: "unknown" },
};

const CONTROL_CHARS = /\p{Cc}+/gu;

function normalizeLabel(raw: string): string {
  const collapsed = raw.replace(CONTROL_CHARS, " ").trim().replace(/\s+/g, " ");
  const chars = Array.from(collapsed);
  const truncated =
    chars.length > MAX_LABEL_CHARS ? `${chars.slice(0, MAX_LABEL_CHARS - 1).join("")}…` : collapsed;
  return truncated.toUpperCase();
}

function measureMonoText(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code >= 0x2e80 ? CHAR_WIDTH_PX * 1.6 : CHAR_WIDTH_PX;
  }
  return Math.ceil(width);
}

function resolveBadgeContent(
  view: StatusPageView,
  service?: ServiceView,
): { readonly label: string; readonly status: string; readonly tone: BadgeTone } {
  if (service) {
    const state = service.stale
      ? { label: "OVERDUE", tone: "unknown" as const }
      : service.status === "up"
        ? { label: "ACTIVE", tone: "up" as const }
        : service.status === "down"
          ? { label: "DOWN", tone: "down" as const }
          : { label: "PENDING", tone: "unknown" as const };
    const suffix = service.uptimePct !== null ? ` · ${formatUptimePercent(service.uptimePct)}` : "";
    return {
      label: normalizeLabel(service.name),
      status: `${state.label}${suffix}`,
      tone: state.tone,
    };
  }

  const state =
    view.lastCheckedAt === null
      ? { label: "PENDING", tone: "unknown" as const }
      : OVERALL_BADGE[view.overallStatus];
  const suffix =
    view.combinedUptimePct !== null ? ` · ${formatUptimePercent(view.combinedUptimePct)}` : "";
  return { label: normalizeLabel(view.title), status: `${state.label}${suffix}`, tone: state.tone };
}

export function renderStatusBadge(view: StatusPageView, service?: ServiceView): string {
  const { label, status, tone } = resolveBadgeContent(view, service);
  const style = TONE_STYLES[tone];
  const leftWidth = measureMonoText(label) + LABEL_PAD_X * 2;
  const rightWidth = measureMonoText(status) + STATUS_PAD_LEFT + STATUS_PAD_RIGHT;
  const totalWidth = leftWidth + rightWidth;
  const dotX = leftWidth + 12;
  const statusTextX = leftWidth + STATUS_PAD_LEFT;
  const accessible = `${label}: ${status}`;

  return html`<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${BADGE_HEIGHT}" viewBox="0 0 ${totalWidth} ${BADGE_HEIGHT}" role="img" aria-label="${accessible}"><title>${accessible}</title><clipPath id="r"><rect width="${totalWidth}" height="${BADGE_HEIGHT}" rx="6"/></clipPath><g clip-path="url(#r)"><rect width="${leftWidth}" height="${BADGE_HEIGHT}" fill="#111214"/><rect x="${leftWidth}" width="${rightWidth}" height="${BADGE_HEIGHT}" fill="${style.bg}"/><rect x="${leftWidth}" width="1" height="${BADGE_HEIGHT}" fill="#272a30"/></g><rect x="0.5" y="0.5" width="${totalWidth - 1}" height="${BADGE_HEIGHT - 1}" rx="5.5" fill="none" stroke="#2a2d33"/><circle cx="${dotX}" cy="12" r="5" fill="${style.dot}" fill-opacity="0.22"/><circle cx="${dotX}" cy="12" r="3" fill="${style.dot}"/><g font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="10.5" font-weight="600" letter-spacing="0.5"><text x="${LABEL_PAD_X}" y="15.5" fill="#d1d5db">${label}</text><text x="${statusTextX}" y="15.5" fill="${style.text}">${status}</text></g></svg>`
    .__html;
}
