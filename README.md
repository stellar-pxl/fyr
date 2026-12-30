<h1 align="center">
  <img src="docs/fyr.svg" width="192" alt="fyr">
</h1>

<p align="center">
  Monitor HTTP endpoints, publish status pages, and send outage alerts from one Cloudflare&nbsp;Worker.
</p>

<p align="center">
  <a href="https://github.com/stellar-pxl/fyr/actions/workflows/ci.yml"><img src="https://github.com/stellar-pxl/fyr/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-218739" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://status.reportbin.dev">Live demo</a> ·
  <a href="#why-fyr">Why Fyr</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#badges--api">Badges</a> ·
  <a href="#deploy">Deploy</a>
</p>

<picture>
  <source media="(max-width: 640px)" srcset="docs/screenshot-mobile.png">
  <img src="docs/screenshot.png" alt="Sample Harbor status page showing three healthy services and a past API outage on November 4">
</picture>

Define your services in [`monitors.json`](monitors.json). Fyr stores daily totals in D1 and serves each status page as a single HTML document with **zero runtime dependencies**. Visitors explore [90 days of uptime and latency](docs/monitoring.md) with zero client polling and no second request.

## Why Fyr

- **Built for Cloudflare's free tier ($0/mo).** No VPS to patch, no monthly status-page SaaS bill, and no noisy GitHub Actions commit logs. Ten monitors on a 5-minute cadence use ~5,760 D1 row writes/day (vs. 100k/day free) and 288 cron ticks/day (vs. 100k requests/day free). Each uncached page view reads up to 91 D1 rows per monitor (vs. 5M rows read/day free); edge caching on a custom domain keeps reads minimal, whereas `workers.dev` does not run Cloudflare's Cache API.
- **One config file, many status pages.** Serve multiple custom domains (or a single `workers.dev` page), `/api/status`, and live `/badge.svg` pills from one Worker and one D1 database.
- **Tiny single-request pages with strict CSP.** Inline CSS and JS are locked to SHA-256 Content-Security-Policy hashes, with one accessible `<input type="range">` + SVG chart per service and OpenGraph cards showing live status.
- **Real monitoring semantics.** Consecutive-failure thresholds avoid single-blip noise, atomic D1 batches prevent duplicate counts across overlapping cron ticks, overdue detection flags stalled probes, and a transactional D1 outbox retries alerts with outage-before-recovery ordering.

| Monitors (90-day history) | SSR render | HTML size |  Gzipped | Interactive controls |
| ------------------------: | ---------: | --------: | -------: | -------------------: |
|                         1 |     0.3 ms |  24.5 KiB |  6.4 KiB |                    2 |
|                        10 |     1.1 ms |  59.8 KiB |  8.3 KiB |                   11 |
|                        50 |     6.1 ms | 214.2 KiB | 13.1 KiB |                   51 |
|                       100 |     9.6 ms | 407.2 KiB | 19.2 KiB |                  101 |

<sub>Local SQLite medians from `pnpm bench` (excludes D1 network latency). Zero runtime dependencies and ≥95% line coverage are enforced in CI.</sub>

### Tradeoffs (what Fyr is not)

- **Single-region probes.** Cloudflare Cron Triggers run from one edge location per tick rather than multi-region consensus.
- **Automated HTTP checks only.** No manual incident editor, maintenance banner UI, or email subscriber list.
- **Shared Cloudflare fate.** If Cloudflare Workers or D1 experiences an outage, your status page is affected too.

If you need multi-region quorum checks, TCP/ICMP probes, or an incident communications portal, tools like Uptime Kuma, Better Stack, or OpenStatus are a better fit.

## Quickstart

Install Node.js 26 or newer and pnpm. You can try Fyr locally without a Cloudflare account.

```sh
git clone https://github.com/stellar-pxl/fyr.git
cd fyr
pnpm install
pnpm dev --demo
```

