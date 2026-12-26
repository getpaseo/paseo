/*
 * Adapted from MIT-licensed upstream terminal link parsing.
 * Copyright (c) Microsoft Corporation.
 */

export interface TerminalParsedLink {
  path: TerminalLinkPartialRange;
  prefix?: TerminalLinkPartialRange;
  suffix?: TerminalLinkSuffix;
}

export interface TerminalLinkSuffix {
  row: number | undefined;
  col: number | undefined;
  rowEnd: number | undefined;
  colEnd: number | undefined;
  suffix: TerminalLinkPartialRange;
}

export interface TerminalLinkPartialRange {
  index: number;
  text: string;
}

const linkSuffixRegexEol = generateLinkSuffixRegex(true);
const linkSuffixRegex = generateLinkSuffixRegex(false);

function generateLinkSuffixRegex(eolOnly: boolean): RegExp {
  let rowIndex = 0;
  let colIndex = 0;
  let rowEndIndex = 0;
  let colEndIndex = 0;
  const row = () => `(?<row${rowIndex++}>\\d+)`;
  const col = () => `(?<col${colIndex++}>\\d+)`;
  const rowEnd = () => `(?<rowEnd${rowEndIndex++}>\\d+)`;
  const colEnd = () => `(?<colEnd${colEndIndex++}>\\d+)`;
  const eolSuffix = eolOnly ? "$" : "";

  const clauses = [
    `(?::|#| |['"],|, )${row()}([:.]${col()}(?:-(?:${rowEnd()}\\.)?${colEnd()})?)?${eolSuffix}`,
    `['"]?(?:,? |: ?| on )lines? ${row()}(?:-${rowEnd()})?(?:,? (?:col(?:umn)?|characters?) ${col()}(?:-${colEnd()})?)?${eolSuffix}`,
    `:? ?[\\[\\(]${row()}(?:(?:, ?|:)${col()})?[\\]\\)]${eolSuffix}`,
  ];

  return new RegExp(`(${clauses.join("|").replace(/ /g, "[\u00A0 ]")})`, eolOnly ? undefined : "g");
}

export function getTerminalLinkSuffix(link: string): TerminalLinkSuffix | null {
  return toLinkSuffix(linkSuffixRegexEol.exec(link));
}

function toLinkSuffix(match: RegExpExecArray | null): TerminalLinkSuffix | null {
  const groups = match?.groups;
  if (!groups || match.length < 1) {
    return null;
  }

  return {
    row: parseIntOptional(groups.row0 || groups.row1 || groups.row2),
    col: parseIntOptional(groups.col0 || groups.col1 || groups.col2),
    rowEnd: parseIntOptional(groups.rowEnd0 || groups.rowEnd1 || groups.rowEnd2),
    colEnd: parseIntOptional(groups.colEnd0 || groups.colEnd1 || groups.colEnd2),
    suffix: { index: match.index, text: match[0] },
  };
}

function parseIntOptional(value: string | undefined): number | undefined {
  return value === undefined ? undefined : parseInt(value, 10);
}

const enum RegexPathConstants {
  PathPrefix = "(?:\\.\\.?|\\~|file:\\/\\/)",
  PathSeparatorClause = "\\/",
  ExcludedPathCharactersClause = "[^\\0<>\\?\\s!`&*()'\":;\\\\]",
  ExcludedStartPathCharactersClause = "[^\\0<>\\?\\s!`&*()\\[\\]'\":;\\\\]",

  WinOtherPathPrefix = "\\.\\.?|\\~",
  WinPathSeparatorClause = "(?:\\\\|\\/)",
  WinExcludedPathCharactersClause = "[^\\0<>\\?\\|\\/\\s!`&*()'\":;]",
  WinExcludedStartPathCharactersClause = "[^\\0<>\\?\\|\\/\\s!`&*()\\[\\]'\":;]",
}

