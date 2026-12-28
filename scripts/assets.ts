import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { PageConfig } from "../src/config.ts";
import { pageIconKey } from "../src/pages.ts";
import { FALLBACK_ICON_URL } from "../src/templates/types.ts";

const ICON_EXTENSIONS = ["svg", "png", "ico", "webp"];
const FALLBACK_ICON_FILE = basename(FALLBACK_ICON_URL);

const FALLBACK_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#111214"/><circle cx="16" cy="16" r="6" fill="#32d74b"/><circle cx="16" cy="16" r="10.5" fill="none" stroke="#32d74b" stroke-opacity="0.35" stroke-width="1.5"/></svg>`;

const ROBOTS_TXT = `User-agent: *
Allow: /
Disallow: /api/
`;

const STATIC_HEADERS = `/icons/*
  Cache-Control: public, max-age=31536000, immutable
  Content-Security-Policy: default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'; sandbox
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  X-Robots-Tag: noindex
  Referrer-Policy: no-referrer

/robots.txt
  Cache-Control: public, max-age=86400
  Content-Security-Policy: default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: no-referrer
`;

interface PreparedIconBase {
  readonly key: string;
  readonly host?: string;
  readonly filename: string;
  readonly publicPath: string;
}

export type PreparedIcon =
  | (PreparedIconBase & { readonly source: "custom" | "template"; readonly sourcePath: string })
  | (PreparedIconBase & { readonly source: "fallback" });

export function resolvePageIcon(page: PageConfig, rootDir: string): PreparedIcon {
  const key = pageIconKey(page);
  const hostField = page.host !== undefined ? { host: page.host } : {};
  const baseSlug = toHostSlug(key) || "icon";
  const iconsBaseDir = resolve(rootDir, "icons");

  for (const extension of ICON_EXTENSIONS) {
    const customPath = join(iconsBaseDir, `${key}.${extension}`);
    if (isSafeFileWithin(rootDir, iconsBaseDir, customPath)) {
      const filename = buildHashedIconFilename(baseSlug, extension, customPath);
      return {
        key,
        ...hostField,
        filename,
        publicPath: `/icons/${filename}`,
        sourcePath: customPath,
        source: "custom",
      };
    }
  }

  const templatesBaseDir = resolve(rootDir, "src/templates");
  const templateIconPath = join(templatesBaseDir, page.template, "icon.svg");
  if (isSafeFileWithin(rootDir, templatesBaseDir, templateIconPath)) {
    const filename = buildHashedIconFilename(baseSlug, "svg", templateIconPath);
    return {
      key,
      ...hostField,
      filename,
      publicPath: `/icons/${filename}`,
      sourcePath: templateIconPath,
      source: "template",
    };
  }

  return {
    key,
    ...hostField,
    filename: FALLBACK_ICON_FILE,
    publicPath: FALLBACK_ICON_URL,
    source: "fallback",
  };
}

async function prepareAssetDirectories(generatedDir: string): Promise<string> {
  const assetsDir = join(generatedDir, "assets");
  const iconsDir = join(assetsDir, "icons");

  await rm(assetsDir, { recursive: true, force: true });
  await mkdir(iconsDir, { recursive: true });
  await Promise.all([
    writeFile(join(iconsDir, FALLBACK_ICON_FILE), FALLBACK_ICON_SVG, "utf8"),
    writeFile(join(assetsDir, "robots.txt"), ROBOTS_TXT, "utf8"),
    writeFile(join(assetsDir, "_headers"), STATIC_HEADERS, "utf8"),
  ]);
  return iconsDir;
}

export async function preparePageIcons(
  pages: readonly PageConfig[],
  rootDir: string,
  generatedDir: string,
): Promise<readonly PreparedIcon[]> {
  const iconsDir = await prepareAssetDirectories(generatedDir);
  const icons = pages.map((page) => resolvePageIcon(page, rootDir));
  const copied = new Set<string>();
  const copyOperations: Promise<void>[] = [];

  for (const icon of icons) {
    if (icon.source === "fallback" || copied.has(icon.filename)) continue;
    copied.add(icon.filename);
    copyOperations.push(copyFile(icon.sourcePath, join(iconsDir, icon.filename)));
  }

  await Promise.all(copyOperations);

  return icons;
}

function buildHashedIconFilename(baseSlug: string, extension: string, sourcePath: string): string {
  const contentHash = createHash("sha256")
    .update(readFileSync(sourcePath))
    .digest("hex")
    .slice(0, 8);
  return `${baseSlug}-${contentHash}.${extension}`;
}

function toHostSlug(host: string): string {
  return host
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join("-");
}

function isPathInside(baseDir: string, candidatePath: string): boolean {
  const prefix = baseDir.endsWith(sep) ? baseDir : `${baseDir}${sep}`;
  return candidatePath !== baseDir && candidatePath.startsWith(prefix);
}

function isSafeFileWithin(rootDir: string, baseDir: string, candidatePath: string): boolean {
  const resolvedBase = resolve(baseDir);
  const resolvedCandidate = resolve(candidatePath);
  if (!isPathInside(resolvedBase, resolvedCandidate)) {
    return false;
  }
  try {
    if (!lstatSync(resolvedBase).isDirectory()) return false;
    let dir = dirname(resolvedCandidate);
    while (isPathInside(resolvedBase, dir)) {
      if (!lstatSync(dir).isDirectory()) return false;
      dir = dirname(dir);
    }
    if (!lstatSync(resolvedCandidate).isFile()) return false;
    const realBase = realpathSync(resolvedBase);
    if (!isPathInside(realpathSync(rootDir), realBase)) return false;
    return isPathInside(realBase, realpathSync(resolvedCandidate));
  } catch {
    return false;
  }
}
