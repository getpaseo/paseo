/** Bound the fallback to short, name-like queries. Keep paths, refs, and punctuation exact. */
const NAME_QUERY = /^[a-z][a-z0-9]{0,31}(?:\s+[a-z][a-z0-9]{0,31}){0,3}$/i;
const MAX_NAME_LENGTH = 256;
export const MAX_TYPO_RESULTS = 20;

export type NameTypoMatcher = (...names: string[]) => boolean;

export function createNameTypoMatcher(query: string): NameTypoMatcher | null {
  const normalized = query.trim().toLowerCase();
  if (!NAME_QUERY.test(normalized)) return null;
  const terms = normalized.split(/\s+/);
  if (!terms.some((term) => term.length >= 4)) return null;

  return (...names) => {
    const words = names
      .map((name) => name.slice(0, MAX_NAME_LENGTH).toLowerCase())
      .join(" ")
      .match(/[a-z0-9]+/g);
    if (!words) return false;

    let typo = false;
    for (const term of terms) {
      if (words.some((word) => word.includes(term))) continue;
      if (typo || term.length < 4 || !words.some((word) => oneEditApart(term, word))) {
        return false;
      }
      typo = true;
    }
    return typo;
  };
}

/** Linear in a word's length, with a length check before scanning any characters. */
function oneEditApart(left: string, right: string): boolean {
  if (Math.abs(left.length - right.length) > 1) return false;
  const shorter = left.length <= right.length ? left : right;
  const longer = shorter === left ? right : left;
  let index = 0;
  while (index < shorter.length && shorter[index] === longer[index]) index++;
  if (shorter.length !== longer.length) {
    return shorter.slice(index) === longer.slice(index + 1);
  }
  if (index === shorter.length) return false;
  if (shorter.slice(index + 1) === longer.slice(index + 1)) return true;
  return (
    shorter[index] === longer[index + 1] &&
    shorter[index + 1] === longer[index] &&
    shorter.slice(index + 2) === longer.slice(index + 2)
  );
}
