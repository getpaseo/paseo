import {
  continuedIndent,
  delimitedIndent,
  foldInside,
  foldNodeProp,
  indentNodeProp,
  LRLanguage,
  type Language,
} from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import type { LRParser } from "@lezer/lr";

// Editor behavior (indent, fold, bracket closing) for the grammars Paseo vendors. The grammars
// themselves live in `@getpaseo/highlight`, which has no CodeMirror runtime.

export function csharpLanguage(parser: LRParser): Language {
  return LRLanguage.define({
    name: "C#",
    parser: parser.configure({
      props: [
        indentNodeProp.add({
          Delim: continuedIndent({ except: /^\s*(?:case\b|default:)/ }),
        }),
        foldNodeProp.add({
          Delim: foldInside,
        }),
      ],
    }),
    languageData: {
      commentTokens: { line: "//", block: { open: "/*", close: "*/" } },
      closeBrackets: { brackets: ["(", "[", "{", '"', "'"] },
      indentOnInput: /^\s*((\)|\]|\})$|(else|else\s+if|catch|finally|case)\b|default:)/,
    },
  });
}

export function nixLanguage(parser: LRParser): Language {
  return LRLanguage.define({
    name: "Nix",
    parser: parser.configure({
      props: [
        indentNodeProp.add({
          Parenthesized: delimitedIndent({ closing: ")" }),
          AttrSet: delimitedIndent({ closing: "}" }),
          List: delimitedIndent({ closing: "]" }),
          Let: continuedIndent({ except: /^\s*in\b/ }),
        }),
        foldNodeProp.add({
          AttrSet: foldInside,
          List: foldInside,
          Let(node) {
            const first = node.getChild("let");
            const last = node.getChild("in");
            if (!first || !last) return null;
            return { from: first.to, to: last.from };
          },
        }),
      ],
    }),
    languageData: {
      commentTokens: { line: "#", block: { open: "/*", close: "*/" } },
      closeBrackets: { brackets: ["(", "[", "{", "''", '"'] },
      indentOnInput: /^\s*(in|\}|\)|\])$/,
    },
  });
}

export function hclLanguage(parser: LRParser): Language {
  return LRLanguage.define({
    name: "HCL",
    parser: parser.configure({
      props: [
        indentNodeProp.add({
          Block: delimitedIndent({ closing: "}", align: false }),
        }),
        foldNodeProp.add({
          "Object Tuple TemplateFor TemplateIf": foldInside,
          BlockComment: (tree: SyntaxNode) => {
            return { from: tree.from + 2, to: tree.to - 2 };
          },
          HeredocTemplate(tree: SyntaxNode) {
            const start = tree.getChild("HeredocIdentifier");
            if (!start) {
              return null;
            }
            return {
              from: start.to,
              to: tree.to,
            };
          },
          FunctionCall(tree: SyntaxNode) {
            const start = tree.getChild("(");
            const end = tree.getChild(")");
            if (!start || !end) {
              return null;
            }
            return {
              from: start.from + 1,
              to: end.to - 1,
            };
          },
          Block(tree: SyntaxNode) {
            const start = tree.getChild("{");
            const end = tree.getChild("}");
            if (!start || !end) {
              return null;
            }
            return {
              from: start.from + 1,
              to: end.to - 1,
            };
          },
        }),
      ],
    }),
    languageData: {
      commentTokens: { line: "#", block: { open: "/*", close: "*/" } },
    },
  });
}
