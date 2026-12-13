const INITIAL_SCRATCH_BYTES = 4096;
const MAX_REUSABLE_SCRATCH_BYTES = 65536;

let scratchBuf = Buffer.allocUnsafe(INITIAL_SCRATCH_BYTES);

function getScratchBuffer(minBytes: number): Buffer {
  if (minBytes <= scratchBuf.length) {
    return scratchBuf;
  }
  if (minBytes <= MAX_REUSABLE_SCRATCH_BYTES) {
    let nextSize = scratchBuf.length;
    while (nextSize < minBytes) {
      nextSize *= 2;
    }
    scratchBuf = Buffer.allocUnsafe(nextSize);
    return scratchBuf;
  }
  return Buffer.allocUnsafe(minBytes);
}

function escapeByteForChar(code: number): number {
  switch (code) {
    case 97: // 'a'
      return 7;
    case 98: // 'b'
      return 8;
    case 102: // 'f'
      return 12;
    case 110: // 'n'
      return 10;
    case 114: // 'r'
      return 13;
    case 116: // 't'
      return 9;
    case 118: // 'v'
      return 11;
    case 34: // '"'
      return 34;
    case 92: // '\\'
      return 92;
    default:
      return -1;
  }
}

function writeNonAsciiUtf8(
  buf: Buffer,
  writePos: number,
  code: number,
  value: string,
  index: number,
  end: number,
): number {
  if (code < 0x800) {
    buf[writePos] = 0xc0 | (code >> 6);
    buf[writePos + 1] = 0x80 | (code & 0x3f);
    return writePos + 2;
  }

  if (code >= 0xd800 && code <= 0xdbff) {
    if (index + 1 < end) {
      const low = value.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = 0x10000 + (((code - 0xd800) << 10) | (low - 0xdc00));
        buf[writePos] = 0xf0 | (cp >> 18);
        buf[writePos + 1] = 0x80 | ((cp >> 12) & 0x3f);
        buf[writePos + 2] = 0x80 | ((cp >> 6) & 0x3f);
        buf[writePos + 3] = 0x80 | (cp & 0x3f);
        return writePos + 4;
      }
    }
    buf[writePos] = 0xef;
    buf[writePos + 1] = 0xbf;
    buf[writePos + 2] = 0xbd;
    return writePos + 3;
  }

  if (code >= 0xdc00 && code <= 0xdfff) {
    buf[writePos] = 0xef;
    buf[writePos + 1] = 0xbf;
    buf[writePos + 2] = 0xbd;
    return writePos + 3;
  }

  buf[writePos] = 0xe0 | (code >> 12);
  buf[writePos + 1] = 0x80 | ((code >> 6) & 0x3f);
  buf[writePos + 2] = 0x80 | (code & 0x3f);
  return writePos + 3;
}

// core.quotepath=false still quotes control characters, double quotes and backslashes.
export function unquoteGitPath(value: string): string {
  const valueLen = value.length;
  if (valueLen === 0 || value.charCodeAt(0) !== 34 || value.charCodeAt(valueLen - 1) !== 34) {
    return value;
  }

  const end = valueLen - 1;
  const firstBackslash = value.indexOf("\\", 1);
  if (firstBackslash === -1 || firstBackslash >= end) {
    return value.slice(1, end);
  }

  const buf = getScratchBuffer((end - 1) * 3);
  let writePos = 0;

  for (let i = 1; i < end; i++) {
    const code = value.charCodeAt(i);
    if (code !== 92 || i + 1 >= end) {
      if (code < 0x80) {
        buf[writePos++] = code;
      } else {
        const nextWritePos = writeNonAsciiUtf8(buf, writePos, code, value, i, end);
        if (nextWritePos - writePos === 4) {
          i += 1;
        }
        writePos = nextWritePos;
      }
      continue;
    }

    const next = value.charCodeAt(i + 1);
    if (next >= 48 && next <= 55) {
      let byte = next - 48;
      i += 1;
      for (let digits = 1; digits < 3 && i + 1 < end; digits++) {
        const digit = value.charCodeAt(i + 1);
        if (digit < 48 || digit > 55) break;
        byte = (byte << 3) | (digit - 48);
        i += 1;
      }
      buf[writePos++] = byte;
      continue;
    }

    const escapedByte = escapeByteForChar(next);
    if (escapedByte !== -1) {
      buf[writePos++] = escapedByte;
      i += 1;
      continue;
    }

    buf[writePos++] = 92;
  }

  return buf.toString("utf8", 0, writePos);
}
