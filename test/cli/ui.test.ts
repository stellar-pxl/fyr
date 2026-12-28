import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  createUi,
  formatDuration,
  sanitizeTerminalText,
  truncateId,
  ui,
} from "../../scripts/ui.ts";

describe("CLI UI helpers", () => {
  it("truncates long IDs safely after sanitizing while leaving short IDs intact", () => {
    assert.equal(truncateId("short"), "short");
    assert.equal(truncateId("12345678901234"), "12345678901234");
    assert.equal(truncateId("123456789012345"), "123456…2345");
    assert.equal(truncateId("0123456789abcdef0123456789abcdef"), "012345…cdef");
    assert.equal(truncateId("1234567890\u001b[31m"), "1234567890");
  });

  it("formats durations cleanly across millisecond, second, and invalid boundaries", () => {
    assert.equal(formatDuration(0), "0ms");
    assert.equal(formatDuration(-42), "0ms");
    assert.equal(formatDuration(Number.NaN), "0ms");
    assert.equal(formatDuration(Number.POSITIVE_INFINITY), "0ms");
    assert.equal(formatDuration(450), "450ms");
    assert.equal(formatDuration(999.4), "999ms");
    assert.equal(formatDuration(999.6), "1.0s");
    assert.equal(formatDuration(2450), "2.5s");
  });

  it("sanitizes ANSI escapes, BiDi overrides, and control characters while preserving UTF-8", () => {
    assert.equal(sanitizeTerminalText("\u001b[31mfake red\u001b[0m"), "fake red");
    assert.equal(
      sanitizeTerminalText("line1\nline2\r\t\u2028item\x00\x7f\u009b\u202e!"),
      "line1 line2   item!",
    );
    assert.equal(sanitizeTerminalText("fyr · status … 🚀"), "fyr · status … 🚀");
  });

  it("renders structured header, section, status, and summary output via injected sink", () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const cli = createUi({
      log: (line) => stdout.push(stripVTControlCharacters(line)),
      error: (line) => stderr.push(stripVTControlCharacters(line)),
    });

    cli.header("fyr · deploy", "dry-run");
    cli.header("fyr · plain");
    cli.section("Preflight");
    cli.ok("monitors.json", "2 pages · 4 monitors");
    cli.ok("label-longer-than-twenty-four-chars", "still spaced");
    cli.warn("checks", "skipped");
    cli.fail("worker", "failed");
    cli.summary("Empty summary", []);
    cli.summary("Dry run passed", [
      ["Worker", "fyr"],
      ["Longer Label Name", "https://status.example.com"],
    ] as const);

    assert.ok(stdout.some((line) => line.includes("fyr · deploy  dry-run")));
    assert.ok(stdout.some((line) => line.includes("fyr · plain") && !line.includes("  undefined")));
    assert.ok(stdout.some((line) => line.includes("● Preflight")));
    assert.ok(stdout.some((line) => line.includes("✓ monitors.json") && line.includes("2 pages")));
    assert.ok(
      stdout.some((line) => line.includes("label-longer-than-twenty-four-chars still spaced")),
    );
    assert.ok(stdout.some((line) => line.includes("⚠ checks") && line.includes("skipped")));
    assert.ok(stdout.some((line) => line.includes("✓ Empty summary")));
    assert.ok(stdout.some((line) => line.includes("✓ Dry run passed")));
    assert.ok(
      stdout.some((line) => line.includes("Longer Label Name   https://status.example.com")),
    );
    assert.equal(stderr.length, 1);
    assert.ok(stderr[0]?.includes("✗ worker") && stderr[0]?.includes("failed"));
    assert.equal(typeof ui.header, "function");
  });

  it("strips injected VT and OSC sequences across all UI methods without sink post-processing", () => {
    const rawOut: string[] = [];
    const rawErr: string[] = [];
    const cli = createUi({
      log: (line) => rawOut.push(line),
      error: (line) => rawErr.push(line),
    });

    const clearScreen = "\u001b[2J";
    const oscLink = "\u001b]8;;https://evil.example\u0007click\u001b]8;;\u0007";

    cli.header(`title${clearScreen}`, `sub${oscLink}`);
    cli.section(`sec${clearScreen}`);
    cli.ok(`lbl${clearScreen}`, `det${oscLink}`);
    cli.warn(`wlbl${clearScreen}`, `wdet${oscLink}`);
    cli.fail(`flbl${clearScreen}`, `fdet\n${oscLink}`);
    cli.summary(`sum${clearScreen}`, [[`k${clearScreen}`, `v${oscLink}`]]);

    const combined = [...rawOut, ...rawErr].join("\n");
    assert.equal(combined.includes(clearScreen), false);
    assert.equal(combined.includes("https://evil.example"), false);
    assert.ok(combined.includes("click"));
  });
});
