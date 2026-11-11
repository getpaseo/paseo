// The size the row stores report for a payload. Hermes interprets a per-character JS loop at many
// times the cost of serializing the row, so counting uses the engine's TextEncoder (a Hermes
// built-in; browsers and Electron ship their own). Encoding a chunk at a time into one scratch
// buffer avoids materialising a payload-sized byte array; the chunk slices are short-lived JS heap
// strings. Payloads come from JSON.stringify, which escapes lone surrogates, so every count is
// exact.
const UTF8_COUNT_CHUNK = 16_384;
const utf8Encoder = new TextEncoder();
// A UTF-16 code unit encodes to at most 3 bytes, so a chunk always fits.
const utf8Scratch = new Uint8Array(UTF8_COUNT_CHUNK * 3);

export function replicaPayloadBytes(payload: string): number {
  let bytes = 0;
  for (let start = 0; start < payload.length; ) {
    let end = Math.min(start + UTF8_COUNT_CHUNK, payload.length);
    // Keep a surrogate pair in one chunk; a split pair would encode as two replacement characters.
    const last = payload.charCodeAt(end - 1);
    if (end < payload.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
    bytes += utf8Encoder.encodeInto(payload.slice(start, end), utf8Scratch).written;
    start = end;
  }
  return bytes;
}
