/**
 * The roles the native highlighter paints. A role's position is the index
 * `NativeCodeHighlighter.highlightCode` returns for it, and matches
 * `HighlightTokenType` in cpp/highlight/CodeBlockHighlighter.hpp.
 */
export declare const CODE_HIGHLIGHT_ROLES: readonly ["keyword", "comment", "string", "number", "literal", "function", "definition", "class", "type", "tag", "attribute", "property", "variable", "operator", "punctuation", "regexp", "escape", "meta", "heading", "link", "diffAddition", "diffDeletion"];
export type CodeHighlightRole = (typeof CODE_HIGHLIGHT_ROLES)[number];
//# sourceMappingURL=codeHighlightRoles.d.ts.map