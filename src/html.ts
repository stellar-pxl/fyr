const NEEDS_ESCAPE = /[&<>"']/;
const ESCAPE_RE = /[&<>"']/g;

const ESCAPE_MAP: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

class SafeHtmlBox {
  readonly __html: string;

  constructor(value: string) {
    this.__html = value;
  }
}

export type SafeHtml = SafeHtmlBox;

export function escapeHtml(input: string): string {
  if (!NEEDS_ESCAPE.test(input)) return input;
  return input.replace(ESCAPE_RE, (ch) => ESCAPE_MAP[ch] ?? ch);
}

export function raw(htmlString: string): SafeHtml {
  return new SafeHtmlBox(String(htmlString));
}

function renderValue(value: unknown): string {
  if (value === null || value === undefined || value === false) return "";
  if (value instanceof SafeHtmlBox) return value.__html;
  if (Array.isArray(value)) {
    let joined = "";
    for (let i = 0; i < value.length; i++) {
      joined += renderValue(value[i]);
    }
    return joined;
  }
  return escapeHtml(String(value));
}

export function html(strings: TemplateStringsArray, ...values: readonly unknown[]): SafeHtml {
  let out = strings[0] ?? "";
  for (let i = 0; i < values.length; i++) {
    out += renderValue(values[i]) + (strings[i + 1] ?? "");
  }
  return new SafeHtmlBox(out);
}
