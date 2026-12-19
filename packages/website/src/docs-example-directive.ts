import GithubSlugger from "github-slugger";
import type { Root } from "mdast";
import { takeAnchorId } from "./docs-anchor-ids.js";

// `:::example[Answer a Slack mention]` and `:::entry[\`paseo run\` — Launch an agent {#paseo-run}]`
// become `<details>` blocks without turning on raw HTML via rehype-raw.
const DIRECTIVES: Record<string, { detailsClass: string; summaryClass: string }> = {
  example: {
    detailsClass: "docs-example",
    summaryClass: "docs-example-summary",
  },
  entry: {
    detailsClass: "docs-ref-entry",
    summaryClass: "docs-ref-summary",
  },
};

interface DirectiveNode {
  type: string;
  name?: string;
  children?: DirectiveNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, string>;
    directiveLabel?: boolean;
  };
}

function isLabel(node: DirectiveNode): boolean {
  return node.data?.directiveLabel === true;
}

function labelText(node: DirectiveNode): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  return (node.children ?? []).map(labelText).join("");
}

export function remarkDocsExample() {
  return (tree: Root) => {
    const slugger = new GithubSlugger();
    visit(tree as unknown as DirectiveNode, (node) => {
      if (node.type !== "containerDirective" || !node.name) return;
      const spec = DIRECTIVES[node.name];
      if (!spec) return;
      const label = (node.children ?? []).find(isLabel);
      const pinnedId = label ? takeAnchorId(label) : undefined;
      const title = label ? labelText(label) : "";
      node.data = {
        hName: "details",
        hProperties: { className: spec.detailsClass, id: pinnedId ?? slugger.slug(title) },
      };
      if (label) {
        label.data = {
          ...label.data,
          hName: "summary",
          hProperties: { className: spec.summaryClass },
        };
      }
    });
  };
}

function visit(node: DirectiveNode, visitor: (node: DirectiveNode) => void): void {
  visitor(node);
  for (const child of node.children ?? []) visit(child, visitor);
}
