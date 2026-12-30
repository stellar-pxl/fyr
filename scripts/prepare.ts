import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { listAlertAdapterTypes } from "../src/alerts/index.ts";
import {
  type Config,
  D1_BINDING_NAME,
  parseConfig,
  validateConfigIntegrity,
} from "../src/config.ts";
import { computeCronExpression } from "../src/schedule.ts";
import { listTemplateNames } from "../src/templates/index.ts";
import type { WorkerManifest } from "../src/worker.ts";
import { type PreparedIcon, preparePageIcons } from "./assets.ts";
import { CliError, getErrorMessage, parseFlags, reportError } from "./cli.ts";
import { collectReferencedAlertEnvKeys } from "./secrets.ts";
import { ui } from "./ui.ts";

export const MONITORS_CONFIG_FILE = "monitors.json";
const GENERATED_DIR = ".generated";
const MANIFEST_FILE = "manifest.mjs";

export function parsePrepareFlags(argv: readonly string[]) {
  const flags = parseFlags(argv, ["--local"]);
  return { local: flags.has("--local"), help: flags.has("--help") };
}

export async function loadProjectConfig(rootDir: string): Promise<Config> {
  let config: Config;
  try {
    config = parseConfig(JSON.parse(await readFile(join(rootDir, MONITORS_CONFIG_FILE), "utf8")));
  } catch (error) {
    throw new CliError(
      MONITORS_CONFIG_FILE,
      `failed to load ${MONITORS_CONFIG_FILE}: ${getErrorMessage(error)}`,
      { cause: error },
    );
  }
  const { errors, warnings } = validateConfigIntegrity(
    config,
    listTemplateNames(),
    listAlertAdapterTypes(),
  );
  if (errors.length) throw new CliError("config check", errors.join("; "));
  for (const warning of warnings) ui.warn("config notice", warning);
  return config;
}

export function formatConfigSummary(config: Config) {
  const { pages, monitors, alerts } = config;
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  const parts = [count(pages.length, "page"), count(monitors.length, "monitor")];
  if (alerts.length) parts.push(count(alerts.length, "alert"));
  return [...parts, `cron ${computeCronExpression(monitors)}`].join(" · ");
}

export function showIcons(icons: readonly PreparedIcon[]) {
  for (const icon of icons) {
    ui.ok(icon.host ?? "workers.dev", `${icon.publicPath} (${icon.source})`);
  }
}

export async function prepareAssets(rootDir: string, config: Config) {
  const generatedDir = join(rootDir, GENERATED_DIR);
  const icons = await preparePageIcons(config.pages, rootDir, generatedDir);
  const manifest: WorkerManifest = {
    config,
    icons: Object.fromEntries(icons.map((icon) => [icon.key, icon.publicPath])),
  };
  await writeFile(
    join(generatedDir, MANIFEST_FILE),
    `export default ${JSON.stringify(manifest, null, 2)};\n`,
  );
  return { icons, wranglerPath: join(generatedDir, "wrangler.jsonc") };
}

export async function prepareProject(options: {
  readonly rootDir: string;
  readonly local: boolean;
  readonly databaseId?: string;
}) {
  const config = await loadProjectConfig(options.rootDir);
  const { icons, wranglerPath } = await prepareAssets(options.rootDir, config);
  const wrangler = buildWranglerConfig(config, {
    includeRoutes: !options.local,
    ...(options.databaseId ? { databaseId: options.databaseId } : {}),
  });
  await writeWranglerConfig(wranglerPath, wrangler);
  return { config, cron: wrangler.triggers.crons[0], icons, wranglerPath };
}

export function buildWranglerConfig(
  config: Config,
  options: { includeRoutes: boolean; databaseId?: string },
) {
  const routes = options.includeRoutes
    ? config.pages.flatMap(({ host }) => (host ? [{ pattern: host, custom_domain: true }] : []))
    : [];
  return {
    $schema: "../node_modules/wrangler/config-schema.json",
    name: config.worker.name,
    main: "../src/index.ts",
    compatibility_date: "2026-11-26",
    compatibility_flags: ["global_fetch_strictly_public"],
    workers_dev: config.pages.some((page) => page.host === undefined),
    preview_urls: false,
    assets: { directory: "./assets", run_worker_first: ["/", "/api/*", "/badge.svg"] },
    triggers: { crons: [computeCronExpression(config.monitors)] },
    d1_databases: [
      {
        binding: D1_BINDING_NAME,
        database_name: config.worker.databaseName,
        migrations_dir: "../migrations",
        ...(options.databaseId ? { database_id: options.databaseId } : {}),
      },
    ],
    ...(options.databaseId && config.alerts.length > 0
      ? { secrets: { required: collectReferencedAlertEnvKeys(config.alerts) } }
      : {}),
    ...(routes.length > 0 ? { routes } : {}),
  } as const;
}

export async function writeWranglerConfig(
  path: string,
  config: ReturnType<typeof buildWranglerConfig>,
) {
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
}

export async function prepare(rootDir: string, argv: readonly string[]) {
  const { help, local } = parsePrepareFlags(argv);
  if (help) {
    ui.header("fyr · prepare", "usage");
    console.log(`
  node scripts/prepare.ts [options]

    --local      Prepare local Wrangler config without custom_domain routes
    -h, --help   Show this help message
`);
    return;
  }
  ui.header("fyr · prepare", local ? "local" : undefined);
  const { config, icons } = await prepareProject({ rootDir, local });
  ui.ok(config.worker.name, formatConfigSummary(config));
  showIcons(icons);
}

if (import.meta.main) {
  await prepare(resolve(import.meta.dirname, ".."), process.argv.slice(2)).catch((error) =>
    reportError("prepare", error),
  );
}
