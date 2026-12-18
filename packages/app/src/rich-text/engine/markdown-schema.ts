import type { AnyExtension, JSONContent, MarkdownTokenizer } from "@tiptap/core";
import { Code } from "@tiptap/extension-code";
import { CodeBlock } from "@tiptap/extension-code-block";
import { Heading } from "@tiptap/extension-heading";
import { Image } from "@tiptap/extension-image";
import { OrderedList, TaskItem, TaskList } from "@tiptap/extension-list";
import { Table, TableKit } from "@tiptap/extension-table";
import { Paragraph } from "@tiptap/extension-paragraph";
import { StarterKit } from "@tiptap/starter-kit";

// The Markdown the editor supports, as one schema the headless codec and the mounted editor share,
// so both parse and write a block the same way. Anything outside it keeps the file read-only.

/**
 * Text that would start a different block at the start of a line: a heading, a list item, a thematic
 * break or setext underline, a fence, a table delimiter row.
 */
const BLOCK_START = /^( {0,3})(#{1,6}(?=[ \t]|$)|[-+*](?=[ \t]|$)|[-=*_]+[ \t]*$|`{3,}|~{3,}|\|)/;
const ORDERED_MARKER = /^( {0,3}\d{1,9})([.)])(?=[ \t]|$)/;

/**
 * The upstream writer escapes inline syntax but not text that opens a block, so a typed `# ` or
 * `1. ` would come back as a heading or a list after a reload. Each line that would is escaped,
 * and leading spaces that would make indented code or vanish are kept as a character reference.
 */
export function escapeLineStarts(markdown: string): string {
  return markdown
    .split("\n")
    .map((line, index) => {
      if (index === 0 && /^[ \t]/.test(line)) return `&#32;${line.slice(1)}`;
      return line
        .replace(BLOCK_START, (_, indent: string, marker: string) => `${indent}\\${marker}`)
        .replace(
          ORDERED_MARKER,
          (_, number: string, delimiter: string) => `${number}\\${delimiter}`,
        );
    })
    .join("\n");
}

const MarkdownParagraph = Paragraph.extend({
  parseMarkdown(token, helpers) {
    const tokens = token.tokens ?? [];
    // Upstream lifts an image alone in its paragraph out of it, but images are inline here: the
    // paragraph stays, and the image is drawn as a block from its place on the line.
    if (tokens.length === 1 && tokens[0].type === "image") {
      return helpers.createNode("paragraph", undefined, helpers.parseInline(tokens));
    }
    return this.parent?.(token, helpers) ?? [];
  },
  renderMarkdown(node, helpers, context) {
    const rendered = this.parent?.(node, helpers, context) ?? "";
    return escapeLineStarts(rendered);
  },
});

