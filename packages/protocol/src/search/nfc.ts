/**
 * Canonical (NFC) text for matching, with a way back to the text it came from.
 *
 * macOS file systems report `ページ.md` and `한글.ts` decomposed (NFD) while IME input arrives
 * composed (NFC), so the two never compare equal. Matching runs on the NFC form; whatever the
 * user sees or the disk stores stays untouched. Composition changes string length, so a range
 * found in the NFC form must be mapped back before it is used to mark or select the original.
 */

export interface NfcText {
  /** The text in NFC. */
  value: string;
  /** The smallest span of the original text that produced the NFC range `[start, end)`. */
  originalSpan(start: number, end: number): { start: number; end: number };
}

// Combining marks and conjoining Hangul vowels/finals never start a character, so they always
// belong to the chunk before them, even when no single step of composition merges them (`a` +
// cedilla + acute only composes once the cedilla is already there).
const NEVER_STARTS_CHUNK = /^[\p{M}\u1160-\u11FF\uD7B0-\uD7FF]/u;

const IDENTITY_SPAN = (start: number, end: number) => ({ start, end });

export function toNfc(text: string): NfcText {
  const value = text.normalize("NFC");
  if (value === text) return { value, originalSpan: IDENTITY_SPAN };

  const starts: number[] = [];
  const ends: number[] = [];
  let composed = "";
  let chunkStart = 0;
  let chunkText = "";
  let chunkNfc = "";
  let index = 0;
  const closeChunk = () => {
    for (let unit = 0; unit < chunkNfc.length; unit += 1) {
      starts.push(chunkStart);
      ends.push(chunkStart + chunkText.length);
    }
    composed += chunkNfc;
  };
  for (const character of text) {
    // A character that composes with what precedes it (a voiced mark on a kana, a Hangul jamo
    // on its syllable) or that never starts a character belongs to the same chunk; any other
    // starts a new chunk.
    const characterNfc = character.normalize("NFC");
    const joined = (chunkText + character).normalize("NFC");
    if (chunkText && (NEVER_STARTS_CHUNK.test(character) || joined !== chunkNfc + characterNfc)) {
      chunkText += character;
      chunkNfc = joined;
    } else {
      closeChunk();
      chunkStart = index;
      chunkText = character;
      chunkNfc = characterNfc;
    }
    index += character.length;
  }
  closeChunk();

  return {
    value: composed,
    originalSpan: (start, end) => ({
      start: starts[start] ?? text.length,
      end: ends[Math.max(end - 1, start)] ?? text.length,
    }),
  };
}
