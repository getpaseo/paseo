import { defineLanguageFacet } from "@codemirror/language";
import type { Sublanguage } from "@codemirror/language";
import type { EditorState, Text } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";

/** The block markers for a comment among JSX children, shared by JSX and MDX. */
export const jsxChildComments = {
  commentTokens: { block: { open: "{/*", close: "*/}" } },
};

// JSX children are text, so a `//` there renders on the page instead of commenting the line out.
// Attribute lines of a multi-line tag are not children and keep `//`.
const jsxChildSublanguage: Sublanguage = {
  test: isJsxChild,
  facet: defineLanguageFacet(jsxChildComments),
};

// No marker comments out one line and keeps the file parsing in these places.
const noComments = defineLanguageFacet({ commentTokens: {} });

// A child element that spans lines cannot be commented one line at a time: `{/* <span> */}` or
// `{/* </span> */}` leaves the other half of the element live and the file no longer compiles.
const jsxMultiLineElementSublanguage: Sublanguage = {
  test: (node, state) => {
    const element = elementStartingLine(node, state);
    return !!element && spansLines(element, state.doc);
  },
  facet: noComments,
};

/** The comment rules inside JSX markup, for languages that embed it. */
export const jsxSublanguages: Sublanguage[] = [jsxMultiLineElementSublanguage, jsxChildSublanguage];

// `<script>` and `<style>` bodies are not markup, so `<!-- -->` there is not a comment.
export const htmlEmbeddedCodeSublanguage: Sublanguage = {
  test: (node) => ["ScriptText", "StyleText", "TextareaText"].includes(node.name),
  facet: noComments,
};

// A line starts on a child as text, as the `{` of an escape, as the `<` of a nested element, or as
// the `</` of a closing tag.
function isJsxChild(node: SyntaxNode): boolean {
  return childAt(node)?.parent?.name === "JSXElement";
}

function childAt(node: SyntaxNode): SyntaxNode | null {
  if (node.name === "JSXText") return node;
  if (node.name === "{") return node.parent;
  if (node.name === "JSXStartTag") return node.parent?.parent ?? null;
  if (node.name === "JSXStartCloseTag") return node.parent;
  return null;
}

// The child element whose open or close tag begins the cursor's line, seen from the tag's `<` or
// from the indentation before it.
function elementStartingLine(node: SyntaxNode, state: EditorState): SyntaxNode | null {
  if (node.name === "JSXStartTag") return isJsxChild(node) ? (node.parent?.parent ?? null) : null;
  if (node.name === "JSXStartCloseTag")
    return isJsxChild(node) ? (node.parent?.parent ?? null) : null;
  if (node.name !== "JSXText") return null;
  const element = node.nextSibling;
  if (element?.name !== "JSXElement") return null;
  const line = state.doc.lineAt(state.selection.main.head);
  const onElementLine = line.from <= element.from && element.from <= line.to;
  const indentation = state.doc.sliceString(line.from, element.from);
  return onElementLine && indentation.trim() === "" ? element : null;
}

function spansLines(node: SyntaxNode, doc: Text): boolean {
  return doc.lineAt(node.from).number !== doc.lineAt(node.to).number;
}
