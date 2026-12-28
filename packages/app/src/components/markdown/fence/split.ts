import { decodeString } from "micromark-util-decode-string";
import type { Code, Definition, RootContent } from "mdast";
import type { ReactElement } from "react";
import type { MarkdownPhase } from "@/hooks/use-revealed-text";
import { endsInOpenFence } from "../streaming-stabilize";
import { markdownAfterFence, type CutFence, type FenceContainer } from "./after-fence";
import { parseFences } from "./closing-lines";
import { codeFencePhase, normalizeLanguage, type CodeFenceRegistry } from "./registry";

export type CodeFenceSegment =
  | { kind: "markdown"; key: string; source: string }
  | { kind: "fence"; key: string; element: ReactElement };

const POSSIBLE_FENCE_LABEL = /(?:`{3,}|~{3,})[ \t]*([^ \t\r\n]+)/g;

/** Whether the source can contain a fence in one of the languages. */
function opensFenceIn(markdown: string, languages: readonly string[]): boolean {
  if (languages.length === 0) return false;
  for (const [, label] of markdown.matchAll(POSSIBLE_FENCE_LABEL))
    if (languages.includes(normalizeLanguage(decodeString(label)))) return true;
  return false;
}

/** Where the Markdown before a fence ends: without the indentation and quote marks on its line. */
function endBefore(markdown: string, fence: Code): number {
  const { offset, column } = fence.position!.start;
  const lineStart = offset! - (column - 1);
  return /^[ \t>]*$/.test(markdown.slice(lineStart, offset)) ? lineStart : offset!;
}

function serializeDefinition(node: Definition): string {
  const label = node.identifier.replace(/[\\[\]]/g, "\\$&");
  const url = node.url.replace(/[\\<>]/g, "\\$&");
  const title = node.title ? ` "${node.title.replace(/[\\"]/g, "\\$&")}"` : "";
  return `[${label}]: <${url}>${title}`;
}

function isContainer(node: RootContent): node is FenceContainer {
  return node.type === "blockquote" || node.type === "list" || node.type === "listItem";
}

/**
 * Splits Markdown around the fences a renderer draws, for engines that cannot replace a code block
 * themselves. Every other fence stays inside its Markdown fragment.
 */
export function splitCodeFences(
  markdown: string,
  {
    registry,
    streaming,
    messagePhase,
  }: { registry: CodeFenceRegistry; streaming: boolean; messagePhase: MarkdownPhase },
  parse: typeof parseFences = parseFences,
): CodeFenceSegment[] {
  const whole: CodeFenceSegment[] = [{ kind: "markdown", key: "markdown:start", source: markdown }];
  if (!opensFenceIn(markdown, registry.languages())) return whole;

  const { tree, closingLines } = parse(markdown);
  const segments: CodeFenceSegment[] = [];
  const definitions = new Map<string, Definition>();
  const inOpenFence = streaming && endsInOpenFence(markdown);
  const contentEnd = markdown.trimEnd().length;
  let previousCut: CutFence | null = null;
  // Keys count every code block and not only the ones cut out, so a mounted renderer keeps its
  // identity when an earlier fence is accepted or declined, or the text around it changes length.
  let codeBlocks = 0;
  let previousFence = "start";

  function pushMarkdown(end: number): void {
    const source = previousCut
      ? markdownAfterFence(markdown, previousCut, end, closingLines)
      : markdown.slice(0, end);
    if (source.trim())
      segments.push({ kind: "markdown", key: `markdown:${previousFence}`, source });
  }

  function visit(node: RootContent, containers: readonly FenceContainer[]): void {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node);
    if (node.type !== "code") {
      const inside = isContainer(node) ? [...containers, node] : containers;
      if ("children" in node) node.children.forEach((child) => visit(child, inside));
      return;
    }
    const ordinal = String(codeBlocks++);
    const element = registry.render({
      code: node.value,
      language: node.lang ?? "",
      phase: codeFencePhase({
        inOpenFence,
        endsDocument: node.position!.end.offset! >= contentEnd,
      }),
      closed: closingLines.get(node) === true,
      messagePhase,
    });
    if (!element) return;
    pushMarkdown(endBefore(markdown, node));
    segments.push({ kind: "fence", key: `fence:${ordinal}`, element });
    previousFence = ordinal;
    previousCut = { node, containers };
  }

  tree.children.forEach((node) => visit(node, []));
  if (segments.length === 0) return whole;
  pushMarkdown(markdown.length);

  // Prepend the document's first definitions after splitting, so fragment-local
  // duplicates cannot override them. Original source slices and fence offsets stay intact.
  const references = [...definitions.values()].map(serializeDefinition).join("\n");
  if (references)
    for (const segment of segments) {
      if (segment.kind === "markdown") segment.source = `${references}\n\n${segment.source}`;
    }
  return segments;
}
