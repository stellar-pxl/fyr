import type { SafeHtml } from "../html.ts";
import type { StatusPageView } from "../status.ts";

// Keep existing custom templates compatible with the original import path.
export type {
  DayBucket,
  DayStatus,
  MonitorStatus as ServiceStatus,
  OverallStatus,
  ServiceView,
  StatusPageView,
} from "../status.ts";

export const FALLBACK_ICON_URL = "/icons/fyr-default.svg";

export interface InlineAssetHashes {
  readonly style: string | null;
  readonly script: string | null;
}

export interface TemplateRenderContext {
  readonly iconUrl: string;
  readonly siteUrl: string | null;
}

export interface TemplateDefinition {
  readonly themeColor?: string;
  readonly css?: string;
  readonly script?: string;
  readonly renderBody: (view: StatusPageView, context: TemplateRenderContext) => SafeHtml;
}

export interface PageTemplate {
  readonly render: (view: StatusPageView) => string;
  readonly getInlineAssetHashes: () => Promise<InlineAssetHashes>;
}
