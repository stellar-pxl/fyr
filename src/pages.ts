import type { Config, MonitorConfig, PageConfig } from "./config.ts";

const DEFAULT_PAGE_ICON_KEY = "default";
const WORKERS_DEV_SUFFIX = ".workers.dev";

export function pageIconKey(page: PageConfig): string {
  return page.host ?? DEFAULT_PAGE_ICON_KEY;
}

export function isLocalHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1";
}

export function isWorkersDevHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized.length > WORKERS_DEV_SUFFIX.length && normalized.endsWith(WORKERS_DEV_SUFFIX);
}

export function isPreviewHost(hostname: string): boolean {
  return isLocalHost(hostname) || isWorkersDevHost(hostname);
}

export function monitorsForPage(config: Config, page: PageConfig): readonly MonitorConfig[] {
  const groups = new Set(page.groups);
  return config.monitors.filter((monitor) => groups.has(monitor.group));
}
