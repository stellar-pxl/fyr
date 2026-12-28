import { D1_BINDING_NAME } from "../src/config.ts";
import { CliError, getErrorMessage } from "./cli.ts";
import {
  type CommandResult,
  combineCommandOutput,
  resolveWranglerCommand,
  runCommand,
} from "./exec.ts";
import { withDeploySecrets } from "./secrets.ts";

const NETWORK_RETRIES = 2;
const NOT_AUTHENTICATED = "You are not authenticated";
const DASHBOARD = "https://dash.cloudflare.com";

type Wrangler = (args: readonly string[], retries?: number) => Promise<CommandResult>;

export function createWrangler(
  rootDir: string,
  command = resolveWranglerCommand(rootDir),
  env = process.env,
): Wrangler {
  return (args, retries = 0) =>
    runCommand({
      bin: command.bin,
      args: [...command.prefixArgs, ...args],
      cwd: rootDir,
      env,
      retries,
    });
}

export function buildDashboardUrl(accountId: string | null, workerName?: string): string {
  if (!accountId) {
    return `${DASHBOARD}/?to=/:account/workers-and-pages`;
  }
  if (workerName) {
    return `${DASHBOARD}/${accountId}/workers/services/view/${workerName}/production`;
  }
  return `${DASHBOARD}/${accountId}/workers-and-pages`;
}

export function extractAccountId(whoamiOutput: string): string | null {
  if (whoamiOutput.includes(NOT_AUTHENTICATED)) return null;
  const accountId = /\b([0-9a-f]{32})\b/i;
  for (const line of whoamiOutput.split(/\r?\n/)) {
    if (/account\s*id/i.test(line)) {
      const match = accountId.exec(line);
      if (match?.[1]) return match[1];
    }
  }
  return accountId.exec(whoamiOutput)?.[1] ?? null;
}

export async function resolveAccountId(
  wrangler: Wrangler,
  dryRun: boolean,
): Promise<string | null> {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (accountId) {
    if (!/^[0-9a-f]{32}$/i.test(accountId)) {
      throw new CliError("cloudflare auth", "CLOUDFLARE_ACCOUNT_ID must be a 32-character hex ID");
    }
    return accountId;
  }

  const result = await wrangler(["whoami"], NETWORK_RETRIES);
  const output = combineCommandOutput(result);
  const id = result.ok ? extractAccountId(output) : null;
  if (id || dryRun || process.env.CLOUDFLARE_API_TOKEN?.trim()) return id;
  if (!result.ok && !output.includes(NOT_AUTHENTICATED)) {
    throw new CliError("cloudflare auth", "wrangler whoami failed", result);
  }
  throw new CliError("cloudflare auth", "not authenticated", {
    stderr: "  Run once to authenticate:\n    pnpm exec wrangler login --device\n",
  });
}

function parseList(stdout: string, label: string, command: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new CliError(
      label,
      `unexpected non-JSON output from wrangler ${command}: ${getErrorMessage(error)}`,
      { stdout, cause: error },
    );
  }
  if (!Array.isArray(parsed)) {
    throw new CliError(label, `wrangler ${command} did not return an array`, { stdout });
  }
  return parsed;
}

function hasName(entry: unknown): entry is { name: string } {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "name" in entry &&
    typeof entry.name === "string" &&
    entry.name.trim().length > 0
  );
}

export function parseWranglerSecrets(stdout: string): string[] {
  return parseList(stdout, "alert secrets", "secret list")
    .filter(hasName)
    .map((entry) => entry.name);
}

export async function verifyRemoteSecrets(
  wrangler: Wrangler,
  workerName: string,
  missingKeys: readonly string[],
): Promise<void> {
  if (missingKeys.length === 0) return;
  const result = await wrangler(
    ["secret", "list", "--format", "json", "--name", workerName],
    NETWORK_RETRIES,
  );
  if (!result.ok) {
    throw new CliError(
      "alert secrets",
      `cannot verify ${missingKeys.join(", ")} on "${workerName}". For a new Worker, set them in .env before deploying`,
      result,
    );
  }

  const remote = new Set(parseWranglerSecrets(result.stdout));
  const missing = missingKeys.filter((key) => !remote.has(key));
  if (missing.length > 0) {
    throw new CliError("alert secrets", `missing in .env and Cloudflare: ${missing.join(", ")}`, {
      stderr: `  Add the missing secret URLs to .env or Cloudflare before deploying:\n${missing.map((key) => `    ${key}=https://...`).join("\n")}\n`,
    });
  }
}

export interface D1Database {
  readonly uuid: string;
  readonly name: string;
}

export function parseD1Databases(stdout: string): D1Database[] {
  return parseList(stdout, "D1 database", "d1 list").filter(
    (entry): entry is D1Database =>
      hasName(entry) && "uuid" in entry && typeof entry.uuid === "string",
  );
}

