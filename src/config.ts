import schema from "../monitors.schema.json" with { type: "json" };

export interface WorkerConfig {
  readonly name: string;
  readonly databaseName: string;
  readonly pruneHistory?: boolean;
}

interface ProbeSettings {
  readonly intervalMinutes: number;
  readonly timeoutMs: number;
  readonly failureThreshold: number;
}

export interface DefaultsConfig extends ProbeSettings {
  readonly userAgent: string;
}

export interface PageConfig {
  readonly host?: string;
  readonly title: string;
  readonly siteUrl?: string;
  readonly template: string;
  readonly groups: readonly string[];
}

export interface ExpectConfig {
  readonly status: number;
  readonly bodyContains?: string;
  readonly json?: Readonly<Record<string, unknown>>;
}

export interface MonitorConfig extends ProbeSettings {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly group: string;
  readonly url: string;
  readonly method: "GET" | "HEAD";
  readonly followRedirects: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly expect: ExpectConfig;
}

export interface AlertConfig {
  readonly id: string;
  readonly adapter: string;
  readonly urlEnv: string;
  readonly monitors: readonly string[];
}

export interface Config {
  readonly worker: WorkerConfig;
  readonly defaults: DefaultsConfig;
  readonly pages: readonly PageConfig[];
  readonly monitors: readonly MonitorConfig[];
  readonly alerts: readonly AlertConfig[];
}

export interface ConfigIntegrityReport {
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

const DEFAULTS: DefaultsConfig = {
  intervalMinutes: 5,
  timeoutMs: 8000,
  failureThreshold: 2,
  userAgent: "fyr-monitor/1.0",
};
const DEFAULT_TEMPLATE = "default";
export const D1_BINDING_NAME = "DB";

// The CLI reads field names, patterns and limits from the same schema as editors.
// The Worker consumes the parsed config and imports only types from this module.
const fields = schema.properties;
const workerFields = fields.worker.properties;
const pageFields = fields.pages.items.properties;
const monitorFields = fields.monitors.items.properties;
const alertFields = fields.alerts.items.properties;
const WORKER_NAME_PATTERN = new RegExp(workerFields.name.pattern);
const DB_NAME_PATTERN = new RegExp(workerFields.databaseName.pattern);
const HOST_PATTERN = new RegExp(pageFields.host.pattern);
const ID_PATTERN = new RegExp(monitorFields.id.pattern);
const ALERT_URL_ENV_PATTERN = new RegExp(alertFields.url.pattern);
const FORBIDDEN_HEADER_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HEADER_CONTROL_CHARS = /[\r\n\0]/;

function readObject(
  value: unknown,
  label: string,
  properties?: object,
  expected = "an object",
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be ${expected}`);
  }
  if (properties) {
    const unknown = Object.keys(value).filter((key) => !Object.hasOwn(properties, key));
    if (unknown.length > 0) {
      const keys = unknown.map((key) => `"${key}"`).join(", ");
      throw new Error(`${label} has unknown key${unknown.length === 1 ? "" : "s"}: ${keys}`);
    }
  }
  return value as Record<string, unknown>;
}

function readNonEmptyArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${label} must be a non-empty array`);
  }
  return value;
}

function readString(value: unknown, label: string): string {
  return readUntrimmedString(value, label).trim();
}

function readUntrimmedString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function assertValidHeader(name: string, value: string, label: string): void {
  if (FORBIDDEN_HEADER_KEYS.has(name) || HEADER_CONTROL_CHARS.test(name)) {
    throw new Error(`${label} has invalid header name "${name}"`);
  }
  if (HEADER_CONTROL_CHARS.test(value)) {
    throw new Error(`${label} must not contain control characters`);
  }
  try {
    new Headers([[name, value]]);
  } catch {
    throw new Error(`${label} is not a valid HTTP header`);
  }
}

function readMatch(value: unknown, label: string, pattern: RegExp, detail?: string): string {
  const str = readString(value, label);
  if (!pattern.test(str)) {
    throw new Error(detail ? `${label} must be ${detail}` : `${label} must match ${pattern}`);
  }
  return str;
}

