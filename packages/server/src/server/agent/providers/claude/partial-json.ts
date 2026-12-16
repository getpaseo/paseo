interface PartialParseResult<T> {
  value: T;
  nextIndex: number;
  complete: boolean;
}

const UNICODE_WHITESPACE_RE = /\s/u;

function skipWhitespace(input: string, index: number): number {
  const length = input.length;
  let currentIndex = index;
  while (currentIndex < length) {
    const code = input.charCodeAt(currentIndex);
    if (code === 32 || (code >= 9 && code <= 13)) {
      currentIndex += 1;
      continue;
    }
    if (code >= 0x80 && UNICODE_WHITESPACE_RE.test(input.charAt(currentIndex))) {
      currentIndex += 1;
      continue;
    }
    break;
  }
  return currentIndex;
}

function parseHexDigit(code: number): number {
  if (code >= 48 && code <= 57) {
    return code - 48;
  }
  if (code >= 65 && code <= 70) {
    return code - 55;
  }
  if (code >= 97 && code <= 102) {
    return code - 87;
  }
  return -1;
}

function decodeSimpleEscape(escapeCode: number): string | null {
  switch (escapeCode) {
    case 34: // '"'
      return '"';
    case 92: // '\\'
      return "\\";
    case 47: // '/'
      return "/";
    case 98: // 'b'
      return "\b";
    case 102: // 'f'
      return "\f";
    case 110: // 'n'
      return "\n";
    case 114: // 'r'
      return "\r";
    case 116: // 't'
      return "\t";
    default:
      return null;
  }
}

function decodeUnicodeEscape(input: string, hexStart: number, length: number): string | null {
  if (hexStart + 4 > length) {
    return null;
  }
  const d0 = parseHexDigit(input.charCodeAt(hexStart));
  const d1 = parseHexDigit(input.charCodeAt(hexStart + 1));
  const d2 = parseHexDigit(input.charCodeAt(hexStart + 2));
  const d3 = parseHexDigit(input.charCodeAt(hexStart + 3));
  if ((d0 | d1 | d2 | d3) < 0) {
    return null;
  }
  return String.fromCharCode((d0 << 12) | (d1 << 8) | (d2 << 4) | d3);
}

function findFirstEscape(input: string, contentStart: number, nextQuote: number): number {
  if (nextQuote !== -1 && nextQuote - contentStart < 64) {
    for (let i = contentStart; i < nextQuote; i += 1) {
      if (input.charCodeAt(i) === 92) {
        return i;
      }
    }
    return -1;
  }
  return input.indexOf("\\", contentStart);
}

function parseEscapedString(
  input: string,
  contentStart: number,
  initialQuote: number,
  initialEscape: number,
): PartialParseResult<string> {
  const length = input.length;
  let nextQuote = initialQuote;
  let nextEscape = initialEscape;
  let runStart = contentStart;
  let value = "";
  let currentIndex = nextEscape;

  while (true) {
    if (currentIndex > runStart) {
      value += input.slice(runStart, currentIndex);
    }

    const escapeIndex = currentIndex + 1;
    if (escapeIndex >= length) {
      return { value, nextIndex: length, complete: false };
    }

    const escapeCode = input.charCodeAt(escapeIndex);
    if (escapeCode === 117) {
      const decoded = decodeUnicodeEscape(input, currentIndex + 2, length);
      if (decoded === null) {
        return { value, nextIndex: length, complete: false };
      }
      value += decoded;
      currentIndex += 6;
    } else {
      const decoded = decodeSimpleEscape(escapeCode);
      if (decoded === null) {
        return { value, nextIndex: length, complete: false };
      }
      value += decoded;
      currentIndex += 2;
    }

    runStart = currentIndex;
    if (nextQuote !== -1 && nextQuote < currentIndex) {
      nextQuote = input.indexOf('"', currentIndex);
    }
    nextEscape = input.indexOf("\\", currentIndex);

    if (nextQuote !== -1 && (nextEscape === -1 || nextQuote < nextEscape)) {
      if (nextQuote > runStart) {
        value += input.slice(runStart, nextQuote);
      }
      return { value, nextIndex: nextQuote + 1, complete: true };
    }

    if (nextEscape === -1) {
      if (length > runStart) {
        value += input.slice(runStart, length);
      }
      return { value, nextIndex: length, complete: false };
    }

    currentIndex = nextEscape;
  }
}

