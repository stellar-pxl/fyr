import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { MonitorConfig } from "../src/config.ts";
import { buildDayKeys } from "../src/view.ts";
import { parseFlags, reportError } from "./cli.ts";
import { applyD1Migrations, createWrangler, executeLocalD1File } from "./cloudflare.ts";
import { DOT_ENV, stripSensitiveEnv } from "./env.ts";
import { resolveWranglerCommand } from "./exec.ts";
import { formatConfigSummary, prepareProject } from "./prepare.ts";
import { collectReferencedAlertEnvKeys } from "./secrets.ts";
import { ui } from "./ui.ts";

const DEV_DEFAULT_URL = "http://localhost:8787";

export function parseDevFlags(argv: readonly string[]) {
  const flags = parseFlags(argv, ["--demo"]);
  return { demo: flags.has("--demo"), help: flags.has("--help") };
}

function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function buildDemoSeedSql(monitors: readonly MonitorConfig[], nowMs = Date.now()): string {
  const days = buildDayKeys(nowMs);
  const utcMinutesElapsed =
    new Date(nowMs).getUTCHours() * 60 + new Date(nowMs).getUTCMinutes() + 1;
  const statements: string[] = [];

  for (const [mIndex, monitor] of monitors.entries()) {
    const id = sqlString(monitor.id);
    const intervalMs = monitor.intervalMinutes * 60_000;
    const checksPerDay = Math.max(1, Math.floor(1440 / monitor.intervalMinutes));
    const todayChecks = Math.max(
      1,
      Math.min(checksPerDay, Math.floor(utcMinutesElapsed / monitor.intervalMinutes)),
    );
    const baseLatency = 42 + ((mIndex * 37) % 95);
    const lastScheduledAt = nowMs - intervalMs;
    const lastCheckedAt = nowMs - Math.min(120_000, intervalMs);
    const outageOffset = 12 + (mIndex % 5) * 3;

    statements.push(
      `INSERT OR REPLACE INTO monitor_state (monitor_id, status, consecutive_failures, last_checked_at, last_latency_ms, last_status_code, last_error, last_scheduled_at, previous_status) VALUES (${id}, 'up', 0, ${lastCheckedAt}, ${baseLatency}, 200, NULL, ${lastScheduledAt}, 'up');`,
    );

    for (const [dayIndex, day] of days.entries()) {
      const isToday = dayIndex === days.length - 1;
      const total = isToday ? todayChecks : checksPerDay;
      let down = 0;
      let dayLatency = baseLatency + (((dayIndex * 13 + mIndex * 7) % 23) - 11);
      if (!isToday && dayIndex === days.length - 1 - outageOffset) {
        down = Math.max(1, Math.floor(total * 0.09));
        dayLatency += 240;
      } else if (!isToday && (dayIndex + mIndex * 17) % 37 === 11) {
        down = Math.max(1, Math.floor(total * 0.015));
        dayLatency += 120;
      }
      const up = total - down;
      const latencySum = total * Math.max(10, dayLatency);
      statements.push(
        `INSERT OR REPLACE INTO daily_stats (monitor_id, day, total_checks, up_checks, down_checks, latency_sum_ms) VALUES (${id}, ${sqlString(day)}, ${total}, ${up}, ${down}, ${latencySum});`,
      );
    }
  }

  return `${statements.join("\n")}\n`;
}

export function buildDevWranglerArgs(
  rootDir: string,
  wranglerConfigPath: string,
): readonly string[] {
  const args = ["dev", "--config", wranglerConfigPath, "--test-scheduled"];
  for (const filename of [DOT_ENV, ".dev.vars"]) {
    const candidate = join(rootDir, filename);
    if (existsSync(candidate)) {
      args.push("--env-file", candidate);
    }
  }
  return args;
}

function printHelp(): void {
  ui.header("fyr · dev", "usage");
  console.log(`
  pnpm dev [options]

    --demo       Seed 90 days of sample history into local D1 before starting
    -h, --help   Show this help message
`);
}

export async function dev(rootDir: string, argv: readonly string[]): Promise<void> {
  const options = parseDevFlags(argv);
  if (options.help) {
    printHelp();
    return;
  }

  const wrangler = resolveWranglerCommand(rootDir);

  ui.header("fyr · dev", options.demo ? "demo" : "local");
  const { config, wranglerPath } = await prepareProject({ rootDir, local: true });
  const migrationEnv = stripSensitiveEnv(process.env, collectReferencedAlertEnvKeys(config.alerts));
  const localWrangler = createWrangler(rootDir, wrangler, migrationEnv);
  await applyD1Migrations(localWrangler, wranglerPath, "local");
  if (options.demo) {
    const seedPath = join(dirname(wranglerPath), "demo-seed.sql");
    await writeFile(seedPath, buildDemoSeedSql(config.monitors), "utf8");
    try {
      await executeLocalD1File(localWrangler, wranglerPath, seedPath);
    } finally {
      await rm(seedPath, { force: true });
    }
    ui.ok("demo history", "seeded 90 days of sample history into local D1");
  }
  ui.ok(config.worker.name, formatConfigSummary(config));
  ui.ok("preview", DEV_DEFAULT_URL);
  const customHostPages = config.pages.filter((page) => page.host !== undefined);
  if (config.pages.length > 1 && customHostPages.length > 0) {
    for (const page of customHostPages) {
      ui.ok(page.title, `${DEV_DEFAULT_URL}/?host=${page.host}`);
    }
  }
  ui.ok("run probe now", `curl ${DEV_DEFAULT_URL}/__scheduled`);
  console.log("");

  const devArgs = [...wrangler.prefixArgs, ...buildDevWranglerArgs(rootDir, wranglerPath)];
  await new Promise<void>((resolveExit, rejectExit) => {
    const child = spawn(wrangler.bin, devArgs, { cwd: rootDir, stdio: "inherit" });
    child.on("error", rejectExit);
    child.on("close", (code, signal) => {
      if (signal) {
        process.exitCode = 1;
      } else if (code && code !== 0) {
        process.exitCode = code;
      }
      resolveExit();
    });
  });
}

if (import.meta.main) {
  await dev(resolve(import.meta.dirname, ".."), process.argv.slice(2)).catch((error) =>
    reportError("dev", error),
  );
}
