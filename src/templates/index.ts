import { defaultTemplate } from "./default/index.ts";
import type { PageTemplate } from "./types.ts";

const TEMPLATES: ReadonlyMap<string, PageTemplate> = new Map([["default", defaultTemplate]]);

export function getTemplate(name: string): PageTemplate {
  return TEMPLATES.get(name) ?? defaultTemplate;
}

export function listTemplateNames(): readonly string[] {
  return [...TEMPLATES.keys()];
}