function parsePartialString(input: string, index: number): PartialParseResult<string> | null {
  if (input.charCodeAt(index) !== 34) {
    return null;
  }

  const length = input.length;
  const contentStart = index + 1;
  const nextQuote = input.indexOf('"', contentStart);
  const nextEscape = findFirstEscape(input, contentStart, nextQuote);

  if (nextQuote !== -1 && (nextEscape === -1 || nextQuote < nextEscape)) {
    return {
      value: input.slice(contentStart, nextQuote),
      nextIndex: nextQuote + 1,
      complete: true,
    };
  }
  if (nextQuote === -1 && nextEscape === -1) {
    return {
      value: input.slice(contentStart, length),
      nextIndex: length,
      complete: false,
    };
  }

  return parseEscapedString(input, contentStart, nextQuote, nextEscape);
}

function parsePartialLiteral(
  input: string,
  index: number,
): PartialParseResult<boolean | null> | null {
  const code = input.charCodeAt(index);
  if (code === 116 && input.startsWith("true", index)) {
    return { value: true, nextIndex: index + 4, complete: true };
  }
  if (code === 102 && input.startsWith("false", index)) {
    return { value: false, nextIndex: index + 5, complete: true };
  }
  if (code === 110 && input.startsWith("null", index)) {
    return { value: null, nextIndex: index + 4, complete: true };
  }
  return null;
}

function scanDigits(input: string, index: number, length: number): number {
  let currentIndex = index;
  while (currentIndex < length) {
    const code = input.charCodeAt(currentIndex);
    if (code < 48 || code > 57) {
      break;
    }
    currentIndex += 1;
  }
  return currentIndex;
}

function scanExponent(input: string, index: number, length: number): number {
  if (index >= length) {
    return index;
  }
  const expCode = input.charCodeAt(index);
  if (expCode !== 101 && expCode !== 69) {
    return index;
  }

  let currentIndex = index + 1;
  if (currentIndex < length) {
    const signCode = input.charCodeAt(currentIndex);
    if (signCode === 43 || signCode === 45) {
      currentIndex += 1;
    }
  }

  const digitsEnd = scanDigits(input, currentIndex, length);
  return digitsEnd > currentIndex ? digitsEnd : index;
}

function parsePartialNumber(input: string, index: number): PartialParseResult<number> | null {
  const length = input.length;
  let currentIndex = index;
  let negative = false;

  if (currentIndex < length && input.charCodeAt(currentIndex) === 45) {
    negative = true;
    currentIndex += 1;
  }

  if (currentIndex >= length) {
    return null;
  }

  const firstDigit = input.charCodeAt(currentIndex);
  let intValue = 0;
  let digitCount = 0;
  if (firstDigit === 48) {
    digitCount = 1;
    currentIndex += 1;
  } else if (firstDigit >= 49 && firstDigit <= 57) {
    intValue = firstDigit - 48;
    digitCount = 1;
    currentIndex += 1;
    while (currentIndex < length) {
      const code = input.charCodeAt(currentIndex);
      if (code < 48 || code > 57) {
        break;
      }
      intValue = intValue * 10 + (code - 48);
      digitCount += 1;
      currentIndex += 1;
    }
  } else {
    return null;
  }

  let hasFractionOrExponent = false;

  if (currentIndex + 1 < length && input.charCodeAt(currentIndex) === 46) {
    const fracFirst = input.charCodeAt(currentIndex + 1);
    if (fracFirst >= 48 && fracFirst <= 57) {
      hasFractionOrExponent = true;
      currentIndex = scanDigits(input, currentIndex + 2, length);
    }
  }

  const afterExp = scanExponent(input, currentIndex, length);
  if (afterExp > currentIndex) {
    hasFractionOrExponent = true;
    currentIndex = afterExp;
  }

  let value: number;
  if (!hasFractionOrExponent && digitCount <= 15) {
    if (negative) {
      value = intValue === 0 ? -0 : -intValue;
    } else {
      value = intValue;
    }
  } else {
    value = Number(input.slice(index, currentIndex));
  }

  return {
    value,
    nextIndex: currentIndex,
    complete: true,
  };
}

