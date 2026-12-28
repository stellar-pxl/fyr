import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AlertConfig, MonitorConfig, PageConfig } from "../src/config.ts";
import type {
  DailyStatRow,
  Database,
  MonitorStateRow,
  SqlQueryResult,
  SqlStatement,
} from "../src/db.ts";

const MIGRATIONS_DIR = resolve(import.meta.dirname, "../migrations");
const MIGRATION_SQL = readdirSync(MIGRATIONS_DIR)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(resolve(MIGRATIONS_DIR, name), "utf8"))
  .join("\n");

export const TEST_NOW = Date.UTC(2026, 10, 27, 12, 0, 0);

export function envRef(name: string): string {
  return `\${${name}}`;
}

export function makePage(overrides: Partial<PageConfig> = {}): PageConfig {
  return {
    host: "status.example.com",
    title: "Example",
    siteUrl: "https://example.com",
    template: "default",
    groups: ["core"],
    ...overrides,
  };
}

export function makeMonitor(overrides: Partial<MonitorConfig> = {}): MonitorConfig {
  return {
    id: "api",
    name: "API",
    description: "Primary API",
    group: "core",
    url: "https://example.com/healthz",
    method: "GET",
    intervalMinutes: 5,
    timeoutMs: 5000,
    failureThreshold: 2,
    followRedirects: false,
    headers: {},
    expect: { status: 200 },
    ...overrides,
  };
}

export function makeAlert(overrides: Partial<AlertConfig> = {}): AlertConfig {
  return {
    id: "ops-webhook",
    adapter: "webhook",
    urlEnv: "ALERT_WEBHOOK_URL",
    monitors: ["api"],
    ...overrides,
  };
}

export function makeState(
  id: string,
  status: MonitorStateRow["status"],
  checkedAt = TEST_NOW - 30_000,
  latency: number | null = 40,
): MonitorStateRow {
  return {
    monitor_id: id,
    status,
    last_checked_at: checkedAt,
    last_scheduled_at: checkedAt,
    last_latency_ms: latency,
  };
}

export function consecutiveFailures(raw: DatabaseSync, id: string) {
  return raw.prepare("SELECT consecutive_failures FROM monitor_state WHERE monitor_id = ?").get(id)
    ?.consecutive_failures;
}

export function makeDay(
  id: string,
  day: string,
  up: number,
  down: number,
  latencyPerCheck = 50,
): DailyStatRow {
  const total = up + down;
  return {
    monitor_id: id,
    day,
    total_checks: total,
    up_checks: up,
    down_checks: down,
    latency_sum_ms: total * latencyPerCheck,
  };
}

export function createMemorySqlDatabase(): { db: Database; raw: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION_SQL);

  function wrapStatement(query: string, params: unknown[] = []): SqlStatement {
    const returnsRows = /^\s*SELECT\b|\bRETURNING\b/i.test(query);
    return {
      bind(...values: unknown[]) {
        return wrapStatement(query, values);
      },
      async all<T>() {
        const stmt = sqlite.prepare(query);
        if (!returnsRows) {
          stmt.run(...(params as never[]));
          return { results: [] as T[] };
        }
        return { results: stmt.all(...(params as never[])) as T[] };
      },
      async first<T>() {
        const stmt = sqlite.prepare(query);
        return (stmt.get(...(params as never[])) as T | undefined) ?? null;
      },
      async run() {
        const stmt = sqlite.prepare(query);
        return stmt.run(...(params as never[]));
      },
    };
  }

  const db: Database = {
    prepare: (query) => wrapStatement(query),
    async batch<T = unknown>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]> {
      const results: SqlQueryResult<T>[] = [];
      sqlite.exec("BEGIN");
      try {
        for (const stmt of statements) {
          results.push(await stmt.all<T>());
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
      return results;
    },
  };

  return { db, raw: sqlite };
}
