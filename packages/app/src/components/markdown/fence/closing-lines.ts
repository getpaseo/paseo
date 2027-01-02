import type { Code, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";

export interface ParsedFences {
  tree: Root;
  /**
   * Every fenced block in source order, and whether the line that closes it is in the source. An
   * unclosed fence ends with its quote, its list item or the document. Indented blocks are absent.
   */
  closingLines: ReadonlyMap<Code, boolean>;
  /** Opening fence marker sequence (for example `` ``` `` or `~~~`) for each fenced block. */
  openers: ReadonlyMap<Code, string>;
}

export function parseFences(markdown: string): ParsedFences {
  const closingLines = new Map<Code, boolean>();
  const openers = new Map<Code, string>();
  const tree = fromMarkdown(markdown, {
    mdastExtensions: [
      {
        enter: {
          // The parser enters a fence line for the opening one, and again only for a closing one.
          codeFencedFence() {
            const block = this.stack.findLast((node) => node.type === "code");
            if (block) closingLines.set(block, closingLines.has(block));
          },
          codeFencedFenceSequence(token) {
            const block = this.stack.findLast((node) => node.type === "code");
            if (block && !openers.has(block)) {
              openers.set(block, this.sliceSerialize(token));
            }
          },
        },
      },
    ],
  });
  return { tree, closingLines, openers };
}