function parsePartialArray(input: string, index: number): PartialParseResult<unknown[]> | null {
  if (input.charCodeAt(index) !== 91) {
    return null;
  }

  const length = input.length;
  const values: unknown[] = [];
  let currentIndex = index + 1;

  while (currentIndex <= length) {
    currentIndex = skipWhitespace(input, currentIndex);

    if (currentIndex >= length) {
      return {
        value: values,
        nextIndex: length,
        complete: false,
      };
    }

    if (input.charCodeAt(currentIndex) === 93) {
      return {
        value: values,
        nextIndex: currentIndex + 1,
        complete: true,
      };
    }

    const parsedValue = parsePartialJsonValue(input, currentIndex);
    if (!parsedValue) {
      return {
        value: values,
        nextIndex: currentIndex,
        complete: false,
      };
    }

    values.push(parsedValue.value);
    currentIndex = skipWhitespace(input, parsedValue.nextIndex);

    if (!parsedValue.complete) {
      return {
        value: values,
        nextIndex: currentIndex,
        complete: false,
      };
    }

    if (currentIndex >= length) {
      return {
        value: values,
        nextIndex: length,
        complete: false,
      };
    }

    const delimiterCode = input.charCodeAt(currentIndex);
    if (delimiterCode === 44) {
      currentIndex += 1;
      continue;
    }
    if (delimiterCode === 93) {
      return {
        value: values,
        nextIndex: currentIndex + 1,
        complete: true,
      };
    }

    return {
      value: values,
      nextIndex: currentIndex,
      complete: false,
    };
  }

  return {
    value: values,
    nextIndex: length,
    complete: false,
  };
}

function parsePartialObject(
  input: string,
  index: number,
): PartialParseResult<Record<string, unknown>> | null {
  if (input.charCodeAt(index) !== 123) {
    return null;
  }

  const length = input.length;
  const value: Record<string, unknown> = {};
  let currentIndex = index + 1;

  while (currentIndex <= length) {
    currentIndex = skipWhitespace(input, currentIndex);

    if (currentIndex >= length) {
      return {
        value,
        nextIndex: length,
        complete: false,
      };
    }

    if (input.charCodeAt(currentIndex) === 125) {
      return {
        value,
        nextIndex: currentIndex + 1,
        complete: true,
      };
    }

    const parsedKey = parsePartialString(input, currentIndex);
    if (!parsedKey?.complete) {
      return {
        value,
        nextIndex: parsedKey?.nextIndex ?? currentIndex,
        complete: false,
      };
    }

    currentIndex = skipWhitespace(input, parsedKey.nextIndex);
    if (currentIndex >= length || input.charCodeAt(currentIndex) !== 58) {
      return {
        value,
        nextIndex: currentIndex,
        complete: false,
      };
    }

    currentIndex = skipWhitespace(input, currentIndex + 1);
    const parsedMemberValue = parsePartialJsonValue(input, currentIndex);
    if (!parsedMemberValue) {
      return {
        value,
        nextIndex: currentIndex,
        complete: false,
      };
    }

    if (!parsedMemberValue.complete) {
      return {
        value,
        nextIndex: skipWhitespace(input, parsedMemberValue.nextIndex),
        complete: false,
      };
    }

    value[parsedKey.value] = parsedMemberValue.value;
    currentIndex = skipWhitespace(input, parsedMemberValue.nextIndex);

    if (currentIndex >= length) {
      return {
        value,
        nextIndex: length,
        complete: false,
      };
    }

    const delimiterCode = input.charCodeAt(currentIndex);
    if (delimiterCode === 44) {
      currentIndex += 1;
      continue;
    }
    if (delimiterCode === 125) {
      return {
        value,
        nextIndex: currentIndex + 1,
        complete: true,
      };
    }

    return {
      value,
      nextIndex: currentIndex,
      complete: false,
    };
  }

  return {
    value,
    nextIndex: length,
    complete: false,
  };
}

function parsePartialJsonValue(input: string, index: number): PartialParseResult<unknown> | null {
  const currentIndex = skipWhitespace(input, index);
  if (currentIndex >= input.length) {
    return null;
  }

  const code = input.charCodeAt(currentIndex);
  if (code === 34) {
    return parsePartialString(input, currentIndex);
  }
  if (code === 123) {
    return parsePartialObject(input, currentIndex);
  }
  if (code === 91) {
    return parsePartialArray(input, currentIndex);
  }
  if (code === 116 || code === 102 || code === 110) {
    return parsePartialLiteral(input, currentIndex);
  }
  if (code === 45 || (code >= 48 && code <= 57)) {
    return parsePartialNumber(input, currentIndex);
  }

  return null;
}

export function parsePartialJsonObject(
  input: string,
): { value: Record<string, unknown>; complete: boolean } | null {
  const currentIndex = skipWhitespace(input, 0);
  const parsed = parsePartialObject(input, currentIndex);
  if (!parsed) {
    return null;
  }

  return {
    value: parsed.value,
    complete: parsed.complete && skipWhitespace(input, parsed.nextIndex) === input.length,
  };
}
