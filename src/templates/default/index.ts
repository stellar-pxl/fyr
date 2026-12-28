import { html, type SafeHtml } from "../../html.ts";
import type {
  DayBucket,
  DayStatus,
  MonitorStatus,
  OverallStatus,
  ServiceView,
  StatusPageView,
} from "../../status.ts";
import { defineTemplate } from "../define.ts";
import { formatRelativeTime, formatTickReadout, formatUptimePercent } from "../helpers.ts";
import type { PageTemplate, TemplateRenderContext } from "../types.ts";
import { CLIENT_SCRIPT } from "./script.ts";
import { CSS } from "./styles.ts";

interface OverallStatusMeta {
  readonly pill: string;
  readonly banner: string;
  readonly statusClass: string;
}

interface ServiceStatusMeta {
  readonly text: string;
  readonly statusClass: string;
}

const OVERALL_META: Readonly<Record<OverallStatus, OverallStatusMeta>> = {
  operational: { pill: "Operational", banner: "ALL SYSTEMS OPERATIONAL", statusClass: "up" },
  degraded: { pill: "Degraded", banner: "PARTIAL SERVICE DEGRADATION", statusClass: "degraded" },
  outage: { pill: "Outage", banner: "MAJOR SERVICE OUTAGE", statusClass: "down" },
  unknown: { pill: "Unknown", banner: "STATUS UNCONFIRMED", statusClass: "unknown" },
};

const SERVICE_META: Readonly<Record<MonitorStatus, ServiceStatusMeta>> = {
  up: { text: "ACTIVE", statusClass: "up" },
  down: { text: "DOWN", statusClass: "down" },
  unknown: { text: "PENDING", statusClass: "unknown" },
};

// Draw all days of the same status in one path. Each day occupies ten SVG units.
function renderHistory(
  days: readonly DayBucket[],
  scope: string,
  label: string,
  small = false,
): SafeHtml {
  const paths: Record<DayStatus, string> = { up: "", degraded: "", down: "", none: "" };
  const samples = [];
  for (const [index, day] of days.entries()) {
    paths[day.status] += `M${index * 10 + 5} 3v18`;
    // Keep the numeric fields in the same order as the readout in script.ts.
    samples.push(
      day.totalChecks
        ? [day.upChecks, day.totalChecks, day.downChecks, day.uptimePct, day.avgLatencyMs]
        : null,
    );
  }
  const today = days.at(-1);
  const lines = Object.entries(paths).map(([status, path]) =>
    path ? html`<path class="${status}" d="${path}"/>` : "",
  );
  return html`
    <div class="history${small ? " sm" : ""}" data-bar="${scope}">
      <div class="track" aria-hidden="true">
        <svg viewBox="0 0 ${days.length * 10} 24" preserveAspectRatio="none">${lines}</svg>
      </div>
      <input type="range" min="1" max="${days.length}" value="${days.length}" disabled
        aria-label="${label}" aria-valuetext="${today ? formatTickReadout(today) : ""}"
        data-samples="${JSON.stringify(samples)}" data-statuses="${days.map((day) => day.status).join(" ")}" />
      <div class="pointer" aria-hidden="true"></div>
    </div>
  `;
}

function renderTopbar(
  view: StatusPageView,
  overall: OverallStatusMeta,
  context: TemplateRenderContext,
): SafeHtml {
  return html`
    <header class="topbar">
      <div class="brand">
        <div class="icon-box">
          <img src="${context.iconUrl}" alt="" width="24" height="24" />
        </div>
        <div>
          <h1 class="brand-title">${view.title}</h1>
          ${
            context.siteUrl && view.siteHost
              ? html`<a class="brand-link" href="${context.siteUrl}" target="_blank" rel="noopener noreferrer">${view.siteHost} ↗</a>`
              : ""
          }
        </div>
      </div>
      <span class="pill ${overall.statusClass}"><span class="beacon" aria-hidden="true"></span><span>${overall.pill}</span></span>
    </header>
  `;
}

