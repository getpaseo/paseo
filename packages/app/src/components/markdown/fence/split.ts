import { fromMarkdown } from "mdast-util-from-markdown";
import type { Definition, Root, RootContent } from "mdast";
import type { ReactElement } from "react";
import { endsInOpenFence } from "../streaming-stabilize";
import { codeFencePhase, type CodeFenceRegistry } from "./registry";

export type CodeFenceSegment =
  | { kind: "markdown"; key: string; source: string }
  | { kind: "fence"; key: string; element: ReactElement };

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether the source can contain a fence in one of the languages. */
function opensFenceIn(markdown: string, languages: readonly string[]): boolean {
  if (languages.length === 0) return false;
  const names = languages.map(escapePattern).join("|");
  return new RegExp(`(?:\`\`\`|~~~)[ \\t]*(?:${names})(?![^\\s\`])`, "i").test(markdown);
}

function serializeDefinition(node: Definition): string {
  const label = node.identifier.replace(/[\\[\]]/g, "\\$&");
  const url = node.url.replace(/[\\<>]/g, "\\$&");
  const title = node.title ? ` "${node.title.replace(/[\\"]/g, "\\$&")}"` : "";
  return `[${label}]: <${url}>${title}`;
}

/**
 * Splits Markdown around the fences a renderer draws, for engines that cannot replace a code block
 * themselves. Every other fence stays inside its Markdown fragment.
 */
export function splitCodeFences(
  markdown: string,
  { registry, streaming }: { registry: CodeFenceRegistry; streaming: boolean },
  parse: (source: string) => Root = fromMarkdown,
): CodeFenceSegment[] {
  const whole: CodeFenceSegment[] = [{ kind: "markdown", key: "markdown:start", source: markdown }];
  if (!opensFenceIn(markdown, registry.languages())) return whole;

  const segments: CodeFenceSegment[] = [];
  const definitions = new Map<string, Definition>();
  const inOpenFence = streaming && endsInOpenFence(markdown);
  const contentEnd = markdown.trimEnd().length;
  let cursor = 0;
  // Keys count every code block and not only the ones cut out, so a mounted renderer keeps its
  // identity when an earlier fence is accepted or declined, or the text around it changes length.
  let codeBlocks = 0;
  let previousFence = "start";

  function pushMarkdown(end: number): void {
    if (end <= cursor) return;
    segments.push({
      kind: "markdown",
      key: `markdown:${previousFence}`,
      source: markdown.slice(cursor, end),
    });
  }

  function visit(node: RootContent): void {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node);
    if (node.type !== "code") {
      if ("children" in node) node.children.forEach(visit);
      return;
    }
    const ordinal = String(codeBlocks++);
    const end = node.position!.end.offset!;
    const element = registry.render({
      code: node.value,
      language: node.lang ?? "",
      phase: codeFencePhase({ inOpenFence, endsDocument: end >= contentEnd }),
    });
    if (!element) return;
    pushMarkdown(node.position!.start.offset!);
    segments.push({ kind: "fence", key: `fence:${ordinal}`, element });
    previousFence = ordinal;
    cursor = end;
  }

  parse(markdown).children.forEach(visit);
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
