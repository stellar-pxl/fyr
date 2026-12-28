# Changelog

All notable changes to Fyr are documented in this file.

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
