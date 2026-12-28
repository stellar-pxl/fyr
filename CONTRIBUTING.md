# Contributing

## Setup

Requires Node 26+ and `pnpm`.

```sh
pnpm install
pnpm check
```

## Development

- Run `pnpm dev` to start a local Worker with local D1 migrations applied, or `pnpm dev --demo` to seed 90 days of sample history into local D1 first.
- Run `curl http://localhost:8787/__scheduled` to execute configured monitors locally.
- Run `pnpm fix` to format with Biome, and `pnpm check` before opening a pull request.

Run `pnpm bench` to compare scheduling queries, page queries and HTML rendering for 1, 10, 50 and 100 monitors with 90 days of history. Compare medians on the same machine. Local SQLite timings exclude D1 network latency.

## Testing

`pnpm check` runs lint, type checking and two test suites. The Worker and CLI suites each enforce 95% line coverage. CLI tests use temporary projects and stand-ins for pnpm and Wrangler. They need no Cloudflare credentials.

CI also runs the browser tests in headless Chromium. To run them locally, install the browser once and rerun the install command after upgrading Playwright.

```sh
pnpm exec playwright-core install --only-shell chromium
pnpm test:browser
```

The browser tests load Worker responses directly with their security headers. They require no running server.

## Design Guardrails

The [architecture tests](test/invariants.test.ts) and [browser tests](test/client.browser.ts) cover these constraints.
- Keep the Worker free of runtime dependencies and write D1 queries in plain SQL.
- Templates must be inline-only, zero-polling, and within the gzip asset budgets (4 KiB CSS, 2 KiB JS).
- The default template must stay under 256 KiB of HTML for the 50-monitor fixture and use one control per history chart.
- Config parsing in [`src/config.ts`](src/config.ts), adapters, and [`monitors.schema.json`](monitors.schema.json) must stay in sync.
- Database changes use contiguous 4-digit SQL migrations in [`migrations/`](migrations/).

Keep pull requests focused on one change and include tests for new or modified behavior.

## Releases

Before making a repository public, review all branches, tags, and pull requests for secrets and private configuration. Check past versions of `monitors.json`, screenshots, icons, and commit metadata. Removing a file from the latest commit leaves earlier copies in Git history.

Fyr ships as a source checkout. Each GitHub release uses a `vMAJOR.MINOR.PATCH` tag matching the version in [`package.json`](package.json).
1. Open a release PR against `main`. Set the package version and move the [unreleased changes](CHANGELOG.md) under a dated version heading. Include any configuration or D1 upgrade steps.
2. Clone the candidate branch into an empty directory. Run `pnpm install --frozen-lockfile`, `pnpm check`, and the [browser tests](#testing).
3. Follow the [quickstart](README.md#quickstart) with the starter configuration and an empty local D1 database. Check that the page and `/api/status` agree after the first scheduled run. Repeat the trigger immediately and verify the counts stay the same.
4. Run `pnpm run deploy --dry-run` without Cloudflare credentials. Check that `git status --short` is empty.
5. After the PR merges and CI passes, create the tag on that merge commit. Publish a GitHub release from the tag using the matching changelog entry.

A release leaves running Workers unchanged. Operators upgrade by checking out the release and deploying with their own configuration.
