/**
 * One stretch of a searched string and the DOM node that draws it. A text node draws its stretch
 * character for character. An element stands for its stretch as a whole.
 */
export interface TextRun {
  node: Node;
  text: string;
}

/**
 * Where `pattern` occurs in the string `runs` spell out, one range for each occurrence, in order.
 * An end inside an element takes in the whole element. An empty match makes no range.
 */
export function textRunMatches(runs: readonly TextRun[], pattern: RegExp): Range[] {
  let source = "";
  const placed = runs.map(({ node, text }) => {
    const start = source.length;
    source += text;
    return { node, start, end: source.length };
  });

  // A copy, so that neither the search nor the caller depends on the other's `lastIndex`.
  const everywhere = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`);
  const ranges: Range[] = [];
  // Matches come in order, so the run one starts in is never behind the last one.
  let first = 0;
  for (const match of source.matchAll(everywhere)) {
    const start = match.index;
    const end = start + match[0].length;
    if (start === end) continue;
    while (placed[first]!.end <= start) first++;
    let last = first;
    while (placed[last]!.end < end) last++;

    const from = placed[first]!;
    const to = placed[last]!;
    const range = document.createRange();
    if (from.node instanceof Text) range.setStart(from.node, start - from.start);
    else range.setStartBefore(from.node);
    if (to.node instanceof Text) range.setEnd(to.node, end - to.start);
    else range.setEndAfter(to.node);
    ranges.push(range);
  }
  return ranges;
}
