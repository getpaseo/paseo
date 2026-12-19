/**
 * The roles the native highlighter paints. A role's position is the index
 * `NativeCodeHighlighter.highlightCode` returns for it, and matches
 * `HighlightTokenType` in cpp/highlight/CodeBlockHighlighter.hpp.
 * codeHighlightRoles.json holds the same list for what cannot import this file.
 */
export const CODE_HIGHLIGHT_ROLES = [
  'keyword',
  'comment',
  'string',
  'number',
  'literal',
  'function',
  'definition',
  'class',
  'type',
  'tag',
  'attribute',
  'property',
  'variable',
  'operator',
  'punctuation',
  'regexp',
  'escape',
  'meta',
  'heading',
  'link',
  'diffAddition',
  'diffDeletion',
] as const;

export type CodeHighlightRole = (typeof CODE_HIGHLIGHT_ROLES)[number];
