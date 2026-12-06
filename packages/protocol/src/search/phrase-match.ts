/**
 * The query's words in order, any whitespace between them, case-insensitive. Message search and
 * chat find match with it: the host to find messages, the app to check the text it shows.
 */
export function phrasePattern(query: string): RegExp {
  const source = query
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  return new RegExp(source, "giu");
}
