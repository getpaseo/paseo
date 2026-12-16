import { describe, expect, it } from "vitest";
import { buildHttpErrorPageScript, shouldShowHttpErrorPage } from "./auth-error-page";

describe("HTTP error page", () => {
  it("is used for 401 responses only", () => {
    expect(shouldShowHttpErrorPage({ httpResponseCode: 401 })).toBe(true);
    expect(shouldShowHttpErrorPage({ httpResponseCode: 200 })).toBe(false);
    expect(shouldShowHttpErrorPage({ httpResponseCode: 404 })).toBe(false);
  });

  it("passes the site's text as data, never as markup", () => {
    const script = buildHttpErrorPageScript({
      url: "https://example.com/a",
      httpResponseCode: 401,
      statusText: '"</script><img src=x onerror=alert(1)>',
    });

    expect(script).not.toContain("innerHTML");
    expect(script).toContain(JSON.stringify('"</script><img src=x onerror=alert(1)>'));
    expect(script).toContain('"host":"example.com"');
  });

  it("only fills a page that has no content of its own", () => {
    const script = buildHttpErrorPageScript({
      url: "https://example.com/a",
      httpResponseCode: 401,
      statusText: "Unauthorized",
    });

    expect(script).toContain("hasContent");
    expect(script).toContain("if (hasContent");
  });

  it("falls back to the raw url when it cannot be parsed", () => {
    const script = buildHttpErrorPageScript({
      url: "not a url",
      httpResponseCode: 401,
      statusText: "",
    });

    expect(script).toContain('"host":"not a url"');
  });
});
