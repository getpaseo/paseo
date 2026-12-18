import { describe, expect, it } from "vitest";
import { MarkdownPreviewSource, parseMarkdownPreviewDocument } from "./document";

describe("parseMarkdownPreviewDocument", () => {
  it("separates YAML front matter from the Markdown body", () => {
    expect(
      parseMarkdownPreviewDocument(`---
name: release-beta
description: Cut a beta release
allowed-tools:
  - Bash
  - Read
---
# Release beta

Ship it.
`),
    ).toEqual({
      prefix:
        "---\nname: release-beta\ndescription: Cut a beta release\nallowed-tools:\n  - Bash\n  - Read\n---\n",
      frontMatter: [
        { key: "name", value: "release-beta" },
        { key: "description", value: "Cut a beta release" },
        { key: "allowed-tools", value: "Bash, Read" },
      ],
      body: "# Release beta\n\nShip it.\n",
    });
  });

  it("formats nested metadata without flattening its meaning", () => {
    expect(
      parseMarkdownPreviewDocument(`---
metadata:
  audience: maintainers
  stable: true
---
Body
`),
    ).toEqual({
      prefix: "---\nmetadata:\n  audience: maintainers\n  stable: true\n---\n",
      frontMatter: [{ key: "metadata", value: "audience: maintainers\nstable: true" }],
      body: "Body\n",
    });
  });

  it("leaves the document intact when front matter is invalid", () => {
    const source = `---
name: [broken
---
Body
`;

    expect(parseMarkdownPreviewDocument(source)).toEqual({
      prefix: "",
      frontMatter: [],
      body: source,
    });
  });

  it("leaves the document intact when YAML conversion rejects excessive aliases", () => {
    const aliases = Array.from({ length: 101 }, () => "*item").join(", ");
    const source = `---
item: &item value
items: [${aliases}]
---
Body
`;

    expect(parseMarkdownPreviewDocument(source)).toEqual({
      prefix: "",
      frontMatter: [],
      body: source,
    });
  });

  it("does not treat a thematic break inside the document as front matter", () => {
    const source = `Introduction

---

Body
`;

    expect(parseMarkdownPreviewDocument(source)).toEqual({
      prefix: "",
      frontMatter: [],
      body: source,
    });
  });

  describe("prefix", () => {
    const sources = {
      "byte order mark and front matter": "\uFEFF---\r\ntitle: Notes\r\n---\r\n# Notes\r\n",
      "byte order mark only": "\uFEFF# Notes\n",
      "front matter only": "---\ntitle: Notes\n---",
      "front matter without a trailing newline": "---\ntitle: Notes\n---\nBody",
      "empty file": "",
      "invalid front matter after a byte order mark": "\uFEFF---\nname: [broken\n---\nBody\n",
    };

    for (const [name, source] of Object.entries(sources)) {
      it(`splits the source losslessly: ${name}`, () => {
        const document = parseMarkdownPreviewDocument(source);
        expect(document.prefix + document.body).toBe(source);
      });
    }

    it("keeps the byte order mark and the front matter out of the body", () => {
      const document = parseMarkdownPreviewDocument("\uFEFF---\ntitle: Notes\n---\n# Notes\n");
      expect(document).toEqual({
        prefix: "\uFEFF---\ntitle: Notes\n---\n",
        frontMatter: [{ key: "title", value: "Notes" }],
        body: "# Notes\n",
      });
    });

    it("keeps a byte order mark out of the body without front matter", () => {
      expect(parseMarkdownPreviewDocument("\uFEFF# Notes\n")).toMatchObject({
        prefix: "\uFEFF",
        body: "# Notes\n",
      });
    });
  });
});

describe("MarkdownPreviewSource", () => {
  it("starts a body after front matter that ends the file on a line of its own", () => {
    const preview = new MarkdownPreviewSource();
    expect(preview.documentOf("---\ntitle: Notes\n---").body).toBe("");
    expect(preview.write({ body: "Hello\n", lineSeparator: "\n" })).toBe(
      "---\ntitle: Notes\n---\nHello\n",
    );
  });

  it("writes the arrived source again when the body comes back to it", () => {
    const preview = new MarkdownPreviewSource();
    preview.documentOf("---\ntitle: Notes\n---");
    const edited = preview.write({ body: "Hello\n", lineSeparator: "\n" });
    expect(preview.documentOf(edited)).toMatchObject({
      prefix: "---\ntitle: Notes\n---",
      body: "Hello\n",
    });
    expect(preview.write({ body: "", lineSeparator: "\n" })).toBe("---\ntitle: Notes\n---");
  });

  it("reads a source it did not write again", () => {
    const preview = new MarkdownPreviewSource();
    preview.documentOf("---\ntitle: Notes\n---");
    preview.write({ body: "Hello\n", lineSeparator: "\n" });
    expect(preview.documentOf("---\ntitle: New\n---\nOther\n")).toMatchObject({
      prefix: "---\ntitle: New\n---\n",
      body: "Other\n",
    });
  });

  it("keeps the prefix as it is when it already ends its line", () => {
    const framed = new MarkdownPreviewSource();
    framed.documentOf("---\r\ntitle: Notes\r\n---\r\nOld\r\n");
    expect(framed.write({ body: "New\r\n", lineSeparator: "\r\n" })).toBe(
      "---\r\ntitle: Notes\r\n---\r\nNew\r\n",
    );
    const marked = new MarkdownPreviewSource();
    marked.documentOf("\uFEFFOld\n");
    expect(marked.write({ body: "New\n", lineSeparator: "\n" })).toBe("\uFEFFNew\n");
  });
});
