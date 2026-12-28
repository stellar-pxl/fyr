import { html, raw } from "../html.ts";
import type { StatusPageView } from "../status.ts";
import { formatPageDescription, safeHttpUrl, safeIconUrl } from "./helpers.ts";
import type {
  InlineAssetHashes,
  PageTemplate,
  TemplateDefinition,
  TemplateRenderContext,
} from "./types.ts";

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

async function sha256Source(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return `'sha256-${toBase64(digest)}'`;
}

const UNSAFE_STYLE_CLOSE = /<\/style/i;
const UNSAFE_SCRIPT_CONTENT = /<\/script|<!--/i;

function normalizeAssetSource(source?: string): string | null {
  return source ? source.replace(/\r\n?/g, "\n") : null;
}

export function defineTemplate(definition: TemplateDefinition): PageTemplate {
  const themeColor = definition.themeColor?.trim() || null;
  const css = normalizeAssetSource(definition.css);
  const script = normalizeAssetSource(definition.script);
  if (css && UNSAFE_STYLE_CLOSE.test(css)) {
    throw new Error('Template CSS must not contain "</style"');
  }
  if (script && UNSAFE_SCRIPT_CONTENT.test(script)) {
    throw new Error('Template script must not contain "</script" or "<!--"');
  }
  let cachedHashes: Promise<InlineAssetHashes> | null = null;

  function render(view: StatusPageView): string {
    const context: TemplateRenderContext = {
      iconUrl: safeIconUrl(view.iconUrl),
      siteUrl: safeHttpUrl(view.siteUrl),
    };
    const pageTitle = `${view.title} Status`;
    const description = formatPageDescription(view);
    const pageUrl = view.host ? safeHttpUrl(`https://${view.host}/`) : null;

    return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />${themeColor ? html`\n<meta name="theme-color" content="${themeColor}" />` : ""}
<title>${pageTitle}</title>
<meta name="description" content="${description}" />
<meta property="og:type" content="website" />
<meta property="og:title" content="${pageTitle}" />
<meta property="og:description" content="${description}" />${pageUrl ? html`\n<meta property="og:url" content="${pageUrl}" />` : ""}
<meta name="twitter:card" content="summary" />
<meta name="twitter:title" content="${pageTitle}" />
<meta name="twitter:description" content="${description}" />
<link rel="icon" href="${context.iconUrl}" />${css ? html`\n<style>${raw(css)}</style>` : ""}
</head>
<body>
${definition.renderBody(view, context)}${script ? html`\n  <script>${raw(script)}</script>` : ""}
</body>
</html>`.__html;
  }

  function getInlineAssetHashes(): Promise<InlineAssetHashes> {
    if (!cachedHashes) {
      cachedHashes = Promise.all([
        css ? sha256Source(css) : Promise.resolve(null),
        script ? sha256Source(script) : Promise.resolve(null),
      ])
        .then(([style, scriptHash]) => ({ style, script: scriptHash }))
        .catch((error) => {
          cachedHashes = null;
          throw error;
        });
    }
    return cachedHashes;
  }

  return { render, getInlineAssetHashes };
}
