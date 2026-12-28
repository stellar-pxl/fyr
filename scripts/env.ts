export const DOT_ENV = ".env";

const CLOUDFLARE_SECRET_ENV_KEYS: ReadonlySet<string> = new Set([
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_API_KEY",
  "CF_API_TOKEN",
  "CF_API_KEY",
  "CLOUDFLARE_ACCESS_CLIENT_SECRET",
  "WRANGLER_CF_AUTHORIZATION_TOKEN",
  "WRANGLER_BASIN_SQL_AUTH_TOKEN",
]);

const CLOUDFLARE_CREDENTIAL_ENV_KEYS: ReadonlySet<string> = new Set([
  ...CLOUDFLARE_SECRET_ENV_KEYS,
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_EMAIL",
  "CF_EMAIL",
  "CF_ACCOUNT_ID",
  "CLOUDFLARE_ACCESS_CLIENT_ID",
]);

function normalizeEnvKey(key: string): string {
  return process.platform === "win32" ? key.toUpperCase() : key;
}

export function stripSensitiveEnv(
  env: NodeJS.ProcessEnv,
  extraKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const blocked = new Set<string>([
    ...CLOUDFLARE_CREDENTIAL_ENV_KEYS,
    ...extraKeys.map(normalizeEnvKey),
  ]);
  const filtered: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (blocked.has(normalizeEnvKey(key))) continue;
    filtered[key] = value;
  }
  return filtered;
}

export function collectRedactedSecrets(
  env: NodeJS.ProcessEnv,
  extraSecrets: readonly string[] = [],
): readonly string[] {
  const secrets = [...extraSecrets];
  for (const [key, value] of Object.entries(env)) {
    if (value && CLOUDFLARE_SECRET_ENV_KEYS.has(normalizeEnvKey(key))) {
      secrets.push(value);
    }
  }
  return secrets;
}
