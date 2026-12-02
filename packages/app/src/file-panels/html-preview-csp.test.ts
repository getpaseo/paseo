import { describe, expect, it } from "vitest";
import { withPreviewCsp } from "./html-preview-csp";

describe("withPreviewCsp", () => {
  it("places the policy before the complete source document", () => {
    const source =
      " <!-- untrusted --!><!doctype html \"'><script>location='https://example.com'</script>";
    const output = withPreviewCsp(source);

    expect(output).toMatch(/^<!doctype html><meta http-equiv="Content-Security-Policy"/);
    expect(output.endsWith(source)).toBe(true);
    expect(output.indexOf("Content-Security-Policy")).toBeLessThan(output.indexOf("<script>"));
  });

  it("keeps the original document intact", () => {
    const source = "<!doctype html><html><head></head><body><h1>Visual plan</h1></body></html>";

    expect(withPreviewCsp(source)).toContain(source);
  });

  it("drops a leading BOM before appending the source", () => {
    const output = withPreviewCsp("﻿<!doctype html><h1>Plan</h1>");

    expect(output.includes("﻿")).toBe(false);
    expect(output).toContain("<!doctype html><h1>Plan</h1>");
  });

  it("refuses remote resources while allowing inline scripts and styles", () => {
    const document = withPreviewCsp("<h1>Plan</h1>");

    expect(document).toContain("default-src 'none'");
    expect(document).toContain("connect-src 'none'");
    expect(document).toContain("form-action 'none'");
    expect(document).toContain("base-uri 'none'");
    expect(document).toContain("frame-src 'none'");
    expect(document).toContain("object-src 'none'");
    expect(document).toContain("script-src 'unsafe-inline'");
    expect(document).toContain("style-src 'unsafe-inline'");
    expect(document).not.toMatch(/script-src[^;]*https:/);
    expect(document).not.toMatch(/img-src[^;]*https:/);
    expect(document).not.toMatch(/connect-src[^;]*https:/);
  });

  it("handles pathological source without parsing it", () => {
    const source = `${"<!--".repeat(10_000)}${'"'.repeat(10_000)}<html></html>`;

    expect(withPreviewCsp(source).endsWith(source)).toBe(true);
  });

  it("runs a head script after the policy and before every script of the file", () => {
    const source = "<script>first()</script>";
    const document = withPreviewCsp(source, "report()");
    const policyEnd = document.indexOf(">", document.indexOf("Content-Security-Policy"));
    expect(document.indexOf("<script>report()</script>")).toBe(policyEnd + 1);
    expect(document.endsWith(source)).toBe(true);
  });

  it("keeps a head script from closing its own element early", () => {
    const document = withPreviewCsp("<p>x</p>", 'post("</script><img src=x>")');
    expect(document).toContain('post("<\\/script><img src=x>")</script><p>x</p>');
  });
});
