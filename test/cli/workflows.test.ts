import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { combineCommandOutput, runCommand, WRANGLER_JS_ENTRY } from "../../scripts/exec.ts";
import { envRef, makeMonitor, makePage } from "../helpers.ts";

const FIXTURES = join(import.meta.dirname, "fixtures");
const COMMAND = join(FIXTURES, "command.cjs");
const TOKEN = "private-cloud-token";
const HOOK = "https://example.com/private-hook";
const PUBLISH = ["check", "secret list", "d1 list", "d1 create", "d1 migrations", "deploy"];

interface Call {
  command: string;
  args: string[];
}

async function assertSecretsRemoved(call: Call) {
  const index = call.args.indexOf("--secrets-file");
  assert.ok(index >= 0);
  await assert.rejects(stat(call.args[index + 1]!), { code: "ENOENT" });
}

async function project(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "fyr-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wrangler = join(root, WRANGLER_JS_ENTRY);
  await mkdir(dirname(wrangler), { recursive: true });
  await copyFile(COMMAND, wrangler);
  await writeFile(join(root, "calls.jsonl"), "");
  await writeFile(
    join(root, "monitors.json"),
    JSON.stringify({
      worker: { name: "test", databaseName: "test-db" },
      pages: [makePage(), makePage({ host: "other.example.com", title: "Other" })],
      monitors: [makeMonitor()],
      alerts: ["LOCAL_URL", "REMOTE_URL"].map((key, index) => ({
        id: `ops-${index}`,
        adapter: "webhook",
        url: envRef(key),
        monitors: ["api"],
      })),
    }),
  );

  return async (
    command: "deploy" | "dev" | "prepare",
    args: string[] = [],
    env: NodeJS.ProcessEnv = {},
  ) => {
    const result = await runCommand({
      bin: process.execPath,
      args: [join(FIXTURES, "cli.ts"), command, ...args],
      cwd: root,
      env: {
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        npm_execpath: COMMAND,
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
        CLOUDFLARE_API_TOKEN: TOKEN,
        LOCAL_URL: HOOK,
        ...env,
      },
    });
    const output = combineCommandOutput(result);
    assert.ok(!output.includes(TOKEN) && !output.includes(HOOK), "CLI leaked a credential");
    const log = await readFile(join(root, "calls.jsonl"), "utf8");
    assert.ok(!log.includes(TOKEN) && !log.includes(HOOK), "credential passed on command line");
    const calls: Call[] = log
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const commands = calls.map((call) => call.command);
    const config = async () =>
      JSON.parse(await readFile(join(root, ".generated/wrangler.jsonc"), "utf8"));
    return { ...result, commands, calls, config };
  };
}

