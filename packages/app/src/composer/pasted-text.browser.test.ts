import { describe, expect, it } from "vitest";
import { createMarkdownClipboardContent } from "@/utils/rich-clipboard";
import { convertLinkedPasteToMarkdown } from "./pasted-text.web";

describe("pasted prompt links", () => {
  it.each([
    "https://example.com/1",
    "https://example.com/日本語",
    "<https://example.com/a b>",
    "https://例え.テスト/issue",
  ])("keeps complete Markdown from Copy with destination %s", (destination) => {
    const source = `| Resource | Status |\n| --- | --- |\n| [issue](${destination}) | ~~closed~~ |`;
    const content = createMarkdownClipboardContent(source);
    expect(convertLinkedPasteToMarkdown(content.html, content.plainText)).toBeNull();
  });

  it("converts external links when plain text names the resource but omits a destination", () => {
    expect(
      convertLinkedPasteToMarkdown(
        '<a href="https://example.com/%E6%97%A5%E6%9C%AC%E8%AA%9E">日本語</a> and <a href="https://example.com/missing">another</a>',
        "[日本語](https://example.com/日本語) and another",
      ),
    ).toBe(
      "[日本語](https://example.com/%E6%97%A5%E6%9C%AC%E8%AA%9E) and [another](https://example.com/missing)",
    );
  });

  it("preserves a labeled resource URL as Markdown", () => {
    expect(
      convertLinkedPasteToMarkdown(
        'Hey can you take a look at <a href="https://example.com/issues/39150">this FR</a> and...',
        "Hey can you take a look at this FR and...",
      ),
    ).toBe("Hey can you take a look at [this FR](https://example.com/issues/39150) and...");
  });

  it("preserves external linked table rows and columns", () => {
    expect(
      convertLinkedPasteToMarkdown(
        '<table><thead><tr><th>Resource</th><th>Status</th></tr></thead><tbody><tr><td><a href="https://example.com/issue">Issue</a></td><td>closed</td></tr></tbody></table>',
        "Resource\tStatus\nIssue\tclosed",
      ),
    ).toBe("| Resource | Status |\n| --- | --- |\n| [Issue](https://example.com/issue) | closed |");
  });

  it("keeps table cell separators and line breaks inside their cells", () => {
    expect(
      convertLinkedPasteToMarkdown(
        '<table><tr><th>Resource</th><th>Status</th></tr><tr><td><a href="https://example.com/issue">Issue | tracker</a></td><td>closed<br>today</td></tr></table>',
        "Resource\tStatus\nIssue | tracker\tclosed today",
      ),
    ).toBe(
      "| Resource | Status |\n| --- | --- |\n| [Issue \\| tracker](https://example.com/issue) | closed<br>today |",
    );
  });

  it("pastes a headerless table as readable text with links and row breaks", () => {
    expect(
      convertLinkedPasteToMarkdown(
        '<table><tbody><tr><td><a href="https://example.com/issue">Issue</a></td><td>closed</td></tr><tr><td>Other</td><td>open</td></tr></tbody></table>',
        "Issue\tclosed\nOther\topen",
      ),
    ).toBe("[Issue](https://example.com/issue) closed\nOther open");
  });

  it("pastes a headerless email table as text instead of the markup", () => {
    expect(
      convertLinkedPasteToMarkdown(
        '<table style="width:544px"><tbody><tr><td>Workflow failed</td></tr><tr><td><a href="https://example.com/run">View run</a></td></tr></tbody></table>',
        "Workflow failed\nView run",
      ),
    ).toBe("Workflow failed\n[View run](https://example.com/run)");
  });

  it("keeps a headerless table caption's text and link", () => {
    expect(
      convertLinkedPasteToMarkdown(
        '<table><caption><a href="https://example.com/caption">Report title</a></caption><tbody><tr><td>Body</td></tr></tbody></table>',
        "Report title\nBody",
      ),
    ).toBe("[Report title](https://example.com/caption)\nBody");
  });

  it("converts a nested headerless table once per level", () => {
    const depth = 12;
    let html = '<a href="https://example.com/deep">deep</a>';
    for (let level = 0; level < depth; level += 1) {
      html = `<table><tbody><tr><td>${html}</td></tr></tbody></table>`;
    }
    const descriptor = Object.getOwnPropertyDescriptor(HTMLTableElement.prototype, "rows")!;
    let tableReads = 0;
    Object.defineProperty(HTMLTableElement.prototype, "rows", {
      configurable: true,
      get(this: HTMLTableElement) {
        tableReads += 1;
        return descriptor.get!.call(this);
      },
    });
    try {
      expect(convertLinkedPasteToMarkdown(html, "deep")).toBe("[deep](https://example.com/deep)");
    } finally {
      Object.defineProperty(HTMLTableElement.prototype, "rows", descriptor);
    }
    expect(tableReads).toBeLessThanOrEqual(depth * 8);
  });

  it.each([
    ["<table></table>", ""],
    ["<table><caption>Context</caption></table>", "\n\nContext"],
  ])("keeps surrounding links when a table has no rows: %s", (table, caption) => {
    expect(
      convertLinkedPasteToMarkdown(`<a href="https://example.com/">Issue</a>${table}`, "Issue"),
    ).toBe(`[Issue](https://example.com/)${caption}`);
  });

  it("leaves plain text and rich text without links as pasted", () => {
    expect(convertLinkedPasteToMarkdown("", "[link](https://example.com)")).toBeNull();
    expect(convertLinkedPasteToMarkdown(null, "[link](https://example.com)")).toBeNull();
    expect(convertLinkedPasteToMarkdown("<b>hello</b>", "hello")).toBeNull();
  });

  it("keeps paragraphs and multiple links", () => {
    expect(
      convertLinkedPasteToMarkdown(
        '<p>See <a href="https://example.com/a">one</a></p><p>and <a href="https://example.com/b">two</a></p>',
        "See one\n\nand two",
      ),
    ).toBe("See [one](https://example.com/a)\n\nand [two](https://example.com/b)");
  });
});

