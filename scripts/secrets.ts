import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { parseAlertTargetUrl } from "../src/alerts/dispatch.ts";
import type { AlertConfig } from "../src/config.ts";
import { DOT_ENV } from "./env.ts";

export type AlertSecretSource = "env" | ".env";

export interface ResolvedAlertSecrets {
  readonly referencedKeys: readonly string[];
  readonly values: Readonly<Record<string, string>>;
  readonly missingKeys: readonly string[];
  readonly sources: Readonly<Record<string, AlertSecretSource>>;
}

export interface ResolveAlertSecretsOptions {
  readonly rootDir: string;
  readonly alerts: readonly AlertConfig[];
  readonly env?: NodeJS.ProcessEnv;
}

export function collectReferencedAlertEnvKeys(alerts: readonly AlertConfig[]): readonly string[] {
  return [...new Set(alerts.map((alert) => alert.urlEnv))];
}

async function readOptionalEnvFile(
  rootDir: string,
  filename: string,
): Promise<Readonly<Record<string, string | undefined>>> {
  try {
    const content = await readFile(join(rootDir, filename), "utf8");
    return parseEnv(content);
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw new Error(`failed to read ${filename}`, { cause: error });
  }
}

function readNonEmpty(
  map: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(map, key)) return undefined;
  const raw = map[key];
  if (typeof raw !== "string") return undefined;
  return raw.trim().length > 0 ? raw : undefined;
}

export async function resolveAlertSecrets(
  options: ResolveAlertSecretsOptions,
): Promise<ResolvedAlertSecrets> {
  const referencedKeys = collectReferencedAlertEnvKeys(options.alerts);
  if (referencedKeys.length === 0) {
    return { referencedKeys: [], values: {}, missingKeys: [], sources: {} };
  }

  const processEnv = options.env ?? process.env;
  const dotEnv = await readOptionalEnvFile(options.rootDir, DOT_ENV);

  const values: Record<string, string> = {};
  const sources: Record<string, AlertSecretSource> = {};
  const missingKeys: string[] = [];

  for (const key of referencedKeys) {
    const fromEnv = readNonEmpty(processEnv, key);
    const fromDotEnv = fromEnv === undefined ? readNonEmpty(dotEnv, key) : undefined;
    const rawValue = fromEnv ?? fromDotEnv;
    if (rawValue === undefined) {
      missingKeys.push(key);
      continue;
    }

    const source: AlertSecretSource = fromEnv !== undefined ? "env" : ".env";
    const validated = parseAlertTargetUrl(rawValue);
    if (!validated) {
      throw new Error(
        `alert secret "${key}" (from ${source}) must be a valid https:// URL without embedded credentials`,
      );
    }

    Object.defineProperty(values, key, { value: validated, enumerable: true });
    Object.defineProperty(sources, key, { value: source, enumerable: true });
  }

  return { referencedKeys, values, missingKeys, sources };
}

// Supply only referenced values, including those from the process environment.
// JSON preserves literal dollar signs in URLs and keeps secret values out of argv.
export async function withDeploySecrets<T>(
  values: ResolvedAlertSecrets["values"],
  deploy: (args: readonly string[]) => Promise<T>,
): Promise<T> {
  if (Object.keys(values).length === 0) return deploy([]);
  const dir = await mkdtemp(join(tmpdir(), "fyr-secrets-"));
  try {
    const path = join(dir, "secrets.json");
    await writeFile(path, JSON.stringify(values), { mode: 0o600, flag: "wx" });
    return await deploy(["--secrets-file", path]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
