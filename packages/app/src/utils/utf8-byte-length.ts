const NON_ASCII_RUNS = /[\u0080-\uffff]+/g;

/**
 * Counts UTF-8 bytes of a JS string without allocating a Buffer or Uint8Array.
 * Scans non-ASCII runs via regex so predominantly ASCII payloads stay fast on Hermes and V8.
 */
export function utf8ByteLength(value: string): number {
  let bytes = value.length;
  for (const run of value.match(NON_ASCII_RUNS) ?? []) {
    for (let index = 0; index < run.length; index += 1) {
      const code = run.charCodeAt(index);
      if (code < 0x800) bytes += 1;
      else if (isHighSurrogate(code) && isLowSurrogate(run.charCodeAt(index + 1))) {
        // Two UTF-16 code units become four UTF-8 bytes.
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
