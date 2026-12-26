/** Searches whose `%`, `_`, `\` and case must be taken as written, with the one name each finds. */
export const LITERAL_SEARCHES = [
  { query: "100%", name: "100% coverage" },
  { query: "E_C", name: "snake_case rename" },
  { query: "k\\s", name: "back\\slash path" },
  { query: "été", name: "ÉTÉ plan" },
];

/** The names those find, then ones `LIKE` would also find by reading `%`, `_` and `\` as its own. */
export const LITERAL_SEARCH_NAMES = [
  ...LITERAL_SEARCHES.map(({ name }) => name),
  "100000 invoices",
  "the crash",
  "tasks backlog",
];
