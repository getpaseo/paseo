import type { Code, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

export interface ParsedFences {
  tree: Root;
  /**
   * Every fenced block in source order, and whether the line that closes it is in the source. An
   * unclosed fence ends with its quote, its list item or the document. Indented blocks are absent.
   */
  closingLines: ReadonlyMap<Code, boolean>;
}

export function parseFences(markdown: string): ParsedFences {
  const closingLines = new Map<Code, boolean>();
  const tree = fromMarkdown(markdown, {
    mdastExtensions: [
      {
        enter: {
          // The parser enters a fence line for the opening one, and again only for a closing one.
          codeFencedFence() {
            const block = this.stack.findLast((node) => node.type === "code");
            if (block) closingLines.set(block, closingLines.has(block));
          },
        },
      },
    ],
  });
  return { tree, closingLines };
}
