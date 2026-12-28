import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CliError, getErrorMessage, redactSecrets } from "../../scripts/cli.ts";
import {
  applyD1Migrations,
  buildDashboardUrl,
  ensureD1Database,
  executeLocalD1File,
  extractAccountId,
  extractDatabaseId,
  extractWorkersDevUrl,
  formatBundleMetrics,
  parseBundleMetrics,
  parseD1Databases,
  parseWranglerSecrets,
  verifyRemoteSecrets,
} from "../../scripts/cloudflare.ts";
import { formatPageRows, parseDeployFlags } from "../../scripts/deploy.ts";
import { buildDemoSeedSql, buildDevWranglerArgs, parseDevFlags } from "../../scripts/dev.ts";
import { collectRedactedSecrets, stripSensitiveEnv } from "../../scripts/env.ts";
import { combineCommandOutput, runCommand } from "../../scripts/exec.ts";
import {
  collectReferencedAlertEnvKeys,
  resolveAlertSecrets,
  withDeploySecrets,
} from "../../scripts/secrets.ts";
import { createMemorySqlDatabase, makeAlert, makeMonitor, TEST_NOW } from "../helpers.ts";

describe("deploy CLI helpers", () => {
  it("parses known flags and rejects unknown options", () => {
    assert.deepEqual(parseDeployFlags([]), {
      dryRun: false,
      skipCheck: false,
      help: false,
    });
    assert.deepEqual(parseDeployFlags(["--dry-run", "--skip-check"]), {
      dryRun: true,
      skipCheck: true,
      help: false,
    });
    assert.equal(parseDeployFlags(["-h"]).help, true);
    assert.equal(parseDeployFlags(["--help"]).help, true);
    assert.throws(() => parseDeployFlags(["--dryrun"]), CliError);

    assert.deepEqual(parseDevFlags([]), { demo: false, help: false });
    assert.deepEqual(parseDevFlags(["--demo"]), { demo: true, help: false });
    assert.deepEqual(parseDevFlags(["-h"]), { demo: false, help: true });
    assert.deepEqual(parseDevFlags(["--help"]), { demo: false, help: true });
    assert.throws(() => parseDevFlags(["--unknown"]), /unknown option/i);
  });

  it("extracts workers.dev deploy URLs and formats summary rows for custom and hostless pages", () => {
    const wranglerOut = `
      Uploaded fyr-status-monitor (1.23 sec)
      Deployed fyr-status-monitor triggers (0.45 sec)
        https://fyr-status-monitor.my-acct.workers.dev
    `;
    assert.equal(
      extractWorkersDevUrl(wranglerOut),
      "https://fyr-status-monitor.my-acct.workers.dev",
    );
    assert.equal(extractWorkersDevUrl("no workers url"), null);

    assert.deepEqual(
      formatPageRows(
        [
          { title: "Default", template: "default", groups: ["core"] },
          { host: "status.example.com", title: "Custom", template: "default", groups: ["core"] },
        ],
        "https://fyr-status-monitor.my-acct.workers.dev",
      ),
      [
        ["Default", "https://fyr-status-monitor.my-acct.workers.dev"],
        ["Custom", "https://status.example.com"],
      ],
    );
    assert.deepEqual(
      formatPageRows([{ title: "Default", template: "default", groups: ["core"] }]),
      [["Default", "workers.dev (assigned on deploy)"]],
    );
  });

  it("formats Cloudflare dashboard URLs", () => {
    assert.equal(
      buildDashboardUrl(null),
      "https://dash.cloudflare.com/?to=/:account/workers-and-pages",
    );
    assert.equal(
      buildDashboardUrl("0123456789abcdef0123456789abcdef"),
      "https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/workers-and-pages",
    );
    assert.equal(
      buildDashboardUrl("0123456789abcdef0123456789abcdef", "fyr"),
      "https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/workers/services/view/fyr/production",
    );
  });

  it("extracts account IDs from whoami output and rejects unauthenticated output", () => {
    assert.equal(extractAccountId("You are not authenticated. Please run wrangler login."), null);
    assert.equal(extractAccountId("no hex account id here"), null);
    assert.equal(
      extractAccountId(
        "Account ID: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nOther: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      ),
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    const table = `
      ┌──────────────┬──────────────────────────────────┐
      │ Account Name │ Account ID                       │
      ├──────────────┼──────────────────────────────────┤
      │ Personal     │ fedcba9876543210fedcba9876543210 │
      └──────────────┴──────────────────────────────────┘
    `;
    assert.equal(extractAccountId(table), "fedcba9876543210fedcba9876543210");
  });

  it("parses D1 JSON lists safely and preserves error cause on malformed JSON", () => {
    const list = parseD1Databases(
      JSON.stringify([{ uuid: "u-1", name: "fyr-db" }, { bad: true }, null]),
    );
    assert.deepEqual(list, [{ uuid: "u-1", name: "fyr-db" }]);
    assert.throws(
      () => parseD1Databases("not json"),
      (err: unknown) =>
        err instanceof CliError &&
        err.label === "D1 database" &&
        err.stdout === "not json" &&
        err.cause instanceof SyntaxError,
    );
    assert.throws(() => parseD1Databases("{}"), CliError);
  });

  it("parses and formats wrangler bundle metrics", () => {
    const output = `
      Total Upload: 42.10 KiB / gzip: 13.54 KiB
      Worker Startup Time: 4 ms
    `;
    assert.deepEqual(parseBundleMetrics(output), {
      gzipSize: "13.54 KiB",
      uploadSize: "42.10 KiB / gzip: 13.54 KiB",
      startupTime: "4 ms",
    });
    assert.deepEqual(parseBundleMetrics("no metrics"), {});
    assert.equal(formatBundleMetrics(output), "13.54 KiB gz · 4 ms startup");
    assert.equal(formatBundleMetrics("Total Upload: 42.10 KiB"), "42.10 KiB");
    assert.equal(formatBundleMetrics(""), "");
  });

  it("matches canonical D1 database UUIDs in both JSON and TOML wrangler output", () => {
    const uuid = "12345678-1234-1234-1234-123456789abc";
    assert.equal(extractDatabaseId(`"database_id": "${uuid}"`), uuid);
    assert.equal(extractDatabaseId(`database_id = "${uuid}"`), uuid);
    assert.equal(extractDatabaseId(`"database_id": "${"-".repeat(36)}"`), undefined);
  });

  it("looks up the new database when Wrangler omits the ID from its creation output", async () => {
    const commands: string[] = [];
    const result = await ensureD1Database(async (args) => {
      commands.push(args.join(" "));
      const stdout = ["[]", "Created", '[{"name":"fyr","uuid":"new-id"}]'][commands.length - 1]!;
      return { ok: true, stdout, stderr: "" };
    }, "fyr");
    assert.deepEqual(result, { uuid: "new-id", created: true });
    assert.deepEqual(commands, ["d1 list --json", "d1 create fyr", "d1 list --json"]);
  });

  it("targets only the requested D1 environment and propagates migration failures", async () => {
    for (const target of ["local", "remote"] as const) {
      const result = await applyD1Migrations(
        async (args) => {
          assert.deepEqual(args, [
            "d1",
            "migrations",
            "apply",
            "DB",
            `--${target}`,
            "-y",
            "--config",
            "worker.jsonc",
          ]);
          return { ok: true, stdout: "No migrations to apply", stderr: "" };
        },
        "worker.jsonc",
        target,
      );
      assert.equal(result, "up to date");
    }
    await assert.rejects(
      applyD1Migrations(
        async () => ({ ok: false, stdout: "", stderr: "migration error" }),
        "worker.jsonc",
        "remote",
      ),
      (error: unknown) => error instanceof CliError && error.stderr === "migration error",
    );

    await executeLocalD1File(
      async (args) => {
        assert.deepEqual(args, [
          "d1",
          "execute",
          "DB",
          "--local",
          "--file",
          "seed.sql",
          "-y",
          "--config",
          "worker.jsonc",
        ]);
        return { ok: true, stdout: "ok", stderr: "" };
      },
      "worker.jsonc",
      "seed.sql",
    );
    await assert.rejects(
      executeLocalD1File(
        async () => ({ ok: false, stdout: "", stderr: "seed error" }),
        "worker.jsonc",
        "seed.sql",
      ),
      (error: unknown) => error instanceof CliError && error.stderr === "seed error",
    );
  });

  it("generates valid 90-day local demo seed SQL that populates monitor_state and daily_stats", () => {
    const monitors = [
      makeMonitor({ id: "api", intervalMinutes: 5 }),
      makeMonitor({ id: "web", intervalMinutes: 1 }),
    ];
    const sql = buildDemoSeedSql(monitors, TEST_NOW);
    const { raw } = createMemorySqlDatabase();
    try {
      raw.exec(sql);
      const states = raw.prepare("SELECT * FROM monitor_state ORDER BY monitor_id").all();
      assert.equal(states.length, 2);
      const counts = raw
        .prepare(
          "SELECT monitor_id, COUNT(*) AS days, SUM(down_checks) AS downs FROM daily_stats GROUP BY monitor_id ORDER BY monitor_id",
        )
        .all() as Array<{ monitor_id: string; days: number; downs: number }>;
      assert.equal(counts.length, 2);
      assert.equal(counts[0]?.days, 90);
      assert.equal(counts[1]?.days, 90);
      assert.ok((counts[0]?.downs ?? 0) > 0);
      assert.ok((counts[1]?.downs ?? 0) > 0);
    } finally {
      raw.close();
    }
  });

  it("keeps cloud credentials and webhook URLs out of checks and error output", () => {
    const env = {
      PATH: "/bin",
      CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
      CF_API_TOKEN: "cloud-token",
      HOOK: "https://example.com/secret",
    };
    assert.deepEqual(stripSensitiveEnv(env, ["HOOK"]), { PATH: env.PATH });
    const secrets = collectRedactedSecrets(env, [env.HOOK]);
    assert.equal(
      redactSecrets(`${env.CF_API_TOKEN} ${env.HOOK}`, secrets),
      "[REDACTED] [REDACTED]",
    );
  });

  it("runs commands, retries transient errors, handles timeouts, and redacts secrets", async () => {
    const okResult = await runCommand({
      bin: process.execPath,
      args: ["-e", "process.stdout.write('ok'); process.stderr.write('warn')"],
      cwd: process.cwd(),
    });
    assert.equal(okResult.ok, true);
    assert.equal(combineCommandOutput(okResult), "ok\nwarn");

    const failResult = await runCommand({
      bin: process.execPath,
      args: ["-e", "process.stderr.write('partial'); process.exitCode = 1"],
      cwd: process.cwd(),
    });
    assert.equal(failResult.ok, false);
    assert.equal(failResult.stderr, "partial");

    const dir = await mkdtemp(join(tmpdir(), "fyr-exec-retry-"));
    try {
      const marker = join(dir, "attempt");
      const retryResult = await runCommand({
        bin: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs"); const p = process.argv[1]; if (!fs.existsSync(p)) { fs.writeFileSync(p, "1"); process.stderr.write("fetch failed"); process.exit(1); } process.stdout.write("recovered");`,
          marker,
        ],
        cwd: dir,
        retries: 1,
        retryBackoffBaseMs: 5,
      });
      assert.equal(retryResult.ok, true);
      assert.equal(retryResult.stdout, "recovered");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const timeoutResult = await runCommand({
      bin: process.execPath,
      args: ["-e", "setTimeout(() => {}, 1000)"],
      cwd: process.cwd(),
      timeoutMs: 0.5,
    });
    assert.equal(timeoutResult.ok, false);
    assert.ok(timeoutResult.stderr.includes("Command failed"));

    assert.equal(getErrorMessage(new Error("expected")), "expected");
    assert.equal(getErrorMessage("raw string"), "raw string");
    assert.equal(
      redactSecrets("Authorization: Bearer secret_abc123 token=my-cf-token", ["my-cf-token"]),
      "Authorization: Bearer [REDACTED] token=[REDACTED]",
    );
    assert.equal(
      redactSecrets("Authorization: Bearer tok=part2 prefix=tok", ["tok", "tok=part2"]),
      "Authorization: Bearer [REDACTED] prefix=[REDACTED]",
    );
  });

  it("resolves alert secrets from process.env > .env (ignoring .dev.vars) and builds dev args", async () => {
    const empty = await resolveAlertSecrets({ rootDir: process.cwd(), alerts: [], env: {} });
    assert.deepEqual(empty, { referencedKeys: [], values: {}, missingKeys: [], sources: {} });

    const dir = await mkdtemp(join(tmpdir(), "fyr-env-"));
    try {
      // No .env or .dev.vars -> wrangler dev args include --test-scheduled and no --env-file
      assert.deepEqual(buildDevWranglerArgs(dir, ".generated/wrangler.jsonc"), [
        "dev",
        "--config",
        ".generated/wrangler.jsonc",
        "--test-scheduled",
      ]);

      await writeFile(
        join(dir, ".env"),
        [
          "# comment",
          "SLACK_URL=https://hooks.slack.com/services/FROM/DOT/ENV",
          "ENV_ONLY=https://hook.example/from-env",
          "UNRELATED_KEY=not-a-url-should-be-ignored",
          "BLANK_URL=   ",
        ].join("\n"),
      );
      await writeFile(
        join(dir, ".dev.vars"),
        [
          "SLACK_URL=https://hooks.slack.com/services/FROM/DEV/VARS",
          "DEV_ONLY=https://hook.example/from-dev-vars",
        ].join("\n"),
      );

      // Dev helper passes root .env then .dev.vars so local overrides work while deploy ignores .dev.vars
      assert.deepEqual(buildDevWranglerArgs(dir, ".generated/wrangler.jsonc"), [
        "dev",
        "--config",
        ".generated/wrangler.jsonc",
        "--test-scheduled",
        "--env-file",
        join(dir, ".env"),
        "--env-file",
        join(dir, ".dev.vars"),
      ]);

      const alerts = [
        makeAlert({ id: "a1", adapter: "slack", urlEnv: "SLACK_URL" }),
        makeAlert({ id: "a2", adapter: "webhook", urlEnv: "ENV_ONLY" }),
        makeAlert({ id: "a3", adapter: "webhook", urlEnv: "DEV_ONLY" }),
        makeAlert({ id: "a4", adapter: "webhook", urlEnv: "BLANK_URL" }),
        makeAlert({ id: "a5", adapter: "webhook", urlEnv: "SLACK_URL" }),
      ];
      assert.deepEqual(collectReferencedAlertEnvKeys(alerts), [
        "SLACK_URL",
        "ENV_ONLY",
        "DEV_ONLY",
        "BLANK_URL",
      ]);

      const resolved = await resolveAlertSecrets({
        rootDir: dir,
        alerts,
        env: { SLACK_URL: "https://hooks.slack.com/services/FROM/PROCESS/ENV" },
      });
      assert.deepEqual(resolved.values, {
        SLACK_URL: "https://hooks.slack.com/services/FROM/PROCESS/ENV",
        ENV_ONLY: "https://hook.example/from-env",
      });
      assert.deepEqual(resolved.missingKeys, ["DEV_ONLY", "BLANK_URL"]);
      assert.deepEqual(resolved.sources, {
        SLACK_URL: "env",
        ENV_ONLY: ".env",
      });

      // Invalid URL fails with env key name and never leaks the secret value
      await assert.rejects(
        resolveAlertSecrets({
          rootDir: dir,
          alerts: [makeAlert({ id: "bad", urlEnv: "BAD_SECRET_URL" })],
          env: { BAD_SECRET_URL: "http://evil.example/secret-token-123" },
        }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes("BAD_SECRET_URL") &&
          !err.message.includes("secret-token-123"),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("requires remote secrets only for keys that are missing locally", async () => {
    const names = parseWranglerSecrets(
      JSON.stringify([
        { name: "SLACK_URL", type: "secret_text" },
        { name: "OTHER_SECRET", type: "secret_text" },
        { bad: true },
        null,
      ]),
    );
    assert.deepEqual(names, ["SLACK_URL", "OTHER_SECRET"]);
    assert.throws(() => parseWranglerSecrets("not-json"), CliError);
    assert.throws(() => parseWranglerSecrets("{}"), CliError);

    await verifyRemoteSecrets(async () => assert.fail("unexpected call"), "fyr", []);
    const missing = ["REMOTE_URL"];
    await verifyRemoteSecrets(
      async (args) => {
        assert.deepEqual(args, ["secret", "list", "--format", "json", "--name", "fyr"]);
        return { ok: true, stdout: JSON.stringify([{ name: "REMOTE_URL" }]), stderr: "" };
      },
      "fyr",
      missing,
    );
    await assert.rejects(
      verifyRemoteSecrets(async () => ({ ok: true, stdout: "[]", stderr: "" }), "fyr", missing),
      (error: unknown) =>
        error instanceof CliError && error.stderr.includes("REMOTE_URL=https://..."),
    );
    await assert.rejects(
      verifyRemoteSecrets(
        async () => ({ ok: false, stdout: "", stderr: "not found" }),
        "fyr",
        missing,
      ),
      /new Worker/,
    );
  });

  it("passes only selected values to deploy and removes the private secrets file on success or failure", async () => {
    await withDeploySecrets({}, async (args) => assert.deepEqual(args, []));
    const values = { OPS_URL: "https://example.com/hook/$literal" };
    for (const fail of [false, true]) {
      let path = "";
      const result = withDeploySecrets(values, async (args) => {
        assert.equal(args[0], "--secrets-file");
        path = args[1]!;
        assert.deepEqual(JSON.parse(await readFile(path, "utf8")), values);
        if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o077, 0);
        if (fail) throw new Error("deployment failed");
        return "done";
      });
      if (fail) await assert.rejects(result, /deployment failed/);
      else assert.equal(await result, "done");
      await assert.rejects(stat(path), { code: "ENOENT" });
    }
  });
});
