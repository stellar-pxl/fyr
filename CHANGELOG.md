# Changelog

All notable changes to Fyr are documented in this file.

## Unreleased

### Changed

- **Record every failed probe in daily uptime history.** Previously, failures below `failureThreshold` were skipped from `daily_stats`, allowing flaky services to display 100% uptime. Every accepted failure is now counted in daily history while `failureThreshold` continues to gate status transitions and alerts. Historical days recorded before upgrading keep their existing totals.
- **Stop labeling single red days as outages.** Single red days now display `<N> FAILED CHECK(S)` instead of `1 OUTAGE`, and non-stale unconfirmed services with no successful checks in the window keep `AWAITING CONFIRMATION`.
- **Enable `global_fetch_strictly_public` in generated Wrangler configs.** Same-zone probes now traverse Cloudflare WAF, Access, and Worker routes rather than hitting the origin directly. If your WAF or Access policies block monitor requests, exempt only a dedicated health-check path that exposes no sensitive data; do not allowlist by `userAgent`, which can be spoofed, or put secret tokens in `monitors.json`.
- **Bypass Cloudflare's cache for external probes.** Probe requests (including redirect hops) now pass `cache: "no-store"`. For targets behind Cloudflare or another CDN, continue pointing monitors at an uncached health endpoint.
- **Reduce D1 read pressure on uncached views.** Unknown/pending/overdue live pages now cache for the 15-second minimum TTL (clamped by UTC midnight) instead of `no-store`, and single-service `/badge.svg?service=<id>` requests query D1 only for that monitor.
- **Remove `Function.toString()` from the inline client script.** Client formatting helpers are now self-contained inline JS verified against SSR helpers and tested through a Wrangler dry-run bundle in Playwright.

## 1.0.0 - 2026-12-28

Initial public release.

### Added

- Serve multiple status pages, a per-page `/api/status` endpoint, and sandboxed `/badge.svg` pills (page or `?service=<id>`) from one Cloudflare Worker and one D1 database. Use custom domains or host one page on `workers.dev`.
- Emit OpenGraph and Twitter meta tags on every status page with live status and 90-day combined uptime.
- Check HTTP status, response text, or JSON on a schedule derived automatically from monitor intervals. Share checks across pages and set how many consecutive failures confirm an outage.
- Explore 90 days of uptime and latency with a keyboard, mouse, or touchscreen via one SVG + `<input type="range">` control per service. Pages ship inline CSS and JS locked to SHA-256 CSP hashes with zero runtime dependencies and zero client polling.
- Detect overdue services after two missed check intervals, preserve accuracy across overlapping ticks with atomic D1 write guards, and keep daily totals indefinitely by default (with optional [`worker.pruneHistory`](docs/monitoring.md#retention)).
- Send outage and recovery alerts to Slack, Discord, or a JSON webhook using a transactional D1 outbox with exponential-backoff retries and outage-before-recovery ordering.
- Try Fyr locally without a Cloudflare account using `pnpm dev --demo` (90 days of seeded history) or `pnpm dev` + `curl http://localhost:8787/__scheduled`, and validate bundles with `pnpm run deploy --dry-run`.
