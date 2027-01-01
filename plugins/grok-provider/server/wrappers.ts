// Grok wraps bookkeeping for the parent model around a subagent's reply.
const TAGS = ["subagent_meta", "subagent_result"];
const COMPLETE_BLOCKS = new RegExp(`<(${TAGS.join("|")})>[\\s\\S]*?</\\1>`, "g");
const OPENING_TAG = new RegExp(`<(?:${TAGS.join("|")})>`);

/** Where a tag that is still arriving starts, or the length of the text without one. */
function partialTagStart(text: string): number {
  const start = text.lastIndexOf("<");
  if (start === -1) return text.length;
  const tail = text.slice(start);
  return TAGS.some((tag) => `<${tag}>`.startsWith(tail)) ? start : text.length;
}

/**
 * A subagent's reply without Grok's wrapper blocks. A wrapper that never closed is dropped. While
 * the reply is still streaming, what may yet become a wrapper is held back, so each result starts
 * with the one before it.
 */
export function visibleReply(raw: string, { ended }: { ended: boolean }): string {
  const text = raw.replace(COMPLETE_BLOCKS, "");
  const open = OPENING_TAG.exec(text);
  let end = text.length;
  if (open) end = open.index;
  else if (!ended) end = partialTagStart(text);
  // Only blank lines go from the front: an indented first line is a code block.
  return text
    .slice(0, end)
    .replace(/^(?:[ \t]*\r?\n)+/, "")
    .trimEnd();
}
