// Stand in for pnpm and Wrangler at the process boundary.
const assert = require("node:assert/strict");
const { appendFileSync, readFileSync } = require("node:fs");

const args = process.argv.slice(2);
const [verb, noun] = args;
const command = verb === "d1" || verb === "secret" ? `${verb} ${noun}` : verb;
appendFileSync("calls.jsonl", `${JSON.stringify({ command, args })}\n`);

if (command === "check" || args.includes("--local")) {
  for (const key of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "LOCAL_URL", "REMOTE_URL"]) {
    assert.equal(process.env[key], undefined, `${key} leaked to ${command}`);
  }
}

if (command === "dev") assert.ok(process.env.LOCAL_URL);

if (args.includes("--secrets-file")) {
  const path = args[args.indexOf("--secrets-file") + 1];
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { LOCAL_URL: process.env.LOCAL_URL });
}

if (command === process.env.FAIL_AT) {
  console.error(`${command} failed`, process.env.LOCAL_URL, process.env.CLOUDFLARE_API_TOKEN);
  process.exitCode = 1;
} else {
  const output = {
    check: "",
    whoami: "You are not authenticated",
    "secret list": process.env.REMOTE_SECRETS ?? '[{"name":"REMOTE_URL"}]',
    "d1 list": process.env.DATABASES ?? "[]",
    "d1 create": 'database_id = "12345678-1234-1234-1234-123456789abc"',
    "d1 migrations": "Applied migrations",
    "d1 execute": "Executed SQL",
    deploy: "Total Upload: 45 KiB / gzip: 14 KiB",
    dev: "Ready",
  };
  assert.ok(Object.hasOwn(output, command), `Unexpected command ${command}`);
  console.log(output[command]);
}
