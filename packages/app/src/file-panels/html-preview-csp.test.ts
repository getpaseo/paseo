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

  it("keeps the closed policy when no origins are given", () => {
    expect(withPreviewCsp("<p>x</p>")).toContain("connect-src 'none'");
    expect(withPreviewCsp("<p>x</p>")).not.toContain("https://");
  });

  it("opens only the origins it is handed and puts host head markup after the policy", () => {
    const output = withPreviewCsp("<p>x</p>", {
      origins: {
        resourceSources: ["https://cdn.example.com"],
        connectSources: ["wss://a.example.com"],
      },
      head: "<style>x{}</style>",
    });
    expect(output).toContain(
      "script-src 'unsafe-inline' 'unsafe-eval' blob: https://cdn.example.com;",
    );
    expect(output).toContain("connect-src wss://a.example.com;");
    expect(output.indexOf("Content-Security-Policy")).toBeLessThan(
      output.indexOf("<style>x{}</style>"),
    );
    expect(output.endsWith("<style>x{}</style><p>x</p>")).toBe(true);
  });

  it("refuses unvalidated origin sources containing CSP separators or quotes", () => {
    expect(() =>
      withPreviewCsp("<p>x</p>", {
        origins: { resourceSources: ['https://example.com"'] },
      }),
    ).toThrow();
    expect(() =>
      withPreviewCsp("<p>x</p>", {
        origins: { connectSources: ["https://example.com; script-src *"] },
      }),
    ).toThrow();
    expect(() =>
      withPreviewCsp("<p>x</p>", {
        origins: { resourceSources: ["https://a.example https://b.example"] },
      }),
    ).toThrow();
  });
});