const unixLocalLinkClause = `(?:(?:${RegexPathConstants.PathPrefix}|(?:${RegexPathConstants.ExcludedStartPathCharactersClause}${RegexPathConstants.ExcludedPathCharactersClause}*))?(?:${RegexPathConstants.PathSeparatorClause}(?:${RegexPathConstants.ExcludedPathCharactersClause})+)+)`;
const winDrivePrefix = "(?:\\\\\\\\\\?\\\\|file:\\/\\/\\/)?[a-zA-Z]:";
const winLocalLinkClause = `(?:(?:(?:${winDrivePrefix}|${RegexPathConstants.WinOtherPathPrefix})|(?:${RegexPathConstants.WinExcludedStartPathCharactersClause}${RegexPathConstants.WinExcludedPathCharactersClause}*))?(?:${RegexPathConstants.WinPathSeparatorClause}(?:${RegexPathConstants.WinExcludedPathCharactersClause})+)+)`;

const asciiDigitRegex = /\d/;

export function detectTerminalLocalLinks(line: string): TerminalParsedLink[] {
  if (line.length < 2) {
    return [];
  }

  const hasForwardSlash = line.indexOf("/") !== -1;
  const hasBackslash = line.indexOf("\\") !== -1;
  const hasDigit = line.length >= 3 && asciiDigitRegex.test(line);

  let results = hasDigit ? detectLinksViaSuffix(line) : [];
  if (hasForwardSlash) {
    results = mergeNonConflicting(results, detectPathsNoSuffix(line, unixLocalLinkRegex));
  }
  if (
    hasBackslash ||
    (hasForwardSlash && (line.indexOf("|") !== -1 || line.indexOf("//") !== -1))
  ) {
    results = mergeNonConflicting(results, detectPathsNoSuffix(line, winLocalLinkRegex));
  }
  return results;
}

function isPathDelimiter(code: number): boolean {
  if (code <= 0x7f) {
    return (
      code === 0x20 || // space
      code === 0x7c || // |
      code === 0x3c || // <
      code === 0x3e || // >
      (code >= 0x09 && code <= 0x0d) // \t \n \v \f \r
    );
  }
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function detectLinksViaSuffix(line: string): TerminalParsedLink[] {
  const results: TerminalParsedLink[] = [];
  linkSuffixRegex.lastIndex = 0;

  let scanPos = 0;
  let pathStart = -1;
  let prevPathIndex = -1;
  let isSorted = true;

  let match: RegExpExecArray | null;
  while ((match = linkSuffixRegex.exec(line)) !== null) {
    if (!match.groups || match.length < 1) {
      break;
    }

    const suffixIndex = match.index;
    while (scanPos < suffixIndex) {
      const code = line.charCodeAt(scanPos);
      if (isPathDelimiter(code)) {
        pathStart = -1;
      } else if (pathStart === -1 && code !== 0x5b && code !== 0x28 && code !== 0x7b) {
        pathStart = scanPos;
      }
      scanPos += 1;
    }

    if (pathStart === -1) {
      continue;
    }

    const suffixText = match[0];
    const trimmed = trimPathPrefix(line, pathStart, suffixIndex, suffixText);
    if (!trimmed) {
      continue;
    }

    const suffix = toLinkSuffix(match);
    if (!suffix) {
      break;
    }

    const pathIndex = trimmed.startIndex + (trimmed.prefix?.text.length ?? 0);
    if (pathIndex < prevPathIndex) {
      isSorted = false;
    }
    prevPathIndex = pathIndex;

    const pathText = trimmed.path;
    results.push({
      path: {
        index: pathIndex,
        text: pathText,
      },
      prefix: trimmed.prefix,
      suffix,
    });

    const lastSubIndex = appendBracketSubLinks(
      results,
      pathText,
      pathIndex,
      trimmed.prefix,
      suffix,
    );
    if (lastSubIndex !== -1) {
      prevPathIndex = lastSubIndex;
    }
  }

  if (!isSorted) {
    results.sort((left, right) => left.path.index - right.path.index);
  }

  return results;
}

function appendBracketSubLinks(
  results: TerminalParsedLink[],
  pathText: string,
  pathIndex: number,
  prefix: TerminalLinkPartialRange | undefined,
  suffix: TerminalLinkSuffix,
): number {
  let lastSubIndex = -1;
  for (let i = 0; i < pathText.length; i += 1) {
    const code = pathText.charCodeAt(i);
    if (code === 0x5b /* [ */ || code === 0x28 /* ( */) {
      const nextCode = pathText.charCodeAt(i + 1);
      if (nextCode === 0x5d /* ] */ || nextCode === 0x29 /* ) */) {
        continue;
      }
      lastSubIndex = pathIndex + i + 1;
      results.push({
        path: {
          index: lastSubIndex,
          text: pathText.substring(i + 1),
        },
        prefix,
        suffix,
      });
    }
  }
  return lastSubIndex;
}

function trimPathPrefix(
  line: string,
  startIndex: number,
  endIndex: number,
  suffixText: string,
): {
  path: string;
  startIndex: number;
  prefix?: TerminalLinkPartialRange;
} | null {
  let prefixLen = 0;
  while (startIndex + prefixLen < endIndex) {
    const code = line.charCodeAt(startIndex + prefixLen);
    if (code !== 0x27 /* ' */ && code !== 0x22 /* " */) {
      break;
    }
    prefixLen += 1;
  }

  if (prefixLen === 0) {
    return { path: line.substring(startIndex, endIndex), startIndex };
  }

  const pathStart = startIndex + prefixLen;
  if (pathStart === endIndex) {
    return null;
  }

  const path = line.substring(pathStart, endIndex);
  const suffixQuote = suffixText.charCodeAt(0);
  if (
    prefixLen > 1 &&
    (suffixQuote === 0x27 || suffixQuote === 0x22) &&
    line.charCodeAt(pathStart - 1) === suffixQuote
  ) {
    const trimPrefixAmount = prefixLen - 1;
    const adjustedStart = startIndex + trimPrefixAmount;
    return {
      path,
      startIndex: adjustedStart,
      prefix: {
        index: adjustedStart,
        text: line[pathStart - 1] ?? "",
      },
    };
  }

  return {
    path,
    startIndex,
    prefix: {
      index: startIndex,
      text: line.substring(startIndex, pathStart),
    },
  };
}

const unixLocalLinkRegex = new RegExp(unixLocalLinkClause, "g");
const winLocalLinkRegex = new RegExp(winLocalLinkClause, "g");

function detectPathsNoSuffix(line: string, regex: RegExp): TerminalParsedLink[] {
  const results: TerminalParsedLink[] = [];
  const isUnifiedDiffHeader = line.startsWith("--- a/") || line.startsWith("+++ b/");
  const isGitDiffHeader = !isUnifiedDiffHeader && line.startsWith("diff --git");
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    let text = match[0];
    let index = match.index;
    if (!text) {
      break;
    }

    if (
      (isUnifiedDiffHeader && index === 4) ||
      (isGitDiffHeader && (text.startsWith("a/") || text.startsWith("b/")))
    ) {
      text = text.substring(2);
      index += 2;
    }

    results.push({
      path: { index, text },
      prefix: undefined,
      suffix: undefined,
    });
  }
  return results;
}

