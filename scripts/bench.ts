import { gzipSync } from "node:zlib";
import { loadLastScheduledTimes, loadPageSnapshot } from "../src/db.ts";
import { getTemplate } from "../src/templates/index.ts";
import { buildDayKeys, buildStatusPageView } from "../src/view.ts";
import { createMemorySqlDatabase, makeMonitor, makePage, TEST_NOW } from "../test/helpers.ts";

async function medianMs(run: () => unknown) {
  const timings: number[] = [];
  for (let i = 0; i < 25; i++) {
    const start = performance.now();
    await run();
    if (i >= 5) timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  const [lower, upper] = timings.slice(9, 11);
  if (lower === undefined || upper === undefined) throw new Error("Missing benchmark samples");
  return Number(((lower + upper) / 2).toFixed(3));
}

async function benchmark(count: number) {
  const { db, raw } = createMemorySqlDatabase();
  try {
    const monitors = Array.from({ length: count }, (_, i) =>
      makeMonitor({ id: `api-${i}`, name: `API ${i}` }),
    );
    const ids = monitors.map((m) => m.id);
    const days = buildDayKeys(TEST_NOW);
    const state = raw.prepare(`INSERT INTO monitor_state
      (monitor_id, status, last_checked_at, last_scheduled_at, last_status_code, last_latency_ms)
      VALUES (?, 'up', ?, ?, 200, 42)`);
    const stat = raw.prepare(`INSERT INTO daily_stats
      (monitor_id, day, total_checks, up_checks, down_checks, latency_sum_ms)
      VALUES (?, ?, 288, ?, ?, ?)`);
    for (const [i, id] of ids.entries()) {
      state.run(id, TEST_NOW, TEST_NOW);
      for (const [j, day] of days.entries()) {
        const sample = i * 31 + j;
        const down = sample % 43 === 0 ? 20 : sample % 17 === 0 ? 1 : 0;
        stat.run(id, day, 288 - down, down, (30 + (sample % 113)) * 288);
      }
    }

    const schedule = () => loadLastScheduledTimes(db, ids);
    const snapshot = () => loadPageSnapshot(db, ids, days[0] ?? "");
    const data = await snapshot();
    const page = makePage();
    const template = getTemplate("default");
    const render = () =>
      template.render(
        buildStatusPageView({
          page,
          monitors,
          snapshot: data,
          nowMs: TEST_NOW,
          iconUrl: "/icons/example.svg",
        }),
      );
    const html = render();
    return {
      monitors: count,
      "schedule ms": await medianMs(schedule),
      "snapshot ms": await medianMs(snapshot),
      "render ms": await medianMs(() => Buffer.byteLength(render())),
      "HTML bytes": Buffer.byteLength(html),
      "gzip bytes": gzipSync(html).length,
      controls: (html.match(/<(?:button|input)\b/g) ?? []).length,
    };
  } finally {
    raw.close();
  }
}

console.log("90 days of local SQLite data, median of 20 runs after 5 warmups");
const rows = [];
for (const count of [1, 10, 50, 100]) rows.push(await benchmark(count));
console.table(rows);
