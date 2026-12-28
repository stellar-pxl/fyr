import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { escapeHtml, html, raw } from "../src/html.ts";

describe("html template helper", () => {
  it("escapes special HTML characters in interpolated strings", () => {
    assert.equal(
      escapeHtml(`<a href="x">&'test'</a>`),
      "&lt;a href=&quot;x&quot;&gt;&amp;&#39;test&#39;&lt;/a&gt;",
    );
    const rendered = html`<p title="${`"quoted"`}">${"<script>alert(1)</script>"}</p>`;
    assert.equal(
      rendered.__html,
      `<p title="&quot;quoted&quot;">&lt;script&gt;alert(1)&lt;/script&gt;</p>`,
    );
  });

  it("supports raw SafeHtml, nested arrays, numbers, and falsy values", () => {
    const items = [html`<li>${1}</li>`, null, undefined, false, html`<li>${"two"}</li>`];
    const rendered = html`<ul>${items}${raw("<!--end-->")}</ul>`;
    assert.equal(rendered.__html, "<ul><li>1</li><li>two</li><!--end--></ul>");
  });

  it("rejects spoofed plain objects with an __html property", () => {
    const spoofed = { __html: "<img src=x onerror=alert(1)>" };
    const rendered = html`<div>${spoofed}</div>`;
    assert.equal(rendered.__html, "<div>[object Object]</div>");
  });
});