export function extractDatabaseId(output: string): string | undefined {
  return /"?database_id"?\s*[:=]\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i.exec(
    output,
  )?.[1];
}

export async function ensureD1Database(wrangler: Wrangler, databaseName: string) {
  async function findDatabase() {
    const result = await wrangler(["d1", "list", "--json"], NETWORK_RETRIES);
    if (!result.ok) throw new CliError("D1 database", "failed to list D1 databases", result);
    return parseD1Databases(result.stdout).find((db) => db.name === databaseName);
  }

  const existing = await findDatabase();
  if (existing) return { uuid: existing.uuid, created: false };

  const result = await wrangler(["d1", "create", databaseName]);
  if (!result.ok) throw new CliError("D1 database", `failed to create "${databaseName}"`, result);
  const uuid = extractDatabaseId(combineCommandOutput(result)) ?? (await findDatabase())?.uuid;
  if (!uuid) {
    throw new CliError("D1 database", `created "${databaseName}" but could not resolve UUID`);
  }
  return { uuid, created: true };
}

export async function applyD1Migrations(
  wrangler: Wrangler,
  configPath: string,
  target: "local" | "remote",
) {
  const result = await wrangler([
    "d1",
    "migrations",
    "apply",
    D1_BINDING_NAME,
    `--${target}`,
    "-y",
    "--config",
    configPath,
  ]);
  if (!result.ok) {
    throw new CliError("D1 migrations", `failed to apply ${target} D1 migrations`, result);
  }
  return combineCommandOutput(result).includes("No migrations to apply") ? "up to date" : "applied";
}

export async function executeLocalD1File(wrangler: Wrangler, configPath: string, sqlPath: string) {
  const result = await wrangler([
    "d1",
    "execute",
    D1_BINDING_NAME,
    "--local",
    "--file",
    sqlPath,
    "-y",
    "--config",
    configPath,
  ]);
  if (!result.ok) {
    throw new CliError("D1 demo seed", "failed to seed local D1 database", result);
  }
}

export async function bundleWorker(wrangler: Wrangler, configPath: string) {
  const result = await wrangler(["deploy", "--dry-run", "--config", configPath]);
  if (!result.ok) throw new CliError("bundle", "wrangler dry-run failed", result);
  return combineCommandOutput(result);
}

export async function publishWorker(
  wrangler: Wrangler,
  configPath: string,
  secrets: Readonly<Record<string, string>>,
  accountId: string | null,
) {
  const result = await withDeploySecrets(secrets, (args) =>
    wrangler(["deploy", "--config", configPath, ...args], NETWORK_RETRIES),
  );
  const output = combineCommandOutput(result);
  if (result.ok) return output;
  if (output.includes("code: 10063")) {
    throw new CliError("Worker", "wrangler deploy failed", {
      stderr: `  First-time Cloudflare Workers setup required for Cron Triggers:\n    1. Open ${buildDashboardUrl(accountId)} once (Cloudflare auto-creates your workers.dev subdomain)\n    2. Re-run: pnpm run deploy\n`,
    });
  }
  throw new CliError("Worker", "wrangler deploy failed", result);
}

export function extractWorkersDevUrl(output: string): string | null {
  return /https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.workers\.dev\b/i.exec(output)?.[0] ?? null;
}

export interface BundleMetrics {
  readonly gzipSize?: string;
  readonly uploadSize?: string;
  readonly startupTime?: string;
}

export function parseBundleMetrics(output: string): BundleMetrics {
  const sizeMatch = /Total Upload:[ \t]*([^\n]+)/i.exec(output);
  const startupMatch = /Worker Startup Time:[ \t]*([^\n]+)/i.exec(output);
  const uploadSize = sizeMatch?.[1]?.trim();
  const gzipSize = uploadSize
    ? /gzip:[ \t]*([\d.]+\s*[A-Za-z]+)/i.exec(uploadSize)?.[1]
    : undefined;
  const startupTime = startupMatch?.[1]?.trim();

  return {
    ...(gzipSize ? { gzipSize } : {}),
    ...(uploadSize ? { uploadSize } : {}),
    ...(startupTime ? { startupTime } : {}),
  };
}

export function formatBundleMetrics(output: string): string {
  const metrics = parseBundleMetrics(output);
  const parts: string[] = [];
  if (metrics.gzipSize) {
    parts.push(`${metrics.gzipSize} gz`);
  } else if (metrics.uploadSize) {
    parts.push(metrics.uploadSize);
  }
  if (metrics.startupTime) {
    parts.push(`${metrics.startupTime} startup`);
  }
  return parts.join(" · ");
}