function readBoolean(value: unknown, label: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function readInteger(
  value: unknown,
  label: string,
  { minimum, maximum }: { minimum: number; maximum: number },
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function readProbeSettings(
  obj: Record<string, unknown>,
  label: string,
  defaults: ProbeSettings,
): ProbeSettings {
  const limits = fields.defaults.properties;
  function setting(key: keyof ProbeSettings) {
    return readInteger(obj[key], `${label}.${key}`, limits[key], defaults[key]);
  }
  return {
    intervalMinutes: setting("intervalMinutes"),
    timeoutMs: setting("timeoutMs"),
    failureThreshold: setting("failureThreshold"),
  };
}

function readHttpUrl(value: unknown, label: string): string {
  const raw = readString(value, label);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  return raw;
}

function parseDefaults(raw: unknown): DefaultsConfig {
  if (raw === undefined) return { ...DEFAULTS };
  const obj = readObject(raw, "defaults", fields.defaults.properties);
  const userAgent =
    obj.userAgent === undefined
      ? DEFAULTS.userAgent
      : readString(obj.userAgent, "defaults.userAgent");
  assertValidHeader("user-agent", userAgent, "defaults.userAgent");
  return {
    ...readProbeSettings(obj, "defaults", DEFAULTS),
    userAgent,
  };
}

function readUniqueStrings(value: unknown, label: string, kind: "group" | "monitor id"): string[] {
  const seen = new Set<string>();
  return readNonEmptyArray(value, label).map((item, index) => {
    const path = `${label}[${index}]`;
    const name = kind === "group" ? readString(item, path) : readMatch(item, path, ID_PATTERN);
    if (seen.has(name)) throw new Error(`duplicate ${kind} "${name}" in ${label}`);
    seen.add(name);
    return name;
  });
}

function parsePages(raw: unknown): readonly PageConfig[] {
  const seenHosts = new Set<string | undefined>();
  return readNonEmptyArray(raw, "pages").map((entry, index) => {
    const label = `pages[${index}]`;
    const obj = readObject(entry, label, pageFields);
    const host =
      obj.host === undefined
        ? undefined
        : readMatch(obj.host, `${label}.host`, HOST_PATTERN, "a valid hostname").toLowerCase();
    if (seenHosts.has(host)) {
      throw new Error(
        host === undefined
          ? "at most one page may omit host (workers.dev default)"
          : `duplicate page host: ${host}`,
      );
    }
    seenHosts.add(host);
    const groups = readUniqueStrings(obj.groups, `${label}.groups`, "group");
    return {
      ...(host !== undefined ? { host } : {}),
      title: readString(obj.title, `${label}.title`),
      template:
        obj.template === undefined
          ? DEFAULT_TEMPLATE
          : readString(obj.template, `${label}.template`),
      groups,
      ...(obj.siteUrl !== undefined
        ? { siteUrl: readHttpUrl(obj.siteUrl, `${label}.siteUrl`) }
        : {}),
    };
  });
}

function parseExpect(raw: unknown, label: string): ExpectConfig {
  if (raw === undefined) return { status: 200 };
  const properties = monitorFields.expect.properties;
  const obj = readObject(raw, label, properties);
  return {
    status: readInteger(obj.status, `${label}.status`, properties.status, 200),
    ...(obj.bodyContains !== undefined
      ? { bodyContains: readUntrimmedString(obj.bodyContains, `${label}.bodyContains`) }
      : {}),
    ...(obj.json !== undefined ? { json: readObject(obj.json, `${label}.json`) } : {}),
  };
}

function parseHeaders(raw: unknown, label: string): Readonly<Record<string, string>> {
  if (raw === undefined) return {};
  const obj = readObject(raw, label);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value !== "string") throw new Error(`${label}.${key} must be a string`);
    assertValidHeader(key, value, `${label}.${key}`);
    result[key] = value;
  }
  return result;
}

function readUniqueId(value: unknown, label: string, kind: "monitor" | "alert", seen: Set<string>) {
  const id = readMatch(value, `${label}.id`, ID_PATTERN);
  if (seen.has(id)) throw new Error(`duplicate ${kind} id: ${id}`);
  seen.add(id);
  return id;
}

function parseMonitor(
  entry: unknown,
  index: number,
  defaults: DefaultsConfig,
  seenIds: Set<string>,
): MonitorConfig {
  const label = `monitors[${index}]`;
  const obj = readObject(entry, label, monitorFields);
  const id = readUniqueId(obj.id, label, "monitor", seenIds);
  const group = readString(obj.group, `${label}.group`);
  const method = obj.method === undefined ? "GET" : obj.method;
  if (method !== "GET" && method !== "HEAD") {
    throw new Error(`${label}.method must be GET or HEAD`);
  }
  const expect = parseExpect(obj.expect, `${label}.expect`);
  if (method === "HEAD" && (expect.bodyContains !== undefined || expect.json !== undefined)) {
    throw new Error(`${label} cannot assert body or json with HEAD`);
  }
  return {
    id,
    name: readString(obj.name, `${label}.name`),
    ...(obj.description !== undefined
      ? { description: readString(obj.description, `${label}.description`) }
      : {}),
    group,
    url: readHttpUrl(obj.url, `${label}.url`),
    method,
    ...readProbeSettings(obj, label, defaults),
    followRedirects: readBoolean(obj.followRedirects, `${label}.followRedirects`),
    headers: parseHeaders(obj.headers, `${label}.headers`),
    expect,
  };
}

