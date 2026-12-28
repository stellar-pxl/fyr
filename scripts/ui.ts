import { stripVTControlCharacters, styleText } from "node:util";

export type SummaryRow = readonly [key: string, value: string];

export interface UiOutput {
  readonly log: (message: string) => void;
  readonly error: (message: string) => void;
}

export interface CliUi {
  header(title: string, subtitle?: string): void;
  section(title: string): void;
  ok(label: string, detail: string): void;
  warn(label: string, detail: string): void;
  fail(label: string, detail: string): void;
  summary(title: string, rows: readonly SummaryRow[]): void;
}

type StatusColor = "green" | "yellow" | "red" | "dim";

const RULE = "─".repeat(56);

const DEFAULT_OUTPUT: UiOutput = {
  log: (message) => console.log(message),
  error: (message) => console.error(message),
};

const STDOUT_STYLE = { stream: process.stdout } as const;

export function createUi(output: UiOutput = DEFAULT_OUTPUT): CliUi {
  return {
    header(title, subtitle) {
      const cleanTitle = sanitizeTerminalText(title);
      const cleanSubtitle = subtitle ? sanitizeTerminalText(subtitle) : "";
      const suffix = cleanSubtitle ? `  ${styleText("dim", cleanSubtitle, STDOUT_STYLE)}` : "";
      output.log(`\n  ${styleText("bold", cleanTitle, STDOUT_STYLE)}${suffix}`);
      output.log(`  ${styleText("dim", RULE, STDOUT_STYLE)}`);
    },

    section(title) {
      const cleanTitle = sanitizeTerminalText(title);
      output.log(
        `\n  ${styleText("dim", "●", STDOUT_STYLE)} ${styleText("bold", cleanTitle, STDOUT_STYLE)}`,
      );
    },

    ok(label, detail) {
      output.log(formatStatusLine("✓", "green", label, detail, "dim", process.stdout));
    },

    warn(label, detail) {
      output.log(formatStatusLine("⚠", "yellow", label, detail, "yellow", process.stdout));
    },

    fail(label, detail) {
      output.error(formatStatusLine("✗", "red", label, detail, "red", process.stderr));
    },

    summary(title, rows) {
      const cleanTitle = sanitizeTerminalText(title);
      const cleanRows = rows.map(
        ([key, value]): SummaryRow => [sanitizeTerminalText(key), sanitizeTerminalText(value)],
      );
      output.log(`\n  ${styleText("dim", RULE, STDOUT_STYLE)}`);
      output.log(
        `  ${styleText("green", "✓", STDOUT_STYLE)} ${styleText("bold", cleanTitle, STDOUT_STYLE)}\n`,
      );
      const width = Math.max(12, ...cleanRows.map(([key]) => key.length + 2));
      for (const [key, value] of cleanRows) {
        output.log(
          `    ${styleText("dim", key.padEnd(width), STDOUT_STYLE)} ${styleText("cyan", value, STDOUT_STYLE)}`,
        );
      }
      output.log("");
    },
  };
}

export const ui: CliUi = createUi();

export function truncateId(id: string): string {
  const chars = Array.from(sanitizeTerminalText(id));
  if (chars.length <= 14) return chars.join("");
  return `${chars.slice(0, 6).join("")}…${chars.slice(-4).join("")}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  const roundedMs = Math.round(ms);
  if (roundedMs < 1_000) return `${roundedMs}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

export function sanitizeTerminalText(text: string): string {
  const stripped = stripVTControlCharacters(text);
  let result = "";
  for (const ch of stripped) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) {
      result += " ";
    } else if (!isBlockedControlCode(code)) {
      result += ch;
    }
  }
  return result;
}

function isBlockedControlCode(code: number): boolean {
  return (
    code < 0x20 ||
    code === 0x7f ||
    (code >= 0x80 && code <= 0x9f) ||
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function formatStatusLine(
  symbol: string,
  symbolColor: StatusColor,
  label: string,
  detail: string,
  detailColor: StatusColor,
  stream: NodeJS.WriteStream,
): string {
  const cleanLabel = sanitizeTerminalText(label).padEnd(24);
  const cleanDetail = sanitizeTerminalText(detail);
  return `    ${styleText(symbolColor, symbol, { stream })} ${cleanLabel} ${styleText(detailColor, cleanDetail, { stream })}`;
}