function mergeNonConflicting(
  existing: TerminalParsedLink[],
  candidates: TerminalParsedLink[],
): TerminalParsedLink[] {
  if (candidates.length === 0) {
    return existing;
  }
  if (existing.length === 0) {
    return candidates;
  }

  let accepted: TerminalParsedLink[] | undefined;
  let existingIdx = 0;
  let maxExistingEnd = -1;

  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i]!;
    const start = item.path.index;
    const end = start + item.path.text.length;

    while (existingIdx < existing.length && existing[existingIdx]!.path.index < end) {
      const existingItem = existing[existingIdx]!;
      const existingEnd =
        existingItem.suffix !== undefined
          ? existingItem.suffix.suffix.index + existingItem.suffix.suffix.text.length
          : existingItem.path.index + existingItem.path.text.length;
      if (existingEnd > maxExistingEnd) {
        maxExistingEnd = existingEnd;
      }
      existingIdx += 1;
    }

    if (maxExistingEnd <= start) {
      if (!accepted) {
        accepted = [item];
      } else {
        accepted.push(item);
      }
    }
  }

  if (!accepted) {
    return existing;
  }

  const merged: TerminalParsedLink[] = [];
  let i = 0;
  let j = 0;
  while (i < existing.length && j < accepted.length) {
    if (existing[i]!.path.index <= accepted[j]!.path.index) {
      merged.push(existing[i++]!);
    } else {
      merged.push(accepted[j++]!);
    }
  }
  while (i < existing.length) {
    merged.push(existing[i++]!);
  }
  while (j < accepted.length) {
    merged.push(accepted[j++]!);
  }
  return merged;
}
