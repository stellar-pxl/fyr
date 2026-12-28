export const CSS = `
:root {
  color-scheme: dark;
  --bg: #0e0f10;
  --chassis: #0a0b0c;
  --surface: #111214;
  --border: rgba(255, 255, 255, 0.075);
  --border-strong: rgba(255, 255, 255, 0.12);
  --dash: rgba(255, 255, 255, 0.09);
  --text: #f3f4f6;
  --muted: #858a94;
  --dim: #777c86;
  --green: #32d74b;
  --green-glow: rgba(50, 215, 75, 0.36);
  --green-bg: rgba(50, 215, 75, 0.11);
  --green-border: rgba(50, 215, 75, 0.24);
  --amber: #f59e0b;
  --amber-glow: rgba(245, 158, 11, 0.38);
  --amber-bg: rgba(245, 158, 11, 0.12);
  --amber-border: rgba(245, 158, 11, 0.28);
  --red: #ff4520;
  --red-glow: rgba(255, 69, 32, 0.45);
  --red-bg: rgba(255, 69, 32, 0.12);
  --red-border: rgba(255, 69, 32, 0.28);
  --tick-off: #26282c;
  --sans: "Inter", "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --mono: "JetBrains Mono", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
}
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
  min-height: 100vh;
  background-color: var(--bg);
  background-image: repeating-linear-gradient(
    -45deg,
    rgba(255, 255, 255, 0.018) 0px,
    rgba(255, 255, 255, 0.018) 1px,
    transparent 1px,
    transparent 11px
  );
  color: var(--text);
  font-family: var(--sans);
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  display: flex;
  justify-content: center;
  padding: 0 20px;
}
.rail {
  width: 100%;
  max-width: 780px;
  min-height: 100vh;
  border-inline: 1px dashed rgba(255, 255, 255, 0.065);
  padding: 40px 28px 48px;
  display: flex;
  flex-direction: column;
  justify-content: center;
}
.chassis {
  background: var(--chassis);
  border: 1px solid var(--border);
  border-radius: 22px;
  padding: 10px;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.65), inset 0 1px 0 rgba(255, 255, 255, 0.04);
}
.brand-link, .pill, .hero-label, .hero-meta, .axis, .latency, .service-foot, .footer {
  font-family: var(--mono);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  font-variant-numeric: tabular-nums;
}
.topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px 16px;
}
.brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
.icon-box {
  width: 36px;
  height: 36px;
  border-radius: 10px;
  background: #141618;
  border: 1px solid var(--border-strong);
  display: grid;
  place-items: center;
  padding: 6px;
  flex-shrink: 0;
}
.icon-box img { width: 100%; height: 100%; display: block; object-fit: contain; border-radius: 4px; }
.brand-title { font-size: 15px; font-weight: 560; letter-spacing: -0.01em; line-height: 1.2; text-wrap: balance; overflow-wrap: anywhere; }
.brand-link { display: inline-block; margin-top: 2px; font-size: 10.5px; color: var(--muted); text-decoration: none; border-radius: 3px; transition: color 120ms ease; }
.brand-link:hover { color: var(--text); }
.brand-link:focus-visible, .footer-brand a:focus-visible { outline: 1.5px solid rgba(255, 255, 255, 0.6); outline-offset: 2px; }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 11px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
}
.pill.up { background: var(--green-bg); border: 1px solid var(--green-border); color: var(--green); }
.pill.degraded { background: var(--amber-bg); border: 1px solid var(--amber-border); color: var(--amber); }
.pill.down { background: var(--red-bg); border: 1px solid var(--red-border); color: var(--red); }
.pill.unknown { background: rgba(255, 255, 255, 0.04); border: 1px solid var(--border-strong); color: var(--muted); }
.beacon { width: 6px; height: 6px; border-radius: 50%; background: currentColor; box-shadow: 0 0 8px currentColor; }
.panel { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 24px 24px 22px; }
.hero-label { font-size: 10.5px; letter-spacing: 0.1em; color: var(--muted); }
.hero-row {
  margin-top: 8px;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.hero-stat { font-size: 46px; font-weight: 500; letter-spacing: -0.04em; line-height: 1; font-variant-numeric: tabular-nums; color: #fff; }
.hero-meta { display: flex; align-items: center; gap: 10px; font-size: 11px; color: var(--muted); }
.hero-meta .status-up { color: var(--green); }
.hero-meta .status-degraded { color: var(--amber); }
.hero-meta .status-down { color: var(--red); }
.hero-meta .status-unknown { color: var(--muted); }
.gradients { position: absolute; }
.history { position: relative; margin-top: 20px; height: 24px; --step: calc(100% / 90); }
.history.sm { margin-top: 10px; height: 18px; }
.track { height: 100%; overflow-x: clip; }
.track svg { display: block; position: relative; width: 100%; height: 100%; overflow: visible; }
.track path { stroke-width: 6; stroke-linecap: round; stroke: var(--tick-off); }
.track .up { stroke: url(#up); filter: drop-shadow(0 0 4px var(--green-glow)); }
.track .degraded { stroke: url(#degraded); filter: drop-shadow(0 0 4px var(--amber-glow)); }
.track .down { stroke: url(#down); filter: drop-shadow(0 0 4px var(--red-glow)); }
.history input {
  position: absolute;
  inset: -6px 0;
  width: 100%;
  height: calc(100% + 12px);
  opacity: 0;
  cursor: pointer;
  appearance: none;
  touch-action: pan-y;
}
.history input::-webkit-slider-thumb { appearance: none; width: var(--step); height: 24px; }
.history input::-moz-range-thumb { width: var(--step); border: none; }
.pointer {
  position: absolute;
  inset-block: -3px;
  transform: translateX(-50%);
  width: var(--step);
  opacity: 0;
  color: var(--green);
  pointer-events: none;
  transition: left 90ms ease, opacity 120ms ease;
}
.pointer::before {
  content: "";
  position: absolute;
  top: -8px;
  left: 50%;
  transform: translateX(-50%);
  border-inline: 4px solid transparent;
  border-top: 5.5px solid;
}
.pointer.visible { opacity: 1; background: rgba(255,255,255,.12); border-radius: 2px; }
.pointer.degraded { color: var(--amber); }
.pointer.down { color: var(--red); }
.pointer.none { color: var(--muted); }
.history input:focus-visible + .pointer.visible { outline: 1.5px solid rgba(255,255,255,.72); }
.history:has(input:focus-visible + .pointer:not(.visible)) { outline: 1px solid var(--muted); outline-offset: 3px; }
.axis { margin-top: 10px; display: flex; justify-content: space-between; gap: 10px; font-size: 10.5px; color: var(--muted); }
.axis .readout { color: #d4d7de; text-align: center; }
.axis .axis-mobile { display: none; }
.divider { border: 0; border-top: 1px dashed var(--dash); margin: 22px 0; }
.services { display: flex; flex-direction: column; gap: 22px; }
.service-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.service-info { min-width: 0; }
.service-name { font-size: 14.5px; font-weight: 550; color: var(--text); line-height: 1.25; text-wrap: balance; overflow-wrap: anywhere; }
.service-desc {
  margin-top: 3px;
  font-size: 12.5px;
  color: var(--muted);
  line-height: 1.35;
  text-wrap: pretty;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.service-right { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.latency { font-size: 11px; letter-spacing: 0.06em; color: var(--muted); }
.service-foot { margin-top: 8px; display: flex; justify-content: space-between; gap: 10px; font-size: 10px; color: var(--muted); }
.service-foot .readout { color: var(--muted); }
.service-foot .readout.active { color: #d4d7de; }
.footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 13px 14px 6px;
  font-size: 10.5px;
  color: var(--muted);
}
.footer-left { display: flex; align-items: center; gap: 7px; }
.refresh-icon { flex-shrink: 0; opacity: 0.85; }
.footer-brand { color: var(--dim); }
.footer-brand a { color: var(--muted); text-decoration: none; font-weight: 500; border-radius: 3px; transition: color 120ms ease; }
.footer-brand a:hover { color: var(--text); }
@media (max-width: 640px) {
  body { padding: 0 10px; }
  .rail { padding: 20px 0 28px; border-inline: 0; }
  .panel { padding: 18px 16px; }
  .hero-stat { font-size: 36px; }
  .service-head { gap: 10px; }
  .service-desc { white-space: normal; }
  .history { --step: calc(100% / 30); }
  .track svg { width: 300%; left: -200%; }
  .axis { flex-wrap: wrap; row-gap: 4px; }
  .axis .axis-desktop { display: none; }
  .axis .axis-mobile { display: inline; }
  .axis .readout:not(:empty) { flex-basis: 100%; order: 3; }
}
@media (prefers-reduced-motion: reduce) {
  .pointer, .brand-link, .footer-brand a { transition: none; }
}
`;