function parseMonitors(raw: unknown, defaults: DefaultsConfig): readonly MonitorConfig[] {
  const items = readNonEmptyArray(raw, "monitors");
  const seenIds = new Set<string>();
  return items.map((entry, index) => parseMonitor(entry, index, defaults, seenIds));
}

function parseEnvPlaceholder(raw: unknown, label: string): string {
  const value = readUntrimmedString(raw, label);
  if (!ALERT_URL_ENV_PATTERN.test(value)) {
    throw new Error(
      `${label} must be an env placeholder like "\${ALERT_WEBHOOK_URL}" (never put secret URLs in monitors.json)`,
    );
  }
  const envName = value.slice(2, -1);
  if (envName === D1_BINDING_NAME) {
    throw new Error(`${label} cannot use reserved Worker binding "${envName}"`);
  }
  return envName;
}

function parseAlert(entry: unknown, index: number, seenIds: Set<string>): AlertConfig {
  const label = `alerts[${index}]`;
  const obj = readObject(entry, label, alertFields);
  return {
    id: readUniqueId(obj.id, label, "alert", seenIds),
    adapter: readString(obj.adapter, `${label}.adapter`),
    urlEnv: parseEnvPlaceholder(obj.url, `${label}.url`),
    monitors: readUniqueStrings(obj.monitors, `${label}.monitors`, "monitor id"),
  };
}

function parseAlerts(raw: unknown): readonly AlertConfig[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("alerts must be an array");
  const seenIds = new Set<string>();
  return raw.map((entry, index) => parseAlert(entry, index, seenIds));
}

export function parseConfig(raw: unknown): Config {
  const obj = readObject(raw, "config", fields, "a JSON object");
  if (obj.$schema !== undefined && typeof obj.$schema !== "string") {
    throw new Error("config.$schema must be a string");
  }
  const worker = readObject(obj.worker, "worker", workerFields);
  const name = readMatch(worker.name, "worker.name", WORKER_NAME_PATTERN);
  const databaseName = readMatch(worker.databaseName, "worker.databaseName", DB_NAME_PATTERN);
  const defaults = parseDefaults(obj.defaults);
  const pages = parsePages(obj.pages);
  return {
    worker: {
      name,
      databaseName,
      pruneHistory: readBoolean(worker.pruneHistory, "worker.pruneHistory"),
    },
    defaults,
    pages,
    monitors: parseMonitors(obj.monitors, defaults),
    alerts: parseAlerts(obj.alerts),
  };
}

function validateAlertIntegrity(
  alerts: readonly AlertConfig[],
  monitorIds: ReadonlySet<string>,
  availableAlertAdapters: readonly string[],
  errors: string[],
): void {
  const validAdapters = new Set(availableAlertAdapters);
  const availableSuffix =
    availableAlertAdapters.length > 0 ? ` (available: ${availableAlertAdapters.join(", ")})` : "";
  for (const alert of alerts) {
    if (!validAdapters.has(alert.adapter)) {
      errors.push(`alert "${alert.id}" uses unknown adapter "${alert.adapter}"${availableSuffix}`);
    }
    for (const monitorId of alert.monitors) {
      if (!monitorIds.has(monitorId)) {
        errors.push(`alert "${alert.id}" references unknown monitor "${monitorId}"`);
      }
    }
  }
}

export function validateConfigIntegrity(
  config: Config,
  availableTemplates: readonly string[],
  availableAlertAdapters: readonly string[],
): ConfigIntegrityReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const validTemplates = new Set(availableTemplates);
  const monitorIds = new Set(config.monitors.map((m) => m.id));
  const monitorGroups = new Set(config.monitors.map((m) => m.group));
  const referencedGroups = new Set<string>();

  for (const page of config.pages) {
    const pageLabel = `page "${page.host ?? page.title}"`;
    if (!validTemplates.has(page.template)) {
      errors.push(
        `${pageLabel} uses unknown template "${page.template}" (available: ${availableTemplates.join(", ")})`,
      );
    }
    for (const group of page.groups) {
      referencedGroups.add(group);
      if (!monitorGroups.has(group)) {
        errors.push(`${pageLabel} references group "${group}" which has no monitors`);
      }
    }
  }

  validateAlertIntegrity(config.alerts, monitorIds, availableAlertAdapters, errors);

  for (const monitor of config.monitors) {
    if (!referencedGroups.has(monitor.group)) {
      warnings.push(
        `monitor "${monitor.id}" belongs to group "${monitor.group}" which is not shown on any page`,
      );
    }
  }

  return { errors, warnings };
}
