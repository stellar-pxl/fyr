import { resolve } from "node:path";
import type { Config } from "../src/config.ts";
import { computeCronExpression } from "../src/schedule.ts";
import { CliError, getErrorMessage, parseFlags, reportError } from "./cli.ts";
import {
  applyD1Migrations,
  buildDashboardUrl,
  bundleWorker,
  createWrangler,
  ensureD1Database,
  extractWorkersDevUrl,
  formatBundleMetrics,
  publishWorker,
  resolveAccountId,
  verifyRemoteSecrets,
} from "./cloudflare.ts";
import { stripSensitiveEnv } from "./env.ts";
import { runCommand } from "./exec.ts";
import {
  buildWranglerConfig,
  formatConfigSummary,
  loadProjectConfig,
  MONITORS_CONFIG_FILE,
  prepareAssets,
  showIcons,
  writeWranglerConfig,
} from "./prepare.ts";
import { type ResolvedAlertSecrets, resolveAlertSecrets } from "./secrets.ts";
import { formatDuration, type SummaryRow, truncateId, ui } from "./ui.ts";

export function parseDeployFlags(argv: readonly string[]) {
  const flags = parseFlags(argv, ["--dry-run", "--skip-check"]);
  return {
    dryRun: flags.has("--dry-run"),
    skipCheck: flags.has("--skip-check"),
    help: flags.has("--help"),
  };
}

export async function deploy(rootDir: string, argv: readonly string[]) {
  const { dryRun, skipCheck, help } = parseDeployFlags(argv);
  if (help) {
    ui.header("fyr · deploy", "usage");
    console.log(`
  pnpm run deploy [options]

    --dry-run      Validate, prepare assets, and bundle without deploying
    --skip-check   Skip pnpm check (lint, typecheck, tests)
    -h, --help     Show this help message
`);
    return;
  }

  const startedAt = Date.now();
  const wrangler = createWrangler(rootDir);
  ui.header("fyr · deploy", dryRun ? "dry-run" : undefined);
  ui.section("Preflight");
  const config = await loadProjectConfig(rootDir);
  ui.ok(MONITORS_CONFIG_FILE, formatConfigSummary(config));
  const secrets = await loadAlertSecrets(rootDir, config);

  try {
    if (skipCheck) ui.warn("pnpm check", "skipped (--skip-check)");
    else await runChecks(rootDir, secrets.referencedKeys);
    const accountId = await resolveAccountId(wrangler, dryRun);
    showAuthStatus(accountId);
    if (!dryRun) await verifyRemoteSecrets(wrangler, config.worker.name, secrets.missingKeys);

    ui.section("Assets & Icons");
    const { icons, wranglerPath } = await prepareAssets(rootDir, config);
    showIcons(icons);

    if (dryRun) {
      ui.section("Dry-Run Bundle");
      await writeWranglerConfig(
        wranglerPath,
        buildWranglerConfig(config, { includeRoutes: false }),
      );
      const output = await bundleWorker(wrangler, wranglerPath);
      ui.ok(config.worker.name, formatBundleMetrics(output) || "bundle valid");
      ui.summary(`Dry run passed in ${formatDuration(Date.now() - startedAt)}`, [
        ["Worker", `${config.worker.name} (no changes deployed)`],
        ...formatPageRows(config.pages),
      ]);
      return;
    }

    ui.section("Cloudflare Deploy");
    const { name, databaseName } = config.worker;
    const { uuid, created } = await ensureD1Database(wrangler, databaseName);
    ui.ok("D1 database", `${databaseName} (${truncateId(uuid)})${created ? " · created" : ""}`);
    await writeWranglerConfig(
      wranglerPath,
      buildWranglerConfig(config, { databaseId: uuid, includeRoutes: true }),
    );
    ui.ok("D1 migrations", await applyD1Migrations(wrangler, wranglerPath, "remote"));
    const output = await publishWorker(wrangler, wranglerPath, secrets.values, accountId);
    const cron = computeCronExpression(config.monitors);
    ui.ok(
      "Worker",
      [name, formatBundleMetrics(output), `cron ${cron}`].filter(Boolean).join(" · "),
    );
    ui.summary(`Deployed in ${formatDuration(Date.now() - startedAt)}`, [
      ...formatPageRows(config.pages, extractWorkersDevUrl(output)),
      ["Dashboard", buildDashboardUrl(accountId, name)],
    ]);
  } catch (error) {
    reportError("deploy", error, Object.values(secrets.values));
  }
}

function showAuthStatus(accountId: string | null) {
  if (accountId) ui.ok("cloudflare auth", `account ${truncateId(accountId)}`);
  else if (process.env.CLOUDFLARE_API_TOKEN?.trim()) {
    ui.warn("cloudflare auth", "API token set, but account ID could not be verified via whoami");
  } else ui.warn("cloudflare auth", "not logged in (allowed in --dry-run)");
}

async function loadAlertSecrets(rootDir: string, config: Config): Promise<ResolvedAlertSecrets> {
  let resolved: ResolvedAlertSecrets;
  try {
    resolved = await resolveAlertSecrets({ rootDir, alerts: config.alerts });
  } catch (error) {
    throw new CliError("alert secrets", getErrorMessage(error), { cause: error });
  }

  if (resolved.referencedKeys.length === 0) return resolved;

  const localCount = Object.keys(resolved.values).length;
  if (resolved.missingKeys.length === 0) {
    ui.ok("alert secrets", `${localCount} resolved from local env`);
  } else {
    ui.warn(
      "alert secrets",
      `${localCount} local · ${resolved.missingKeys.length} require Cloudflare verification on deploy`,
    );
  }
  return resolved;
}

async function runChecks(rootDir: string, keys: readonly string[]) {
  const startedAt = Date.now();
  const pnpm = process.env.npm_execpath;
  const useNode = pnpm && /\.[cm]?js$/i.test(pnpm);
  const result = await runCommand({
    bin: useNode ? process.execPath : "pnpm",
    args: useNode ? [pnpm, "check"] : ["check"],
    cwd: rootDir,
    env: stripSensitiveEnv(process.env, keys),
  });
  if (!result.ok) throw new CliError("checks", "pnpm check failed", result);
  ui.ok("pnpm check", formatDuration(Date.now() - startedAt));
}

export function formatPageRows(
  pages: Config["pages"],
  workersDevUrl: string | null = null,
): readonly SummaryRow[] {
  return pages.map(
    (page): SummaryRow => [
      page.title,
      page.host ? `https://${page.host}` : (workersDevUrl ?? "workers.dev (assigned on deploy)"),
    ],
  );
}

if (import.meta.main) {
  await deploy(resolve(import.meta.dirname, ".."), process.argv.slice(2)).catch((error) =>
    reportError("deploy", error),
  );
}
