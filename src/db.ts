import type { ProbeResult } from "./checker.ts";
import type { AlertConfig, MonitorConfig } from "./config.ts";
import { minimumCheckGapMs, staleAfterMs } from "./schedule.ts";
import type { MonitorStatus, MonitorTransition } from "./status.ts";

export interface MonitorStateRow {
  readonly monitor_id: string;
  readonly status: MonitorStatus | "degraded";
  readonly last_scheduled_at: number | null;
  readonly last_checked_at: number;
  readonly last_latency_ms: number | null;
}

export interface DailyStatRow {
  readonly monitor_id: string;
  readonly day: string;
  readonly total_checks: number;
  readonly up_checks: number;
  readonly down_checks: number;
  readonly latency_sum_ms: number;
}

export interface SqlQueryResult<T = Record<string, unknown>> {
  readonly results: T[];
}

export interface SqlStatement {
  bind(...values: unknown[]): SqlStatement;
  all<T = Record<string, unknown>>(): Promise<SqlQueryResult<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface Database {
  prepare(query: string): SqlStatement;
  batch<T = unknown>(statements: SqlStatement[]): Promise<SqlQueryResult<T>[]>;
}

export interface PageSnapshot {
  readonly states: ReadonlyMap<string, MonitorStateRow>;
  readonly dailyStats: ReadonlyMap<string, readonly DailyStatRow[]>;
}

const SQL_IN_CHUNK_SIZE = 90;
const DB_BATCH_CHUNK_SIZE = 50;

// Enforce the interval in the transaction too. Two cron invocations may have read the same snapshot.
const DUE_GUARD = `WHERE excluded.last_checked_at > monitor_state.last_checked_at
  AND excluded.last_scheduled_at >= COALESCE(monitor_state.last_scheduled_at, monitor_state.last_checked_at) + ?`;

const UPSERT_STATE_OK_SQL = `INSERT INTO monitor_state (
  monitor_id, status, consecutive_failures, last_checked_at, last_latency_ms, last_status_code, last_error, last_scheduled_at
) VALUES (?, 'up', 0, ?, ?, ?, NULL, ?)
ON CONFLICT (monitor_id) DO UPDATE SET
  previous_status = monitor_state.status,
  last_scheduled_at = excluded.last_scheduled_at,
  status = 'up',
  consecutive_failures = 0,
  last_checked_at = excluded.last_checked_at,
  last_latency_ms = excluded.last_latency_ms,
  last_status_code = excluded.last_status_code,
  last_error = NULL
${DUE_GUARD}`;

// A failure below the threshold can preserve a recent success, but cannot renew an overdue one.
const UPSERT_STATE_FAIL_SQL = `INSERT INTO monitor_state (
  monitor_id, status, consecutive_failures, last_checked_at, last_latency_ms, last_status_code, last_error, last_scheduled_at
) VALUES (?, ?, 1, ?, ?, ?, ?, ?)
ON CONFLICT (monitor_id) DO UPDATE SET
  previous_status = monitor_state.status,
  last_scheduled_at = excluded.last_scheduled_at,
  status = CASE
    WHEN monitor_state.status = 'down' OR monitor_state.consecutive_failures + 1 >= ? THEN 'down'
    WHEN monitor_state.last_checked_at <= ? THEN 'unknown'
    ELSE monitor_state.status
  END,
  consecutive_failures = monitor_state.consecutive_failures + 1,
  last_checked_at = excluded.last_checked_at,
  last_latency_ms = CASE
    WHEN monitor_state.status = 'down' OR monitor_state.consecutive_failures + 1 >= ? THEN ?
    WHEN monitor_state.last_checked_at <= ? THEN NULL
    ELSE monitor_state.last_latency_ms
  END,
  last_status_code = excluded.last_status_code,
  last_error = excluded.last_error
${DUE_GUARD}`;

const UPSERT_DAILY_SQL = `INSERT INTO daily_stats (monitor_id, day, total_checks, up_checks, down_checks, latency_sum_ms)
SELECT ?, ?, 1, ?, ?, ?
WHERE changes() > 0
  AND EXISTS (
    SELECT 1 FROM monitor_state
    WHERE monitor_id = ? AND last_checked_at = ? AND (? = 1 OR status = 'down')
  )
ON CONFLICT (monitor_id, day) DO UPDATE SET
  total_checks = total_checks + 1,
  up_checks = up_checks + excluded.up_checks,
  down_checks = down_checks + excluded.down_checks,
  latency_sum_ms = latency_sum_ms + excluded.latency_sum_ms`;

function chunk<T>(items: readonly T[], size: number): readonly (readonly T[])[] {
  const chunks: (readonly T[])[] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function utcDayKey(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    throw new RangeError(`Invalid timestamp: ${timestampMs}`);
  }
  return new Date(timestampMs).toISOString().slice(0, 10);
}

function prepareStateQueries(
  db: Database,
  slices: readonly (readonly string[])[],
  fields: "schedule" | "snapshot",
): SqlStatement[] {
  const columns =
    fields === "schedule"
      ? "COALESCE(last_scheduled_at, last_checked_at) AS scheduled_at"
      : "status, last_scheduled_at, last_checked_at, last_latency_ms";
  return slices.map((ids) => {
    const placeholders = ids.map(() => "?").join(", ");
    return db
      .prepare(
        `SELECT monitor_id, ${columns} FROM monitor_state WHERE monitor_id IN (${placeholders})`,
      )
      .bind(...ids);
  });
}

function prepareDailyStatQueries(
  db: Database,
  slices: readonly (readonly string[])[],
  startDay: string,
): SqlStatement[] {
  return slices.map((ids) => {
    const placeholders = ids.map(() => "?").join(", ");
    return db
      .prepare(
        `SELECT monitor_id, day, total_checks, up_checks, down_checks, latency_sum_ms
         FROM daily_stats WHERE monitor_id IN (${placeholders}) AND day >= ?`,
      )
      .bind(...ids, startDay);
  });
}

async function runBatchedQueries<T = unknown>(
  db: Database,
  statements: readonly SqlStatement[],
): Promise<SqlQueryResult<T>[]> {
  const results: SqlQueryResult<T>[] = [];
  for (const batch of chunk(statements, DB_BATCH_CHUNK_SIZE)) {
    results.push(...(await db.batch<T>([...batch])));
  }
  return results;
}

export async function loadLastScheduledTimes(
  db: Database,
  monitorIds: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  type ScheduleRow = { monitor_id: string; scheduled_at: number };
  const queries = prepareStateQueries(db, chunk(monitorIds, SQL_IN_CHUNK_SIZE), "schedule");
  const batches =
    queries.length === 1 && queries[0]
      ? [await queries[0].all<ScheduleRow>()]
      : await runBatchedQueries<ScheduleRow>(db, queries);
  const times = new Map<string, number>();
  for (const { results } of batches) {
    for (const row of results) times.set(row.monitor_id, row.scheduled_at);
  }
  return times;
}

// The preceding daily rollup changes exactly one row for an accepted, confirmed check.
// Write notifications in the same transaction so a crash cannot lose the transition.
const ENQUEUE_ALERTS_SQL = `INSERT INTO alert_outbox
  (alert_id, adapter, url_env, monitor_id, previous_status, status, checked_at,
   consecutive_failures, status_code, latency_ms, error)
SELECT json_extract(value, '$.id'), json_extract(value, '$.adapter'), json_extract(value, '$.urlEnv'),
       monitor_id, CASE previous_status WHEN 'degraded' THEN 'unknown' ELSE previous_status END,
       status, last_checked_at, consecutive_failures,
       last_status_code, last_latency_ms, last_error
FROM monitor_state, json_each(?)
WHERE monitor_id = ? AND changes() > 0
  AND ((previous_status <> 'down' AND status = 'down')
    OR (previous_status = 'down' AND status = 'up'))`;

export function indexSubscriptions(alerts: readonly AlertConfig[]): ReadonlyMap<string, string> {
  const targets = new Map<string, Omit<AlertConfig, "monitors">[]>();
  for (const { monitors, ...target } of alerts) {
    for (const id of monitors) {
      const list = targets.get(id) ?? [];
      list.push(target);
      targets.set(id, list);
    }
  }
  return new Map(Array.from(targets, ([id, list]) => [id, JSON.stringify(list)]));
}

function prepareStateUpsert(
  db: Database,
  monitor: MonitorConfig,
  result: ProbeResult,
  scheduledTime: number | undefined,
): SqlStatement {
  const tick = scheduledTime ?? result.checkedAt;
  const minGap = minimumCheckGapMs(monitor);
  if (result.ok) {
    return db
      .prepare(UPSERT_STATE_OK_SQL)
      .bind(result.monitorId, result.checkedAt, result.latencyMs, result.statusCode, tick, minGap);
  }
  const initialDown = monitor.failureThreshold <= 1;
  const staleBefore = result.checkedAt - staleAfterMs(monitor);
  return db
    .prepare(UPSERT_STATE_FAIL_SQL)
    .bind(
      result.monitorId,
      initialDown ? "down" : "unknown",
      result.checkedAt,
      initialDown ? result.latencyMs : null,
      result.statusCode,
      result.error,
      tick,
      monitor.failureThreshold,
      staleBefore,
      monitor.failureThreshold,
      result.latencyMs,
      staleBefore,
      minGap,
    );
}

interface RecordOptions {
  readonly scheduledTime?: number;
  readonly subscriptions?: ReadonlyMap<string, string>;
}

export async function recordCheckResults(
  db: Database,
  monitors: readonly MonitorConfig[],
  results: readonly ProbeResult[],
  options: RecordOptions = {},
): Promise<void> {
  const monitorById = new Map(monitors.map((m) => [m.id, m]));
  let batch: SqlStatement[] = [];
  for (const result of results) {
    const monitor = monitorById.get(result.monitorId);
    if (!monitor) {
      console.warn(`Skipping check result for unknown monitor "${result.monitorId}"`);
      continue;
    }

    // Never split one monitor's state, daily rollup and notifications across transactions.
    const targets = options.subscriptions?.get(result.monitorId);
    if (batch.length + (targets ? 3 : 2) > DB_BATCH_CHUNK_SIZE) {
      await db.batch(batch);
      batch = [];
    }
    batch.push(prepareStateUpsert(db, monitor, result, options.scheduledTime));
    batch.push(
      db
        .prepare(UPSERT_DAILY_SQL)
        .bind(
          result.monitorId,
          utcDayKey(result.checkedAt),
          result.ok ? 1 : 0,
          result.ok ? 0 : 1,
          result.latencyMs,
          result.monitorId,
          result.checkedAt,
          result.ok ? 1 : 0,
        ),
    );
    if (targets) batch.push(db.prepare(ENQUEUE_ALERTS_SQL).bind(targets, result.monitorId));
  }

  if (batch.length > 0) await db.batch(batch);
}

export async function pruneDailyStats(db: Database, firstDayToKeep: string): Promise<void> {
  // Bound catch-up work when retention is enabled on a long-running installation.
  await db
    .prepare(`DELETE FROM daily_stats WHERE rowid IN (
      SELECT rowid FROM daily_stats WHERE day < ? ORDER BY day LIMIT 500
    )`)
    .bind(firstDayToKeep)
    .run();
}

export async function loadPageSnapshot(
  db: Database,
  monitorIds: readonly string[],
  startDay: string,
): Promise<PageSnapshot> {
  if (monitorIds.length === 0) {
    return { states: new Map(), dailyStats: new Map() };
  }
  const slices = chunk(monitorIds, SQL_IN_CHUNK_SIZE);
  const stateStatements = prepareStateQueries(db, slices, "snapshot");
  const statStatements = prepareDailyStatQueries(db, slices, startDay);
  const results = await runBatchedQueries(db, [...stateStatements, ...statStatements]);

  const states = new Map<string, MonitorStateRow>();
  for (let i = 0; i < stateStatements.length; i++) {
    for (const row of (results[i]?.results ?? []) as MonitorStateRow[]) {
      states.set(row.monitor_id, row);
    }
  }

  const allStats: DailyStatRow[] = [];
  for (let i = stateStatements.length; i < results.length; i++) {
    allStats.push(...((results[i]?.results ?? []) as DailyStatRow[]));
  }

  return {
    states,
    dailyStats: Map.groupBy(allStats, (row) => row.monitor_id),
  };
}

export interface PendingAlert extends MonitorTransition {
  readonly id: number;
  readonly alertId: string;
  readonly adapter: string;
  readonly urlEnv: string;
  readonly attempts: number;
}

// Four concurrent sends with a five-second timeout take at most 50s for a full batch.
const ALERT_BATCH_SIZE = 40;
const ALERT_LEASE_MS = 120_000;
const MAX_DELIVERY_ATTEMPTS = 5;

const ACTIVE_SUBSCRIPTIONS_SQL = `SELECT json_extract(a.value, '$.id'), json_extract(a.value, '$.adapter'),
    json_extract(a.value, '$.urlEnv'), m.value
  FROM json_each(?) a, json_each(a.value, '$.monitors') m`;

export async function claimAlerts(
  db: Database,
  alerts: readonly AlertConfig[],
  now: number,
  scheduledTime = now,
): Promise<readonly PendingAlert[]> {
  // Retire removed destinations even during backoff. An older invocation must leave
  // notifications from later probes with different subscriptions alone.
  const active = JSON.stringify(alerts);
  const discard = db
    .prepare(`DELETE FROM alert_outbox
      WHERE checked_at <= ? AND (alert_id, adapter, url_env, monitor_id) NOT IN (${ACTIVE_SUBSCRIPTIONS_SQL})`)
    .bind(scheduledTime, active);
  if (alerts.length === 0) {
    await discard.run();
    return [];
  }

  // Claim only the oldest transition per destination and monitor. A recovery must wait
  // for its outage, even when another invocation is currently delivering that outage.
  const claim = db
    .prepare(`UPDATE alert_outbox
    SET available_at = ?, attempts = attempts + 1
    WHERE id IN (
      SELECT pending.id FROM alert_outbox pending
      WHERE pending.available_at <= ?
        AND (alert_id, adapter, url_env, monitor_id) IN (${ACTIVE_SUBSCRIPTIONS_SQL})
        AND NOT EXISTS (
          SELECT 1 FROM alert_outbox earlier
          WHERE earlier.alert_id = pending.alert_id AND earlier.monitor_id = pending.monitor_id
            AND earlier.id < pending.id
        )
      ORDER BY pending.id LIMIT ?
    )
    RETURNING id, alert_id AS alertId, adapter, url_env AS urlEnv, attempts,
      monitor_id AS monitorId, previous_status AS previousStatus, status, checked_at AS checkedAt,
      consecutive_failures AS consecutiveFailures, status_code AS statusCode, latency_ms AS latencyMs, error`)
    .bind(now + ALERT_LEASE_MS, now, active, ALERT_BATCH_SIZE);
  const [, claimed] = await db.batch<PendingAlert>([discard, claim]);
  return claimed?.results ?? [];
}

export async function settleAlerts(
  db: Database,
  claimed: readonly PendingAlert[],
  retryIds: ReadonlySet<number>,
  now: number,
): Promise<void> {
  if (claimed.length === 0) return;
  // The attempt number protects a newer lease if a slow invocation finishes late.
  const statements = claimed.map(({ id, attempts, alertId, monitorId }) => {
    if (retryIds.has(id)) {
      if (attempts < MAX_DELIVERY_ATTEMPTS) {
        const retryAt = now + 60_000 * 2 ** (attempts - 1);
        return db
          .prepare("UPDATE alert_outbox SET available_at = ? WHERE id = ? AND attempts = ?")
          .bind(retryAt, id, attempts);
      }
      console.warn(`Alert "${alertId}" for "${monitorId}" exhausted ${attempts} delivery attempts`);
    }
    return db.prepare("DELETE FROM alert_outbox WHERE id = ? AND attempts = ?").bind(id, attempts);
  });
  await db.batch(statements);
}
