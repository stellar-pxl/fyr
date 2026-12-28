import { type ExecException, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getErrorMessage } from "./cli.ts";

export const WRANGLER_JS_ENTRY = "node_modules/wrangler/bin/wrangler.js";
const MAX_TIMEOUT_MS = 2_147_483_647;

export interface CommandInvocation {
  readonly bin: string;
  readonly prefixArgs: readonly string[];
}

export function resolveWranglerCommand(rootDir: string): CommandInvocation {
  const wranglerJsPath = join(rootDir, WRANGLER_JS_ENTRY);
  if (existsSync(wranglerJsPath)) {
    return { bin: process.execPath, prefixArgs: [wranglerJsPath] };
  }
  return { bin: resolve(rootDir, "node_modules/.bin/wrangler"), prefixArgs: [] };
}

export interface CommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunCommandOptions {
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly retries?: number;
  readonly retryBackoffBaseMs?: number;
  readonly timeoutMs?: number;
}

export function combineCommandOutput(result: Pick<CommandResult, "stdout" | "stderr">): string {
  return `${result.stdout}\n${result.stderr}`;
}

function formatFailureStderr(stderr: string, error: ExecException): string {
  const isAbnormalTermination =
    error.killed === true || typeof error.signal === "string" || typeof error.code === "string";
  if (stderr && isAbnormalTermination && error.message && !stderr.includes(error.message)) {
    return `${stderr}\n${error.message}`;
  }
  return stderr || error.message || "command failed";
}

function runCommandOnce(
  bin: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<CommandResult> {
  return new Promise((resolveResult) => {
    try {
      execFile(
        bin,
        [...args],
        {
          cwd,
          ...(env ? { env } : {}),
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolveResult({ ok: true, stdout, stderr });
            return;
          }
          resolveResult({
            ok: false,
            stdout: stdout ?? "",
            stderr: formatFailureStderr(stderr ?? "", error),
          });
        },
      );
    } catch (error) {
      resolveResult({ ok: false, stdout: "", stderr: getErrorMessage(error) });
    }
  });
}

function resolveBoundedRetries(retries: number | undefined): number {
  if (retries === undefined || !Number.isFinite(retries)) return 0;
  return Math.max(0, Math.min(10, Math.trunc(retries)));
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return 180_000;
  }
  return Math.max(1, Math.min(MAX_TIMEOUT_MS, Math.trunc(timeoutMs)));
}

function resolveBackoffBaseMs(backoffBaseMs: number | undefined): number {
  if (backoffBaseMs === undefined || !Number.isFinite(backoffBaseMs) || backoffBaseMs < 0) {
    return 1_500;
  }
  return Math.min(MAX_TIMEOUT_MS, Math.trunc(backoffBaseMs));
}

export async function runCommand(options: RunCommandOptions): Promise<CommandResult> {
  const maxRetries = resolveBoundedRetries(options.retries);
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  const backoffBaseMs = resolveBackoffBaseMs(options.retryBackoffBaseMs);

  for (let attempt = 0; ; attempt++) {
    const result = await runCommandOnce(
      options.bin,
      options.args,
      options.cwd,
      timeoutMs,
      options.env,
    );
    const shouldRetry =
      !result.ok &&
      attempt < maxRetries &&
      /fetch failed|ECONNRESET|ETIMEDOUT/i.test(combineCommandOutput(result));

    if (!shouldRetry) return result;
    await delay(Math.min(MAX_TIMEOUT_MS, backoffBaseMs * (attempt + 1)));
  }
}