describe("CLI workflows", () => {
  it("shows help for each command without invoking pnpm or Wrangler", async (t) => {
    const run = await project(t);
    for (const command of ["dev", "deploy", "prepare"] as const) {
      const result = await run(command, ["--help"]);
      assert.equal(result.ok, true, result.stderr);
      assert.match(result.stdout, /--help/);
      assert.deepEqual(result.commands, []);
    }
  });

  it("prepares local configuration without running migrations", async (t) => {
    const run = await project(t);
    const result = await run("prepare", ["--local"]);
    assert.equal(result.ok, true, result.stderr);
    assert.deepEqual(result.commands, []);
    assert.equal((await result.config()).name, "test");
  });

  it("checks the project and secrets before provisioning D1, migrating and publishing", async (t) => {
    const run = await project(t);
    const result = await run("deploy");
    assert.equal(result.ok, true, result.stderr);
    assert.deepEqual(result.commands, PUBLISH);
    assert.match(result.stdout, /pnpm check/);
    assert.ok(result.calls.at(-2)?.args.includes("--remote"));
    const config = await result.config();
    assert.equal(config.d1_databases[0].database_id, "12345678-1234-1234-1234-123456789abc");
    assert.deepEqual(config.secrets.required, ["LOCAL_URL", "REMOTE_URL"]);
    assert.equal(config.routes[0].pattern, "status.example.com");
    const args = result.calls.at(-1)!.args;
    assert.ok(!args.includes("--dry-run"));
    await assertSecretsRemoved(result.calls.at(-1)!);
  });

  it("reuses the existing database without creating another one", async (t) => {
    const run = await project(t);
    const result = await run("deploy", ["--skip-check"], {
      DATABASES: JSON.stringify([{ name: "test-db", uuid: "existing-db" }]),
    });
    assert.equal(result.ok, true, result.stderr);
    assert.match(result.stdout, /skipped \(--skip-check\)/);
    assert.deepEqual(result.commands, ["secret list", "d1 list", "d1 migrations", "deploy"]);
    assert.equal((await result.config()).d1_databases[0].database_id, "existing-db");
  });

  it("reports local alert keys and an unverified account on a token-only dry run", async (t) => {
    const run = await project(t);
    const result = await run("deploy", ["--dry-run"], {
      CLOUDFLARE_ACCOUNT_ID: undefined,
      REMOTE_URL: HOOK,
    });
    assert.equal(result.ok, true, result.stderr);
    assert.deepEqual(result.commands, ["check", "whoami", "deploy"]);
    assert.match(result.stdout, /2 resolved from local env/);
    assert.match(result.stdout, /account ID could not be verified/);
  });

  it("only bundles on a dry run, even without Cloudflare credentials", async (t) => {
    const run = await project(t);
    const result = await run("deploy", ["--dry-run", "--skip-check"], {
      CLOUDFLARE_ACCOUNT_ID: undefined,
      CLOUDFLARE_API_TOKEN: undefined,
    });
    assert.equal(result.ok, true, result.stderr);
    assert.deepEqual(result.commands, ["whoami", "deploy"]);
    const args = result.calls.at(-1)!.args;
    assert.ok(args.includes("--dry-run"));
    assert.ok(!args.includes("--secrets-file"));
    const config = await result.config();
    assert.equal(config.routes, undefined);
    assert.equal(config.d1_databases[0].database_id, undefined);
  });

  it("requires authentication for a real deployment", async (t) => {
    const run = await project(t);
    const result = await run("deploy", ["--skip-check"], {
      CLOUDFLARE_ACCOUNT_ID: undefined,
      CLOUDFLARE_API_TOKEN: undefined,
    });
    assert.equal(result.ok, false);
    assert.match(result.stderr, /not authenticated/);
    assert.deepEqual(result.commands, ["whoami"]);
  });

  it("stops before D1 if an alert secret is absent locally and remotely", async (t) => {
    const run = await project(t);
    const result = await run("deploy", ["--skip-check"], { REMOTE_SECRETS: "[]" });
    assert.equal(result.ok, false);
    assert.match(result.stderr, /REMOTE_URL/);
    assert.deepEqual(result.commands, ["secret list"]);
  });

  for (const step of PUBLISH) {
    it(`stops at a failed ${step} and redacts diagnostics`, async (t) => {
      const run = await project(t);
      const result = await run("deploy", [], { FAIL_AT: step });
      assert.equal(result.ok, false);
      assert.deepEqual(result.commands, PUBLISH.slice(0, PUBLISH.indexOf(step) + 1));
      assert.ok(result.stderr.includes(`${step} failed`));
      if (step === "check") return;
      assert.match(result.stderr, /\[REDACTED\]/);
      if (step === "deploy") {
        await assertSecretsRemoved(result.calls.at(-1)!);
        assert.doesNotMatch(result.stdout, /Deployed in/);
      }
    });
  }

  it("rejects malformed local webhook URLs before running checks", async (t) => {
    const run = await project(t);
    const result = await run("deploy", [], { LOCAL_URL: "http://example.com/invalid-hook" });
    assert.equal(result.ok, false);
    assert.match(result.stderr, /LOCAL_URL/);
    assert.doesNotMatch(result.stderr, /invalid-hook/);
    assert.deepEqual(result.commands, []);
  });

  it("starts local development only after migrating the local database", async (t) => {
    const run = await project(t);
    const result = await run("dev");
    assert.equal(result.ok, true, result.stderr);
    assert.deepEqual(result.commands, ["d1 migrations", "dev"]);
    assert.ok(result.calls[0]?.args.includes("--local"));
    assert.ok(result.calls[1]?.args.includes("--test-scheduled"));
    assert.equal((await result.config()).routes, undefined);
  });

  it("seeds 90 days of local sample history when dev runs with --demo and removes the temp file", async (t) => {
    const run = await project(t);
    const result = await run("dev", ["--demo"]);
    assert.equal(result.ok, true, result.stderr);
    assert.deepEqual(result.commands, ["d1 migrations", "d1 execute", "dev"]);
    assert.match(result.stdout, /seeded 90 days of sample history/i);
    const seedArgs = result.calls[1]!.args;
    assert.ok(seedArgs.includes("--local"));
    const fileIndex = seedArgs.indexOf("--file");
    assert.ok(fileIndex >= 0);
    await assert.rejects(stat(seedArgs[fileIndex + 1]!), { code: "ENOENT" });
  });

  it("does not start the dev server if local migrations fail", async (t) => {
    const run = await project(t);
    const result = await run("dev", [], { FAIL_AT: "d1 migrations" });
    assert.equal(result.ok, false);
    assert.deepEqual(result.commands, ["d1 migrations"]);
    assert.match(result.stderr, /local D1 migrations/);
  });
});
