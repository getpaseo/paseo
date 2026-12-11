const NON_ASCII_RUNS = /[\u0080-\uffff]+/g;

// The size the row stores report for a payload. Counting avoids the JS Buffer polyfill, which
// materialises the whole byte array just to measure it.
export function replicaPayloadBytes(payload: string): number {
  // Payloads are JSON that is almost entirely ASCII, one byte per character. The regex engine
  // finds the rest far faster than a character loop walks a megabyte of directory rows on Hermes.
  let bytes = payload.length;
  for (const run of payload.match(NON_ASCII_RUNS) ?? []) {
    for (let index = 0; index < run.length; index += 1) {
      const code = run.charCodeAt(index);
      if (code < 0x800) bytes += 1;
      else if (isHighSurrogate(code) && isLowSurrogate(run.charCodeAt(index + 1))) {
        // Two code units become four bytes.
        bytes += 2;
        index += 1;
      } else bytes += 2;
    }
  }
  return bytes;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
