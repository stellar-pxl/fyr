import assert from "node:assert/strict";
import { globSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import schema from "../monitors.schema.json" with { type: "json" };
import { getAlertAdapter, listAlertAdapterTypes } from "../src/alerts/index.ts";
import { parseConfig, validateConfigIntegrity } from "../src/config.ts";
import { getTemplate, listTemplateNames } from "../src/templates/index.ts";
import { buildDayKeys, buildStatusPageView } from "../src/view.ts";
import { makeDay, makeMonitor, makePage, TEST_NOW } from "./helpers.ts";

const ROOT_DIR = resolve(import.meta.dirname, "..");

const MAX_INLINE_CSS_GZIP_BYTES = 4 * 1024;
const MAX_INLINE_SCRIPT_GZIP_BYTES = 2 * 1024;
const ALERT_INFRA_FILES = new Set(["index.ts", "types.ts", "dispatch.ts"]);

function validateConfigFile(path: string) {
  const raw: unknown = JSON.parse(readFileSync(resolve(ROOT_DIR, path), "utf8"));
  return validateConfigIntegrity(parseConfig(raw), listTemplateNames(), listAlertAdapterTypes());
}

describe("repository architecture invariants", () => {
  it("ships without runtime dependencies", () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT_DIR, "package.json"), "utf8"));
    assert.deepEqual(Object.keys(pkg.dependencies ?? {}), []);
    assert.deepEqual(Object.keys(pkg.optionalDependencies ?? {}), []);
  });

  it("ignores local secret and generated files in .gitignore", () => {
    const lines = new Set(
      readFileSync(resolve(ROOT_DIR, ".gitignore"), "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );

    for (const required of [
      ".env",
      ".env.*",
      "!.env.example",
      ".dev.vars",
      ".dev.vars.*",
      ".generated/",
      ".wrangler/",
    ]) {
      assert.ok(lines.has(required), `.gitignore must include "${required}"`);
    }
  });

  it("rejects configuration errors in monitors.json but allows warnings for unlisted monitors", () => {
    assert.deepEqual(validateConfigFile("monitors.json").errors, []);
  });

  for (const path of globSync("examples/*.json", { cwd: ROOT_DIR })) {
    it(`validates ${path} as a complete configuration`, () => {
      assert.deepEqual(validateConfigFile(path), { errors: [], warnings: [] });
    });
  }

  it("keeps alert adapter modules, registry, and monitors.schema.json enum in sync", () => {
    const registered = [...listAlertAdapterTypes()].sort();
    assert.ok(registered.length > 0);

    for (const type of registered) {
      const adapter = getAlertAdapter(type);
      assert.ok(adapter, `adapter "${type}" must be retrievable`);
      assert.equal(adapter.name, type, `adapter "${type}" name must match registry key`);
    }

    const alertFiles = readdirSync(resolve(ROOT_DIR, "src/alerts"), { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() && entry.name.endsWith(".ts") && !ALERT_INFRA_FILES.has(entry.name),
      )
      .map((entry) => entry.name.slice(0, -3))
      .sort();
    assert.deepEqual(
      alertFiles,
      registered,
      "every adapter module in src/alerts/ must be registered in src/alerts/index.ts",
    );

    const alertFields = schema.properties.alerts.items.properties;
    const monitorFields = schema.properties.monitors.items.properties;
    assert.equal(alertFields.id.pattern, monitorFields.id.pattern);
    assert.equal(alertFields.monitors.items.pattern, monitorFields.id.pattern);
    assert.deepEqual(
      [...alertFields.adapter.enum].sort(),
      registered,
      "monitors.schema.json alerts[].adapter enum must match listAlertAdapterTypes()",
    );

    const defProps = schema.properties.defaults.properties;

    const base = {
      worker: { name: "fyr", databaseName: "fyr-db" },
      pages: [{ host: "status.example.com", title: "Ex", groups: ["g"] }],
      monitors: [{ id: "m1", name: "M1", group: "g", url: "https://example.com" }],
    };
    for (const field of ["intervalMinutes", "timeoutMs", "failureThreshold"] as const) {
      const bounds = defProps[field];
      assert.deepEqual(bounds, monitorFields[field]);
      for (const value of [bounds.minimum, bounds.maximum]) {
        const config = parseConfig({ ...base, defaults: { [field]: value } });
        assert.equal(config.monitors[0]?.[field], value);
      }
      for (const value of [bounds.minimum - 1, bounds.maximum + 1]) {
        assert.throws(() => parseConfig({ ...base, defaults: { [field]: value } }));
        assert.throws(() =>
          parseConfig({ ...base, monitors: [{ ...base.monitors[0], [field]: value }] }),
        );
      }
    }
    const statusBounds = monitorFields.expect.properties.status;
    assert.doesNotThrow(() =>
      parseConfig({
        ...base,
        monitors: [{ ...base.monitors[0]!, expect: { status: statusBounds.minimum } }],
      }),
    );
    assert.doesNotThrow(() =>
      parseConfig({
        ...base,
        monitors: [{ ...base.monitors[0]!, expect: { status: statusBounds.maximum } }],
      }),
    );
    assert.throws(() =>
      parseConfig({
        ...base,
        monitors: [{ ...base.monitors[0]!, expect: { status: statusBounds.minimum - 1 } }],
      }),
    );
    assert.throws(() =>
      parseConfig({
        ...base,
        monitors: [{ ...base.monitors[0]!, expect: { status: statusBounds.maximum + 1 } }],
      }),
    );
  });

  it("registers every template directory and limits the size of inline assets", () => {
    const registered = [...listTemplateNames()].sort();
    const templateDirs = readdirSync(resolve(ROOT_DIR, "src/templates"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(
      templateDirs,
      registered,
      "every template folder under src/templates/ must be registered in src/templates/index.ts",
    );

    const view = buildStatusPageView({
      page: makePage(),
      monitors: [makeMonitor()],
      snapshot: { states: new Map(), dailyStats: new Map() },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });

    for (const name of registered) {
      const rendered = getTemplate(name).render({ ...view, template: name });

      assert.equal(
        /<script\b[^>]*\bsrc\s*=/i.test(rendered),
        false,
        `template "${name}" must not reference external scripts`,
      );
      assert.equal(
        /<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(rendered),
        false,
        `template "${name}" must not reference external stylesheets`,
      );

      const styleBody = /<style>([\s\S]*?)<\/style>/i.exec(rendered)?.[1];
      if (styleBody) {
        const cssGzipBytes = gzipSync(Buffer.from(styleBody, "utf8")).byteLength;
        assert.ok(
          cssGzipBytes <= MAX_INLINE_CSS_GZIP_BYTES,
          `template "${name}" inline CSS (${cssGzipBytes} B gz) exceeds ${MAX_INLINE_CSS_GZIP_BYTES} B budget`,
        );
      }

      const scriptBody = /<script>([\s\S]*?)<\/script>/i.exec(rendered)?.[1];
      if (scriptBody) {
        const jsGzipBytes = gzipSync(Buffer.from(scriptBody, "utf8")).byteLength;
        assert.ok(
          jsGzipBytes <= MAX_INLINE_SCRIPT_GZIP_BYTES,
          `template "${name}" inline script (${jsGzipBytes} B gz) exceeds ${MAX_INLINE_SCRIPT_GZIP_BYTES} B budget`,
        );
      }
    }
  });

  it("keeps a full 50-monitor page under 256 KiB with one control per history", () => {
    const days = buildDayKeys(TEST_NOW);
    const monitors = Array.from({ length: 50 }, (_, i) => makeMonitor({ id: `api-${i}` }));
    const dailyStats = new Map(
      monitors.map(({ id }) => [
        id,
        days.map((day, i) => makeDay(id, day, 288 - (i % 20), i % 20)),
      ]),
    );
    const view = buildStatusPageView({
      page: makePage(),
      monitors,
      snapshot: { states: new Map(), dailyStats },
      iconUrl: "/icons/example.svg",
      nowMs: TEST_NOW,
    });
    const html = getTemplate("default").render(view);
    const bytes = Buffer.byteLength(html);
    assert.ok(bytes < 256 * 1024, `50-monitor page grew to ${bytes} bytes`);
    assert.equal(html.match(/<(?:button|input)\b/g)?.length, monitors.length + 1);
  });

  it("enforces contiguous 4-digit sequential SQL migration filenames", () => {
    const files = readdirSync(resolve(ROOT_DIR, "migrations")).sort();
    assert.ok(files.length > 0, "migrations/ must not be empty");
    files.forEach((file, index) => {
      assert.match(file, /^\d{4}_[a-z0-9_]+\.sql$/, `invalid migration filename: ${file}`);
      const expectedPrefix = String(index + 1).padStart(4, "0");
      assert.equal(
        file.slice(0, 4),
        expectedPrefix,
        `expected migration ${file} to start with ${expectedPrefix}_`,
      );
    });
  });
});
