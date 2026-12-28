/**
 * The default syntax palette of a code block: GitHub dark (Primer
 * prettylights), tuned for the dark code block background (#1F2937). Native and
 * web read these; native holds no default of its own.
 */
export const DEFAULT_SYNTAX_COLORS = {
  keyword: '#FF7B72',
  comment: '#8B949E',
  string: '#A5D6FF',
  number: '#79C0FF',
  literal: '#79C0FF',
  function: '#D2A8FF',
  definition: '#D2A8FF',
  classColor: '#FFA657',
  type: '#FFA657',
  tag: '#7EE787',
  attribute: '#79C0FF',
  property: '#79C0FF',
  variable: '#F3F4F6',
  operatorColor: '#F3F4F6',
  punctuation: '#F3F4F6',
  regexp: '#7EE787',
  escape: '#79C0FF',
  meta: '#79C0FF',
  heading: '#79C0FF',
  link: '#A5D6FF',
  diffAddition: '#7EE787',
  diffDeletion: '#FFA198',
};

export type SyntaxColorKey = keyof typeof DEFAULT_SYNTAX_COLORS;

// `operator` and `class` are reserved words in the generated C++ structs, so the
// internal/native tokens are named `operatorColor` and `classColor`. These are
// the public names of those two.
export const PUBLIC_SYNTAX_TOKEN_KEYS: Partial<Record<string, string>> = {
  operatorColor: 'operator',
  classColor: 'class',
};
