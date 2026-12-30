# How Fyr measures uptime

Fyr reports the fraction of recorded checks that passed. A check samples an endpoint at one moment, so a chart cannot tell you exactly how many minutes a service was unavailable.

## What counts as a check

The defaults are a `GET` every five minutes, an eight-second timeout, HTTP 200, and two consecutive failures to confirm an outage. Set `defaults` once or override the interval, timeout, and threshold on individual [monitors](../monitors.schema.json).
- `GET` can also require a literal `expect.bodyContains` match or a JSON object in `expect.json`. Extra object fields are allowed. Arrays must match in length and order. Body checks read at most 512 KiB.
- `HEAD` checks the status code only.
- A timeout, network error, or unmet expectation counts as a failed probe.
- Probes send `cache: "no-store"`, which bypasses Cloudflare's cache for origins not hosted on Cloudflare and sends `Cache-Control: no-cache` and `Pragma: no-cache` upstream. Deployed Workers also enable `global_fetch_strictly_public` so same-zone checks pass through Cloudflare's public edge (WAF, Access, and Worker routes) rather than reaching the origin directly. Because sites proxied through Cloudflare (including your own zone) or behind another CDN may still serve cached responses, point monitors at an uncached health endpoint.

Redirects are off by default. With `followRedirects` enabled, Fyr follows up to five hops and drops custom headers when the origin changes.

The scheduled time determines when a monitor is due. The actual probe start determines the timestamp and UTC day. An overlapping invocation cannot count the same scheduled check twice.

## From probe to incident

With the default threshold, four consecutive probes might look like this.

| Probe          | Service status | Recorded in history | Alert    |
| -------------- | -------------- | ------------------- | -------- |
| Success        | Active         | Up                  | None     |
| First failure  | Active         | Down                | None     |
| Second failure | Down           | Down                | Outage   |
| Success        | Active         | Up                  | Recovery |

The result is **2 of 4 recorded checks up**, or **50.00%**. Every accepted failure is recorded in uptime history so flaky endpoints cannot appear 100% healthy, while `failureThreshold` controls when the service badge turns **Down** and when outage alerts fire. A service that starts with a single failure stays pending until it succeeds or reaches its threshold.

After two full intervals without a new check, a previously checked service becomes **Overdue**. Its API status is `unknown` with `stale: true`. Missing checks add no samples and trigger no alerts. If a previously healthy service fails its first probe after a gap, it stays pending until a probe succeeds or the outage threshold is reached.

## Reading the page

The top badge describes the latest service states. The percentage summarizes today and the previous 89 UTC days. A service can be operational now and still show an outage last week.

The time since the last check updates while the page is open. Refresh the page to load new results.

| Page status | When it appears                                                                                           |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| Operational | Every service is up.                                                                                      |
| Degraded    | At least one service is down, and at least one is up or unknown.                                          |
| Outage      | Every service is down.                                                                                    |
| Unknown     | No service is down and at least one is unconfirmed or overdue. Before any checks, the badge says Pending. |

**Combined uptime** divides successful checks by all recorded checks across the page. A service checked every minute contributes more samples than one checked hourly. With no samples, the page shows a dash. If any check was down, rounding cannot turn the result into 100%.

**Latency** measures elapsed time from the start of the probe through the configured checks. The page average includes all recorded checks, including failed probes and timeouts. Fyr divides the total milliseconds by the number of recorded checks. The number beside a service is its most recent confirmed latency, hidden when overdue or pending.

**History** shows 90 days on desktop and the most recent 30 on narrow screens. Hover, tap, or focus a chart and use the arrow keys to inspect a day. Home and End jump to the first and last visible days.

| Daily mark | Recorded checks for one service              |
| ---------- | -------------------------------------------- |
| Green      | All passed.                                  |
| Amber      | At least one failed, but 95% or more passed. |
| Red        | Fewer than 95% passed.                       |
| Gray       | No samples.                                  |

The combined chart uses the worst recorded service color each day, even when the combined percentage is high. A day with failed checks counts as one incident day.

## Alert delivery

Fyr queues an alert in D1 when a monitor enters or leaves the down state. Slack and Discord can bundle several same-tick transitions into one message. The webhook adapter sends one JSON POST per transition with `event` set to `monitor.down` or `monitor.up`. See the [payload](../src/alerts/webhook.ts) and [event fields](../src/alerts/types.ts).

Network errors, HTTP 408, 429, and 5xx responses get up to five attempts. After a failure, the next attempt is eligible in 1, 2, 4, then 8 minutes. Delivery runs on the next eligible cron tick, even when no probes are due. A recovery waits behind a pending outage for the same monitor and alert. Receivers should tolerate duplicates if a response is lost.

When a scheduled run sees that a subscription was removed or its adapter or secret key changed, it discards pending notifications for the old subscription. This also applies when all alerts are disabled.

## Retention

Fyr keeps daily totals indefinitely by default. Set `"pruneHistory": true` inside `worker` to **permanently delete** older totals. At the top of each UTC hour, Fyr deletes up to 500 records outside the 90-day window, including records for removed monitors. Monitor state and pending alerts are unaffected.
