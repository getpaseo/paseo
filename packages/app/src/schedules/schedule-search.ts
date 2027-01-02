// Keep typo matching bounded for long prompts. Literal matching still covers the full field.
const FUZZY_FIELD_LIMIT = 4096;
const FUZZY_TERM_LIMIT = 64;
const WORD = /^[\p{L}\p{N}]+$/u;

function isOneEditAway(first: string, second: string): boolean {
  const shorter = first.length <= second.length ? first : second;
  const longer = first.length <= second.length ? second : first;
  const lengthDifference = longer.length - shorter.length;
  if (lengthDifference > 1) return false;

  let index = 0;
  while (index < shorter.length && shorter[index] === longer[index]) index++;

  if (lengthDifference === 1) {
    return shorter.slice(index) === longer.slice(index + 1);
  }

  return (
    shorter.slice(index + 1) === longer.slice(index + 1) ||
    (shorter[index] === longer[index + 1] &&
      shorter[index + 1] === longer[index] &&
      shorter.slice(index + 2) === longer.slice(index + 2))
  );
}

export function matchesScheduleSearchTerm(fields: readonly string[], term: string): boolean {
  if (fields.some((field) => field.includes(term))) return true;
  if (term.length < 4 || term.length > FUZZY_TERM_LIMIT || !WORD.test(term)) return false;

  for (const field of fields) {
    const sample = field.slice(0, FUZZY_FIELD_LIMIT);
    for (const match of sample.matchAll(/[\p{L}\p{N}]+/gu)) {
      const word = match[0];
      if (isOneEditAway(term, word)) return true;
    }
  }
  return false;
}
