import type { TestContext } from "node:test";
import { parseConfig } from "../src/config.ts";
import { createWorker, type WorkerDependencies } from "../src/worker.ts";
import { createMemorySqlDatabase, TEST_NOW } from "./helpers.ts";

export const MULTI_PAGE_CONFIG = parseConfig({
  worker: { name: "fyr", databaseName: "fyr-db" },
  defaults: { intervalMinutes: 5, timeoutMs: 3000, failureThreshold: 2 },
  pages: [
    {
      host: "status.alpha.example",
      title: "Alpha <Prod>",
      siteUrl: "https://alpha.example",
      groups: ["alpha"],
    },
    {
      host: "status.beta.example",
      title: "Beta",
      siteUrl: "https://beta.example",
      groups: ["beta"],
    },
  ],
  monitors: [
    {
      id: "alpha-api",
      name: "API & Web",
      description: "Core HTTP API and SQLite store",
      group: "alpha",
      url: "https://alpha.example/healthz",
      expect: { status: 200, json: { ok: true } },
    },
    {
      id: "beta-health",
      name: "App & Database",
      description: "Web server and PostgreSQL database",
      group: "beta",
      url: "https://beta.example/healthz",
      expect: { status: 200, json: { ok: true } },
    },
  ],
});

export function createTestWorker(t: TestContext, overrides: Partial<WorkerDependencies> = {}) {
  const { db, raw } = createMemorySqlDatabase();
  t.after(() => raw.close());
  const now = overrides.now ?? (() => TEST_NOW);
  const worker = createWorker({
    config: MULTI_PAGE_CONFIG,
    icons: {},
    fetchImpl: async () => Response.json({ ok: true }),
    ...overrides,
    now,
  });

  async function request(url: string, method = "GET") {
    const pending: Promise<unknown>[] = [];
    const response = await worker.fetch(
      new Request(url, { method }),
      { DB: db },
      {
        waitUntil(promise) {
          pending.push(promise);
        },
      },
    );
    await Promise.all(pending);
    return response;
  }

  function tick(secrets: Record<string, string> = {}) {
    return worker.scheduled({ scheduledTime: now() }, { ...secrets, DB: db });
  }

  return { db, request, tick };
}
