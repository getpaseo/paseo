/**
 * What a find query matches in rendered text: its words, case-insensitively, across any
 * whitespace between them. Native Markdown find implements the same rule.
 */
export function findPattern(query: string): RegExp | null {
  if (!query.trim()) return null;
  const source = query
    .trim()
    .split(/\s+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  return new RegExp(source, "giu");
}
