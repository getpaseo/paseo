import { describe, expect, it } from "vitest";
import { parseMarkdown } from "react-native-enriched-markdown/src/web/parseMarkdown";
import type { ASTNode } from "react-native-enriched-markdown/src/web/types";
import { prepareMarkdownSource } from "./source";

// A character reference that decodes to a newline inside a table cell must stay inside its cell.
// prepareMarkdownSource decodes the reference into a literal newline, which ends the row.

const REPLY = [
  "| # | Item | Status |",
  "|---|---|---|",
  "| 1 | First | open |",
  "| 2 | Second&#10;line | open |",
  "| 3 | Third | open |",
].join("\n");

async function bodyRows(source: string): Promise<ASTNode[]> {
  const tree = await parseMarkdown(prepareMarkdownSource(source).render(), {
    hardSoftBreaks: true,
    latexMath: false,
  });
  const table = tree.children?.find((node) => node.type === "Table");
  return table?.children?.find((node) => node.type === "TableBody")?.children ?? [];
}

describe("table cell with a newline character reference", () => {
  it.each(["&#10;", "&#x0A;", "&NewLine;"])("keeps %s inside its cell", async (reference) => {
    const rows = await bodyRows(REPLY.replace("&#10;", reference));

    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.children).toHaveLength(3);
  });
});