// A run of `#` that ends a heading line after a space, or is all of it, closes the heading, and a
// reload drops it. Escaping its first `#` keeps it as text.
const CLOSING_SEQUENCE = /(^|[ \t])(#+[ \t]*)$/;

const MarkdownHeading = Heading.extend({
  renderMarkdown(node, helpers, context) {
    const rendered = this.parent?.(node, helpers, context) ?? "";
    const marker = /^#+ /.exec(rendered)?.[0] ?? "";
    const text = rendered.slice(marker.length).replace(CLOSING_SEQUENCE, "$1\\$2");
    return `${marker}${text}`;
  },
});

/** A fence one backtick longer than any run of backticks in the code, so the code cannot close it. */
function fenceFor(code: string): string {
  let longest = 0;
  for (const run of code.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

function codeText(node: JSONContent): string {
  return (node.content ?? []).map((child) => child.text ?? "").join("");
}

// The app sets its interface font on every element that is not marked as a code surface with
// `data-pmono`; code keeps its monospace font only when marked.
const CODE_SURFACE = { "data-pmono": "" };

const MarkdownCodeBlock = CodeBlock.configure({ HTMLAttributes: CODE_SURFACE }).extend({
  renderMarkdown(node) {
    const code = codeText(node);
    const fence = fenceFor(code);
    const language = typeof node.attrs?.language === "string" ? node.attrs.language : "";
    return `${fence}${language}\n${code}\n${fence}`;
  },
});

// Markdown writes code inside bold, italic and links (`**run `npm i`**`), which the upstream mark
// forbids. Allowing the overlap keeps those files editable.
const MarkdownCode = Code.configure({ HTMLAttributes: CODE_SURFACE }).extend({ excludes: "" });

// The upstream ordered-list tokenizer strips one column too few from continuation lines (it leaves
// out the `.` of `1. `), so indented text and code inside a numbered item gain a leading space on
// every reload. It also reads `A.` and `iv.` as list markers, which CommonMark does not. A tokenizer
// that never matches leaves ordered lists to marked's CommonMark list rule, and its items go to the
// list item parser, as bullet list items do.
const MarkdownOrderedList = OrderedList.extend({
  markdownTokenizer: {
    name: "orderedList",
    level: "block",
    start: () => -1,
    tokenize: () => undefined,
  },
  parseMarkdown(token, helpers) {
    if (token.type !== "list" || token.ordered !== true) return [];
    const content = helpers.parseChildren(token.items ?? []);
    const start = typeof token.start === "number" ? token.start : 1;
    if (start === 1) return { type: "orderedList", content };
    return { type: "orderedList", attrs: { start }, content };
  },
});

/**
 * Runs an upstream tokenizer only where its block can start. Marked offers every block tokenizer
 * each position in the document, and the task list and table tokenizers split everything after it
 * into lines first, which makes opening a long file quadratic.
 */
function startingOnly({
  tokenizer,
  canStart,
}: {
  tokenizer: MarkdownTokenizer | undefined;
  canStart: (src: string) => boolean;
}): MarkdownTokenizer {
  if (!tokenizer) throw new Error("The upstream extension no longer tokenizes Markdown");
  return {
    ...tokenizer,
    start: (src) => (canStart(src) ? 0 : -1),
    tokenize: (src, tokens, lexer) => {
      if (!canStart(src)) return undefined;
      return tokenizer.tokenize(src, tokens, lexer);
    },
  };
}

const TASK_ITEM_START = /^\s*[-+*]\s+\[[ xX]\]\s+/;
const FIRST_TWO_LINES = /^([^\n]*)\n([^\n]*)/;
const TABLE_DELIMITER_ROW = /^[ \t|:]*-[ \t|:-]*$/;

/** A header row with a pipe, then a delimiter row with a pipe: the upstream table's own test. */
function startsTable(src: string): boolean {
  const lines = FIRST_TWO_LINES.exec(src);
  if (!lines) return false;
  const [, header, delimiter] = lines;
  return header.includes("|") && delimiter.includes("|") && TABLE_DELIMITER_ROW.test(delimiter);
}

const MarkdownTaskList = TaskList.extend({
  markdownTokenizer: startingOnly({
    tokenizer: TaskList.config.markdownTokenizer,
    canStart: (src) => TASK_ITEM_START.test(src),
  }),
});

const MarkdownTable = Table.extend({
  markdownTokenizer: startingOnly({
    tokenizer: Table.config.markdownTokenizer,
    canStart: startsTable,
  }),
});

// The read-only preview's rule: any destination but script and data URLs, and `file:` only as a
// `file://` URL. A link the mark refuses keeps an empty `href`, so a copied quote would lose it.
const UNSAFE_LINK_DESTINATION = /^(?:javascript|vbscript|data|file(?!:\/\/)):/i;
// Browsers ignore whitespace and control characters inside a scheme, as in `java\tscript:`.
const IGNORED_IN_SCHEME = /[\s\p{Cc}]/gu;

function isSafeLinkDestination(url: string): boolean {
  return !UNSAFE_LINK_DESTINATION.test(url.replace(IGNORED_IN_SCHEME, ""));
}

/** Markdown images sit inside text, as in a table cell or a link. */
export const MarkdownImage = Image.configure({ inline: true });

/** The schema's extensions. The mounted editor passes an image that draws through the caller. */
export function markdownExtensions(image: AnyExtension = MarkdownImage): AnyExtension[] {
  return [
    StarterKit.configure({
      paragraph: false,
      heading: false,
      code: false,
      codeBlock: false,
      orderedList: false,
      underline: false,
      trailingNode: false,
      dropcursor: false,
      link: {
        openOnClick: false,
        autolink: false,
        linkOnPaste: false,
        isAllowedUri: isSafeLinkDestination,
      },
    }),
    MarkdownParagraph,
    MarkdownHeading,
    MarkdownCode,
    MarkdownCodeBlock,
    MarkdownOrderedList,
    TableKit.configure({ table: false }),
    MarkdownTable.configure({ resizable: false, renderWrapper: true }),
    MarkdownTaskList,
    TaskItem.configure({ nested: true }),
    image,
  ];
}

export const MARKDOWN_SCHEMA: readonly AnyExtension[] = markdownExtensions();
