import { collectRedactedSecrets } from "./env.ts";
import { ui } from "./ui.ts";

export interface CliErrorOptions {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly cause?: unknown;
}

export class CliError extends Error {
  readonly label: string;
  readonly stdout: string;
  readonly stderr: string;

  constructor(label: string, detail: string, options?: CliErrorOptions) {
    super(detail, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "CliError";
    this.label = label;
    this.stdout = options?.stdout ?? "";
    this.stderr = options?.stderr ?? "";
  }
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseFlags(argv: readonly string[], allowed: readonly string[] = []) {
  const unknown = argv.filter((arg) => arg !== "--help" && arg !== "-h" && !allowed.includes(arg));
  if (unknown.length) {
    const plural = unknown.length === 1 ? "" : "s";
    throw new CliError("flags", `unknown option${plural}: ${unknown.join(", ")} (run with --help)`);
  }
  return new Set(argv.map((arg) => (arg === "-h" ? "--help" : arg)));
}

export function redactSecrets(text: string, secrets: readonly (string | undefined)[] = []): string {
  const uniqueSecrets = [
    ...new Set(secrets.map((secret) => secret?.trim()).filter((s): s is string => Boolean(s))),
  ].sort((a, b) => b.length - a.length);

  let sanitized = text;
  for (const secret of uniqueSecrets) {
    sanitized = sanitized.replaceAll(secret, "[REDACTED]");
  }
  return sanitized.replace(/Bearer[ \t]+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]");
}

export function reportError(command: string, error: unknown, extraSecrets: readonly string[] = []) {
  const secrets = collectRedactedSecrets(process.env, extraSecrets);
  const label = error instanceof CliError ? error.label : command;
  ui.fail(label, redactSecrets(getErrorMessage(error), secrets));
  if (error instanceof CliError) {
    for (const output of [error.stdout, error.stderr]) {
      if (output) process.stderr.write(`\n${redactSecrets(output, secrets)}`);
    }
  }
  process.exitCode = 1;
}