Open [localhost:8787](http://localhost:8787) to explore 90 days of seeded uptime and latency right away. You can also inspect [`/api/status`](http://localhost:8787/api/status) and [`/badge.svg`](http://localhost:8787/badge.svg).

### Run live probes locally

Start with an empty database using `pnpm dev`. A fresh database shows **Awaiting first check**. In a second terminal, trigger the local schedule:

```sh
curl http://localhost:8787/__scheduled
```

Refresh the page. If both sample endpoints respond as expected, you'll see **Operational**, one successful check per service, and a green mark for today. Earlier days stay blank.

If a sample endpoint fails its first check, the service stays **Pending** until the [next check](docs/monitoring.md#from-probe-to-incident). Wait five minutes before running the command again; an immediate retry skips monitors that aren't due yet.

### Monitor your own site

Replace [`monitors.json`](monitors.json) with the [personal site example](examples/personal.json). Set `pages[0].title` and `pages[0].siteUrl`, then point `monitors[0].url` at your endpoint. Restart `pnpm dev`, trigger the schedule, and refresh.

The default check expects HTTP 200 within eight seconds, every five minutes. Keep a monitor's `id` stable to preserve its history; give an unrelated endpoint a new ID.

Git tracks `monitors.json`. Keep credentials out of monitor URLs and headers, and review your changes before pushing to a public repository.

## Badges & API

Every status page exposes a live SVG badge and a CORS-enabled JSON endpoint:

```md
![Status](https://status.example.com/badge.svg)
![API Status](https://status.example.com/badge.svg?service=api)
```

- `GET /badge.svg` renders a sandboxed status pill with current state and 90-day uptime. Pass `?service=<monitor-id>` for a single service on that page.
- `GET /api/status` returns the full page state and 90-day daily buckets as JSON with `Access-Control-Allow-Origin: *`.
- `GET /` includes OpenGraph and Twitter meta tags (`og:title`, `og:description`, `og:url`) reflecting live status and combined uptime when shared in Slack, Discord, or X.

## Examples

Each file is a complete configuration. Replace the sample URLs and hostnames before deploying.

| Configuration                                      | What it shows                                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| [Personal site](examples/personal.json)            | One page on `workers.dev`, with no custom domain required                      |
| [Multiple domains](examples/multiple-domains.json) | Two pages with separate services and a shared sign-in check                    |
| [Slack alerts](examples/slack.json)                | A JSON health check every minute with Slack outage and recovery notifications  |
| [Discord alerts](examples/discord.json)            | A JSON health check every minute with Discord embed outage and recovery alerts |

A page lists the monitor groups it displays. A shared monitor runs once even if it appears on several pages. Monitors in unlisted groups can still send alerts. To preview the first page in the multiple-domain example, open [localhost:8787/?host=status.example.com](http://localhost:8787/?host=status.example.com).

For Slack or Discord, copy [`.env.example`](.env.example) to `.env` and set `SLACK_OPS_URL` or `DISCORD_OPS_URL` to your incoming webhook URL. Keep `"${SLACK_OPS_URL}"` or `"${DISCORD_OPS_URL}"` in the JSON. For a generic JSON receiver, use the `webhook` adapter and a matching secret. See the [configuration schema](monitors.schema.json) for all fields and limits.

## Deploy

Set `worker.name` and `worker.databaseName` in `monitors.json`. Check the bundle without publishing anything.

```sh
pnpm run deploy --dry-run
```

When you're ready, [sign in with Wrangler](https://developers.cloudflare.com/workers/wrangler/commands/general/#login) and deploy.

```sh
pnpm exec wrangler login
pnpm run deploy
```

For unattended deployments, set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` instead. On a new account, open **Workers & Pages** in the Cloudflare dashboard once to initialize your `workers.dev` subdomain.

Fyr runs checks, verifies alert secrets, creates or reuses the named D1 database, applies migrations, and publishes the Worker. The command prints your page URLs. Local check history stays on your machine.

One page can omit `host` to use `workers.dev`. For a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), set `host` to an unused hostname in an active Cloudflare zone. When every page has a host, Fyr disables `workers.dev`.

## Explore

- [Monitoring](docs/monitoring.md) covers failure thresholds, uptime, latency, alerts, and data retention.
- [Architecture](docs/architecture.md) explains the Worker, D1, caching, JSON API, badges, icons, and templates.
- [Contributing](CONTRIBUTING.md) covers local development, tests, and benchmarks.

[MIT license](LICENSE) · [Changelog](CHANGELOG.md) · [Report a vulnerability](SECURITY.md)
