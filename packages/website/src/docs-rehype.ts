import rehypeAutolinkHeadings from "rehype-autolink-headings";
import rehypeSlug from "rehype-slug";
import remarkDirective from "remark-directive";
import remarkGfm from "remark-gfm";
import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import type { PluggableList } from "unified";
import { remarkHeadingIds } from "./docs-anchor-ids.js";
import { remarkDocsExample } from "./docs-example-directive.js";

export const docsRemarkPlugins: PluggableList = [
  remarkGfm,
  remarkDirective,
  remarkDocsExample,
  remarkHeadingIds,
];

let docsHighlighter: Promise<HighlighterCore> | undefined;

export function getDocsHighlighter(): Promise<HighlighterCore> {
  docsHighlighter ??= Promise.all([
    import("shiki/themes/catppuccin-mocha.mjs"),
    import("shiki/themes/github-light.mjs"),
    import("shiki/langs/bash.mjs"),
    import("shiki/langs/json.mjs"),
    import("shiki/langs/javascript.mjs"),
    import("shiki/langs/typescript.mjs"),
    import("shiki/langs/tsx.mjs"),
    import("shiki/langs/yaml.mjs"),
    import("shiki/langs/markdown.mjs"),
  ]).then(([darkTheme, lightTheme, bash, json, javascript, typescript, tsx, yaml, markdown]) =>
    createHighlighterCore({
      themes: [darkTheme.default, lightTheme.default],
      langs: [
        bash.default,
        json.default,
        javascript.default,
        typescript.default,
        tsx.default,
        yaml.default,
        markdown.default,
      ],
      engine: createJavaScriptRegexEngine(),
    }),
  );
  return docsHighlighter;
}

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  value?: string;
}

function hasClass(node: HastNode, name: string): boolean {
  const value = node.properties?.className;
  if (Array.isArray(value)) return value.includes(name);
  if (typeof value === "string") return value.split(/\s+/).includes(name);
  return false;
}

function visitHast(node: HastNode, visitor: (node: HastNode) => void): void {
  visitor(node);
  for (const child of node.children ?? []) visitHast(child, visitor);
}

/**
 * Adds a copyable `#` anchor link inside every collapsible reference `<summary>`
 * so readers can deep-link to an individual CLI command or MCP tool.
 */
function rehypeRefEntryAnchors(anchorLabel: string) {
  return (tree: HastNode) => {
    visitHast(tree, (node) => {
      if (node.type !== "element" || node.tagName !== "details") return;
      if (!hasClass(node, "docs-ref-entry")) return;
      const id = typeof node.properties?.id === "string" ? node.properties.id : undefined;
      if (!id) return;

      const summary = node.children?.find(
        (child) => child.type === "element" && child.tagName === "summary",
      );
      if (!summary) return;

      const titleChildren = summary.children ?? [];
      summary.children = [
        {
          type: "element",
          tagName: "span",
          properties: { className: ["docs-ref-title"] },
          children: titleChildren,
        },
        {
          type: "element",
          tagName: "a",
          properties: {
            className: ["docs-ref-anchor"],
            href: `#${id}`,
            ariaLabel: anchorLabel,
          },
          children: [
            {
              type: "element",
              tagName: "span",
              properties: { className: ["docs-ref-anchor-icon"], ariaHidden: "true" },
              children: [{ type: "text", value: "#" }],
            },
          ],
        },
      ];
    });
  };
}

/** Rehype plugins for docs, with the heading anchor's accessible name in the page language. */
export function docsRehypePlugins(anchorLabel: string): PluggableList {
  return [
    rehypeSlug,
    [
      rehypeAutolinkHeadings,
      {
        behavior: "prepend",
        properties: { className: "heading-anchor", ariaLabel: anchorLabel },
        content: {
          type: "element",
          tagName: "span",
          properties: { className: "heading-anchor-icon", ariaHidden: "true" },
          children: [{ type: "text", value: "#" }],
        },
      },
    ],
    [rehypeRefEntryAnchors, anchorLabel],
  ];
}
