// Scripts written without spaces between words. Hangul is excluded on purpose:
// Korean separates words with spaces, so a chunk boundary there keeps its space.
const UNSPACED_SCRIPT =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}　-〿＀-￯]/u;
const HANGUL = /\p{Script=Hangul}/u;

function needsSpaceBetween(previous: string, next: string): boolean {
  const left = previous.slice(-1);
  const right = next.slice(0, 1);
  if (HANGUL.test(left) || HANGUL.test(right)) {
    return true;
  }
  return !UNSPACED_SCRIPT.test(left) && !UNSPACED_SCRIPT.test(right);
}

/** Joins consecutive STT segments, adding a space only where the script uses one. */
export function joinTranscriptSegments(segments: readonly string[]): string {
  let joined = "";
  for (const segment of segments) {
    const text = segment.trim();
    if (!text) {
      continue;
    }
    joined += joined && needsSpaceBetween(joined, text) ? ` ${text}` : text;
  }
  return joined;
}