describe("page-sized clipboard paste", () => {
  const links = (count: number) =>
    Array.from(
      { length: count },
      (_, index) => `<a href="https://example.com/${index}">link ${index}</a>`,
    ).join(" ");

  it("pastes plain text for a full-page copy with page navigation links", () => {
    // A full-page copy from a browser measured 406,715 bytes of HTML with 114 links, and
    // 3,896 bytes of plain text.
    const html = `<nav>${links(114)}</nav><main>${"Page text ".repeat(40_000)}</main>`;
    expect(html.length).toBeGreaterThan(400_000);
    expect(
      convertLinkedPasteToMarkdown(html, "Skip to content\nNone selected\nPage text"),
    ).toBeNull();
  });

  it("pastes plain text when the HTML carries more than 20 link destinations", () => {
    expect(convertLinkedPasteToMarkdown(links(21), "link 0")).toBeNull();
  });

  it("pastes plain text for HTML past the page size limit even with one link", () => {
    const html = `<a href="https://example.com/run">View run</a> ${"Page text ".repeat(10_000)}`;
    expect(html.length).toBeGreaterThan(100_000);
    expect(convertLinkedPasteToMarkdown(html, "View run\nPage text")).toBeNull();
  });

  it("still converts a fragment within the page limits", () => {
    expect(convertLinkedPasteToMarkdown(links(20), "link 0")).toBe(
      Array.from(
        { length: 20 },
        (_, index) => `[link ${index}](https://example.com/${index})`,
      ).join(" "),
    );
    const html = `<a href="https://example.com/run">View run</a> ${"Page text ".repeat(9_000)}`;
    expect(html.length).toBeLessThanOrEqual(100_000);
    expect(convertLinkedPasteToMarkdown(html, "View run\nPage text")).toContain(
      "[View run](https://example.com/run)",
    );
  });
});