function renderHero(view: StatusPageView, overall: OverallStatusMeta): SafeHtml {
  const avgLatency = view.avgLatencyMs !== null ? `AVG ${view.avgLatencyMs} MS` : "NO SAMPLES YET";
  return html`
    <div class="hero-label">90-Day Combined Uptime</div>
    <div class="hero-row">
      <div class="hero-stat">${formatUptimePercent(view.combinedUptimePct)}</div>
      <div class="hero-meta">
        <span class="status-${overall.statusClass}">${overall.banner}</span>
        <span aria-hidden="true">·</span>
        <span>${avgLatency}</span>
      </div>
    </div>
    ${renderHistory(view.heroDays, "hero", "90-day combined uptime history")}
    <div class="axis">
      <span class="axis-desktop">90 DAYS AGO</span>
      <span class="axis-mobile">30 DAYS AGO</span>
      <span class="readout" id="readout-hero"></span>
      <span>TODAY</span>
    </div>
  `;
}

function renderService(service: ServiceView): SafeHtml {
  const badge = SERVICE_META[service.status];
  const latencyText =
    !service.stale && service.lastLatencyMs !== null ? `${service.lastLatencyMs} MS` : "—";
  const scope = `svc-${service.id}`;
  return html`
    <article>
      <div class="service-head">
        <div class="service-info">
          <h2 class="service-name">${service.name}</h2>
          ${service.description ? html`<div class="service-desc">${service.description}</div>` : ""}
        </div>
        <div class="service-right">
          <span class="latency">${latencyText}</span>
          <span class="pill ${badge.statusClass}">${service.stale ? "OVERDUE" : badge.text}</span>
        </div>
      </div>
      ${renderHistory(service.days, scope, `${service.name} 90-day uptime history`, true)}
      <div class="service-foot">
        <span class="readout" id="readout-${scope}">${service.summary}</span>
        <span>${formatUptimePercent(service.uptimePct)}</span>
      </div>
    </article>
  `;
}

export const defaultTemplate: PageTemplate = defineTemplate({
  themeColor: "#0e0f10",
  css: CSS,
  script: CLIENT_SCRIPT,
  renderBody(view, context) {
    const overall =
      view.lastCheckedAt === null
        ? { pill: "Pending", banner: "AWAITING FIRST CHECK", statusClass: "unknown" }
        : OVERALL_META[view.overallStatus];
    const lastCheckedLine = `LAST CHECKED: ${formatRelativeTime(view.lastCheckedAt, view.generatedAt)} · ${view.cadenceMinutes}M CADENCE`;

    return html`  <main class="rail" data-days="${view.heroDays.map((day) => day.label).join("|")}">
    <section class="chassis">
      <svg width="0" height="0" aria-hidden="true" class="gradients">
        <defs>
          <linearGradient id="up" gradientUnits="userSpaceOnUse" x2="0" y2="24"><stop stop-color="#4ae862"/><stop offset="1" stop-color="#22c55e"/></linearGradient>
          <linearGradient id="degraded" gradientUnits="userSpaceOnUse" x2="0" y2="24"><stop stop-color="#fbbf24"/><stop offset="1" stop-color="#f59e0b"/></linearGradient>
          <linearGradient id="down" gradientUnits="userSpaceOnUse" x2="0" y2="24"><stop stop-color="#ff6b42"/><stop offset="1" stop-color="#ff3b1f"/></linearGradient>
        </defs>
      </svg>
      ${renderTopbar(view, overall, context)}
      <div class="panel">
        ${renderHero(view, overall)}
        ${
          view.services.length > 0
            ? html`<hr class="divider" /><div class="services">${view.services.map(renderService)}</div>`
            : ""
        }
      </div>
      <footer class="footer">
        <div class="footer-left">
          <svg class="refresh-icon" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.3-3.55"/><path d="M13.5 2.75v2.75h-2.75"/></svg>
          <span data-last-checked="${view.lastCheckedAt ?? ""}" data-cadence="${view.cadenceMinutes}">${lastCheckedLine}</span>
        </div>
        <div class="footer-brand">POWERED BY <a href="https://github.com/stellar-pxl/fyr" target="_blank" rel="noopener noreferrer">FYR</a></div>
      </footer>
    </section>
  </main>`;
  },
});
