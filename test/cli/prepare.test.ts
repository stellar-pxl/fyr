import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { resolvePageIcon } from "../../scripts/assets.ts";
import {
  buildWranglerConfig,
  parsePrepareFlags,
  prepareAssets,
  prepareProject,
} from "../../scripts/prepare.ts";
import { parseConfig } from "../../src/config.ts";
import { envRef, makePage } from "../helpers.ts";

describe("prepare script helpers", () => {
  it("parses prepare CLI flags and rejects unknown options", () => {
    assert.deepEqual(parsePrepareFlags([]), { local: false, help: false });
    assert.deepEqual(parsePrepareFlags(["--local"]), { local: true, help: false });
    assert.equal(parsePrepareFlags(["-h"]).help, true);
    assert.equal(parsePrepareFlags(["--help"]).help, true);
    assert.throws(() => parsePrepareFlags(["--locla"]), /unknown option/i);
  });

  it("resolves content-hashed icons in precedence order and blocks path traversal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fyr-prep-"));
    try {
      const page = makePage({ template: "custom", groups: ["app"] });

      // 1. Fallback when neither custom nor template icon exists
      const fallback = resolvePageIcon(page, dir);
      assert.equal(fallback.source, "fallback");
      assert.equal(fallback.publicPath, "/icons/fyr-default.svg");

      // 2. Template icon.svg when present
      const customTplDir = join(dir, "src", "templates", "custom");
      await mkdir(customTplDir, { recursive: true });
      await writeFile(join(customTplDir, "icon.svg"), "<svg><circle r='5'/></svg>");

      const fromTemplate = resolvePageIcon(page, dir);
      assert.equal(fromTemplate.source, "template");
      assert.match(fromTemplate.publicPath, /^\/icons\/status-example-com-[0-9a-f]{8}\.svg$/);

      // 3. Static icons/<host>.<ext> takes priority over template icon
      await mkdir(join(dir, "icons"), { recursive: true });
      await writeFile(
        join(dir, "icons", "status.example.com.png"),
        new Uint8Array([137, 80, 78, 71]),
      );

      const customPng = resolvePageIcon(page, dir);
      assert.equal(customPng.source, "custom");
      assert.match(customPng.publicPath, /^\/icons\/status-example-com-[0-9a-f]{8}\.png$/);

      // 4. Content hash changes when icon bytes change
      await writeFile(
        join(dir, "icons", "status.example.com.png"),
        new Uint8Array([137, 80, 78, 71, 13, 10]),
      );
      const updatedPng = resolvePageIcon(page, dir);
      assert.notEqual(updatedPng.filename, customPng.filename);

      // 5. Blocks path traversal
      await writeFile(join(dir, "secret.svg"), "<svg>secret</svg>");
      const traversalPage = makePage({ host: "../secret", template: "../../..", groups: ["app"] });
      assert.equal(resolvePageIcon(traversalPage, dir).source, "fallback");

      // 6. Never overwrites reserved fallback filename when host slug is "fyr-default"
      await writeFile(join(dir, "icons", "fyr.default.svg"), "<svg>custom</svg>");
      const reservedSlugIcon = resolvePageIcon(
        makePage({ host: "fyr.default", groups: ["app"] }),
        dir,
      );
      assert.equal(reservedSlugIcon.source, "custom");
      assert.notEqual(reservedSlugIcon.filename, "fyr-default.svg");
      assert.match(reservedSlugIcon.filename, /^fyr-default-[0-9a-f]{8}\.svg$/);

      // 7. Hostless workers.dev page resolves icons/default.<ext> and maps to "default" key
      const { host: _omitHost, ...hostlessPage } = makePage({ groups: ["app"] });
      assert.equal(resolvePageIcon(hostlessPage, dir).source, "fallback");
      assert.equal(resolvePageIcon(hostlessPage, dir).key, "default");
      await writeFile(join(dir, "icons", "default.svg"), "<svg>default-icon</svg>");
      const hostlessCustomIcon = resolvePageIcon(hostlessPage, dir);
      assert.equal(hostlessCustomIcon.source, "custom");
      assert.equal(hostlessCustomIcon.key, "default");
      assert.equal(hostlessCustomIcon.host, undefined);
      assert.match(hostlessCustomIcon.publicPath, /^\/icons\/default-[0-9a-f]{8}\.svg$/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects leaf file symlinks even when the target is inside the icon directory", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "fyr-prep-"));
    try {
      const iconsDir = join(dir, "icons");
      await mkdir(iconsDir);
      const target = join(iconsDir, "target.svg");
      await writeFile(target, "<svg/>");
      try {
        await symlink(target, join(iconsDir, "status.example.com.svg"), "file");
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error.code === "EPERM" || error.code === "EACCES")
        ) {
          t.skip("Creating file symlinks requires permission");
          return;
        }
        throw error;
      }
      assert.equal(resolvePageIcon(makePage(), dir).source, "fallback");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects icon directory links that resolve outside the project or template base", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fyr-prep-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "fyr-outside-"));
    try {
      const linkType = process.platform === "win32" ? "junction" : "dir";
      const templatesDir = join(dir, "src", "templates");
      const page = makePage({ template: "escaped" });
      await mkdir(templatesDir, { recursive: true });
      await mkdir(join(outsideDir, "escaped"));
      await writeFile(join(outsideDir, "icon.svg"), "<svg/>");
      await writeFile(join(outsideDir, "escaped", "icon.svg"), "<svg/>");
      await writeFile(join(outsideDir, `${page.host}.svg`), "<svg/>");

      await symlink(outsideDir, join(dir, "icons"), linkType);
      assert.equal(resolvePageIcon(page, dir).source, "fallback");

      await symlink(outsideDir, join(templatesDir, "escaped"), linkType);
      assert.equal(resolvePageIcon(page, dir).source, "fallback");

      await rm(templatesDir, { recursive: true, force: true });
      await symlink(outsideDir, templatesDir, linkType);
      assert.equal(resolvePageIcon(page, dir).source, "fallback");
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("prepares .generated manifest, hashed immutable icons, and validates config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fyr-project-"));
    try {
      await mkdir(join(dir, "icons"), { recursive: true });
      await writeFile(
        join(dir, "icons", "status.example.com.svg"),
        "<svg xmlns='http://www.w3.org/2000/svg'/>",
      );
      await writeFile(
        join(dir, "icons", "status-example.com.svg"),
        "<svg xmlns='http://www.w3.org/2000/svg'><circle/></svg>",
      );

      const firstPage = {
        host: "status.example.com",
        title: "Example Dot",
        siteUrl: "https://example.com",
        groups: ["app"],
      };
      const config = {
        worker: { name: "fyr-test", databaseName: "fyr-test-db" },
        pages: [
          firstPage,
          {
            host: "status-example.com",
            title: "Example Dash",
            siteUrl: "https://example.com",
            groups: ["app"],
          },
        ],
        monitors: [{ id: "app", name: "App", group: "app", url: "https://example.com/healthz" }],
        alerts: [
          { id: "ops-slack", adapter: "slack", url: envRef("SLACK_OPS_URL"), monitors: ["app"] },
        ],
      };
      await writeFile(join(dir, "monitors.json"), JSON.stringify(config));

      const prepared = await prepareProject({
        rootDir: dir,
        local: false,
        databaseId: "11111111-1111-1111-1111-111111111111",
      });

      assert.equal(prepared.cron, "*/5 * * * *");
      const [firstIcon, secondIcon] = prepared.icons;
      assert.ok(firstIcon && secondIcon);
      assert.equal(firstIcon.source, "custom");
      assert.equal(secondIcon.source, "custom");
      assert.notEqual(firstIcon.filename, secondIcon.filename);
      assert.equal(existsSync(join(dir, ".generated", "assets", "assets")), false);
      assert.equal(existsSync(join(dir, ".generated", "assets", "icons", "fyr-default.svg")), true);
      assert.equal(
        existsSync(join(dir, ".generated", "assets", "icons", firstIcon.filename)),
        true,
      );
      assert.equal(
        existsSync(join(dir, ".generated", "assets", "icons", secondIcon.filename)),
        true,
      );

      const manifestUrl = pathToFileURL(join(dir, ".generated", "manifest.mjs"));
      const manifest = (await import(manifestUrl.href)).default;
      assert.deepEqual(manifest, {
        config: parseConfig(config),
        icons: {
          "status.example.com": firstIcon.publicPath,
          "status-example.com": secondIcon.publicPath,
        },
      });

      const robotsFile = await readFile(join(dir, ".generated", "assets", "robots.txt"), "utf8");
      assert.equal(robotsFile, "User-agent: *\nAllow: /\nDisallow: /api/\n");

      const headersFile = await readFile(join(dir, ".generated", "assets", "_headers"), "utf8");
      assert.ok(headersFile.includes("Cache-Control: public, max-age=31536000, immutable"));
      assert.ok(headersFile.includes("sandbox"));
      assert.ok(headersFile.includes("X-Content-Type-Options: nosniff"));
      assert.ok(headersFile.includes("X-Robots-Tag: noindex"));
      assert.ok(headersFile.includes("/robots.txt\n  Cache-Control: public, max-age=86400"));
      assert.equal(headersFile.includes("/assets/*"), false);

      const wranglerRaw = JSON.parse(await readFile(prepared.wranglerPath, "utf8")) as {
        name: string;
        compatibility_flags: string[];
        workers_dev: boolean;
        preview_urls: boolean;
        d1_databases: {
          binding: string;
          database_name: string;
          migrations_dir: string;
          database_id?: string;
        }[];
        routes?: { pattern: string; custom_domain: boolean }[];
      };
      assert.equal(wranglerRaw.name, "fyr-test");
      assert.deepEqual(wranglerRaw.compatibility_flags, ["global_fetch_strictly_public"]);
      assert.equal(wranglerRaw.workers_dev, false);
      assert.equal(wranglerRaw.preview_urls, false);
      assert.deepEqual(wranglerRaw.d1_databases, [
        {
          binding: "DB",
          database_name: "fyr-test-db",
          migrations_dir: "../migrations",
          database_id: "11111111-1111-1111-1111-111111111111",
        },
      ]);
      assert.deepEqual(wranglerRaw.routes, [
        { pattern: "status.example.com", custom_domain: true },
        { pattern: "status-example.com", custom_domain: true },
      ]);

      // Local mode omits custom_domain routes and database_id
      const localPrepared = await prepareProject({ rootDir: dir, local: true });
      const localWrangler = JSON.parse(await readFile(localPrepared.wranglerPath, "utf8")) as {
        d1_databases: { database_id?: string }[];
        routes?: unknown;
      };
      assert.equal("routes" in localWrangler, false);
      assert.equal("database_id" in (localWrangler.d1_databases[0] ?? {}), false);

      // Deployment prepares the assets before provisioning a database.
      await rm(prepared.wranglerPath);
      const assets = await prepareAssets(dir, parseConfig(config));
      assert.equal(assets.wranglerPath, prepared.wranglerPath);
      assert.equal(existsSync(prepared.wranglerPath), false);

      // Wraps malformed JSON with file context and cause
      await writeFile(join(dir, "monitors.json"), "{ invalid json");
      await assert.rejects(
        prepareProject({ rootDir: dir, local: true }),
        (error: unknown) =>
          error instanceof Error &&
          error.message.includes("monitors.json") &&
          error.cause instanceof SyntaxError,
      );

      await writeFile(
        join(dir, "monitors.json"),
        JSON.stringify({
          ...config,
          pages: [{ ...firstPage, template: "missing-theme" }],
        }),
      );
      await assert.rejects(
        prepareProject({ rootDir: dir, local: true }),
        /unknown template "missing-theme"/i,
      );

      await writeFile(
        join(dir, "monitors.json"),
        JSON.stringify({
          ...config,
          pages: [{ ...firstPage, groups: ["missing-group"] }],
        }),
      );
      await assert.rejects(
        prepareProject({ rootDir: dir, local: true }),
        /group "missing-group" which has no monitors/i,
      );

      await writeFile(
        join(dir, "monitors.json"),
        JSON.stringify({
          ...config,
          alerts: [
            { id: "bad-adapter", adapter: "sms", url: envRef("SMS_URL"), monitors: ["app"] },
          ],
        }),
      );
      await assert.rejects(prepareProject({ rootDir: dir, local: true }), /unknown adapter "sms"/i);

      await writeFile(
        join(dir, "monitors.json"),
        JSON.stringify({
          ...config,
          alerts: [
            {
              id: "bad-mon",
              adapter: "slack",
              url: envRef("SLACK_URL"),
              monitors: ["missing-mon"],
            },
          ],
        }),
      );
      await assert.rejects(
        prepareProject({ rootDir: dir, local: true }),
        /unknown monitor "missing-mon"/i,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("generates wrangler.jsonc with custom_domain routes, cron, and D1 binding", () => {
    const config = parseConfig({
      worker: { name: "fyr", databaseName: "fyr-db" },
      pages: [
        { host: "status.alpha.example", title: "Alpha", groups: ["alpha"] },
        { host: "status.beta.example", title: "Beta", groups: ["beta"] },
      ],
      monitors: [
        { id: "alpha", name: "API", group: "alpha", url: "https://alpha.example/healthz" },
        { id: "beta", name: "App", group: "beta", url: "https://beta.example/healthz" },
      ],
    });
    const wrangler = buildWranglerConfig(config, {
      databaseId: "00000000-0000-0000-0000-000000000000",
      includeRoutes: true,
    });
    assert.deepEqual(wrangler.routes, [
      { pattern: "status.alpha.example", custom_domain: true },
      { pattern: "status.beta.example", custom_domain: true },
    ]);
    assert.deepEqual(wrangler.d1_databases, [
      {
        binding: "DB",
        database_name: "fyr-db",
        migrations_dir: "../migrations",
        database_id: "00000000-0000-0000-0000-000000000000",
      },
    ]);
    assert.deepEqual(wrangler.assets, {
      directory: "./assets",
      run_worker_first: ["/", "/api/*", "/badge.svg"],
    });
    assert.equal(wrangler.workers_dev, false);
    assert.equal(wrangler.preview_urls, false);
    assert.deepEqual(wrangler.compatibility_flags, ["global_fetch_strictly_public"]);
    assert.deepEqual(wrangler.triggers, { crons: ["*/5 * * * *"] });

    const localWrangler = buildWranglerConfig(config, { includeRoutes: false });
    assert.deepEqual(localWrangler.compatibility_flags, ["global_fetch_strictly_public"]);
    assert.equal("routes" in localWrangler, false);
    assert.equal("database_id" in localWrangler.d1_databases[0], false);

    // Hostless workers.dev-only config enables workers_dev and omits empty routes
    const workersDevOnly = parseConfig({
      worker: { name: "fyr-dev", databaseName: "fyr-db" },
      pages: [{ title: "Workers Demo", groups: ["core"] }],
      monitors: [{ id: "web", name: "Web", group: "core", url: "https://example.com" }],
    });
    const workersDevWrangler = buildWranglerConfig(workersDevOnly, {
      databaseId: "00000000-0000-0000-0000-000000000000",
      includeRoutes: true,
    });
    assert.equal(workersDevWrangler.workers_dev, true);
    assert.equal("routes" in workersDevWrangler, false);

    // Mixed config enables workers_dev AND emits custom_domain routes for hostful pages
    const mixedConfig = parseConfig({
      worker: { name: "fyr-mixed", databaseName: "fyr-db" },
      pages: [
        { title: "Workers Demo", groups: ["core"] },
        { host: "status.alpha.example", title: "Alpha", groups: ["core"] },
      ],
      monitors: [{ id: "web", name: "Web", group: "core", url: "https://example.com" }],
    });
    const mixedWrangler = buildWranglerConfig(mixedConfig, { includeRoutes: true });
    assert.equal(mixedWrangler.workers_dev, true);
    assert.deepEqual(mixedWrangler.routes, [
      { pattern: "status.alpha.example", custom_domain: true },
    ]);
  });
});
