# Architecture

One Cloudflare Worker handles scheduled checks and serves every status page. Both paths use the same D1 database. Opening a page never triggers a probe.

```text
Cron tick ─► Worker ─► HTTP probes ─► D1 ─► Alert dispatcher ─► Slack, Discord, or webhook
                                      │
                                      ▼
Visitor ─► Worker ─► Cache miss ─► Page view ─► HTML, JSON, or SVG
```

## From configuration to Worker

[`scripts/prepare.ts`](../scripts/prepare.ts) validates [`monitors.json`](../monitors.json), resolves page icons, and generates the Worker manifest, static assets, and Wrangler configuration under `.generated/`. Edit the source configuration and restart `pnpm dev` or redeploy to apply changes.

[`scripts/deploy.ts`](../scripts/deploy.ts) runs checks, verifies any alert keys missing locally, provisions D1, applies [SQL migrations](../migrations), and publishes the Worker. Use `--dry-run` to validate and bundle locally. `--skip-check` skips the lint, type, and test suites.

Alert URLs stay out of the manifest. Deployment reads referenced keys from the process environment first, then `.env`, and [uploads local values with the Worker](https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code). Local development also loads `.dev.vars` for overrides. Monitor URLs and headers are ordinary configuration, so keep credentials out of them.

## Scheduled checks

[`src/schedule.ts`](../src/schedule.ts) derives a single cron schedule from the monitor intervals. On each tick, the [Worker](../src/worker.ts) reads the last scheduled times and runs up to six [HTTP probes](../src/checker.ts) concurrently.

The Worker batches completed probes for up to one second and flushes the last batch as soon as the probes finish. [`src/db.ts`](../src/db.ts) saves each monitor's state, daily totals, and queued notifications in one D1 transaction. A write guard rejects stale or overlapping results.

| Table           | Purpose                                                       |
| --------------- | ------------------------------------------------------------- |
| `monitor_state` | Latest status, failure count, scheduling and probe timestamps |
| `daily_stats`   | Per-monitor UTC daily counts and total latency                |
| `alert_outbox`  | Pending transitions, delivery attempts, and retry times       |

The [dispatcher](../src/alerts/dispatch.ts) delivers queued alerts separately from probing. See [monitoring](monitoring.md) for calculation and retry rules.

## Page requests

The hostname selects a page. Its groups select monitors in configuration order. The Worker reads their states and daily totals in batches, then [builds one view](../src/view.ts) for every response.
- `GET /` renders HTML with inline CSS and JavaScript plus OpenGraph and Twitter metadata reflecting live status. The Content Security Policy uses SHA-256 hashes for inline assets. The page makes no background requests for updates.
- `GET /api/status` returns the [same data as JSON](../src/status.ts), including the 90-day history. Public responses allow cross-origin reads and include `X-Robots-Tag: noindex`.
- `GET /badge.svg` renders a [sandboxed SVG status pill](../src/badge.ts) for the page or a single configured service (`?service=<monitor-id>`), with the same edge cache lifetime and cross-origin headers. Single-service badges query D1 only for that monitor.

Live responses can be cached at the edge until shortly after the earliest check is due, up to the fastest monitor interval. Pages with unknown overall status (before the first check or when overdue) use the 15-second minimum TTL instead of bypassing cache completely, and all TTLs still yield to UTC midnight when the history window changes. Local previews and 503 responses use `no-store`. Each uncached page view reads up to 91 D1 rows per monitor (1 state row plus up to 90 daily totals), and Cloudflare's Cache API is scoped per datacenter (a custom domain is recommended for reliable edge caching).

## Customization

**Icons.** Put `icons/status.example.com.svg` in the project root for that hostname, or use `icons/default.svg` for a hostless page. Fyr looks for SVG, PNG, ICO, then WebP before falling back to the template's `icon.svg` and finally the built-in icon.

**Templates.** Create a folder in [`src/templates/`](../src/templates), use [`defineTemplate`](../src/templates/define.ts) to render the view, and register it in the [template registry](../src/templates/index.ts). Set `template` on a page to the registered name. The template helper computes the CSP hashes.
