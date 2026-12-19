import { isAbsolute, join, resolve } from "node:path";
import { ownRetainedString } from "./own-retained-string.js";
import { trimGitSpace } from "./ref-name.js";

export interface ParsedConfigIncludes {
  readonly paths: readonly string[];
  readonly hasConditionalInclude: boolean;
  readonly hasOnBranch: boolean;
}

export function resolveIncludeConfigPath(input: {
  readonly includePath: string;
  readonly baseDir: string;
  readonly home: string;
}): string | null {
  const { includePath, baseDir, home } = input;
  if (includePath === "~") {
    return ownRetainedString(home);
  }
  if (includePath.startsWith("~/")) {
    return ownRetainedString(join(home, includePath.slice(2)));
  }
  if (includePath.startsWith("~")) {
    // Named-user expansion (~user/path) depends on OS user DB; decline signing cleanly.
    return null;
  }
  if (isAbsolute(includePath)) {
    return ownRetainedString(includePath);
  }
  return ownRetainedString(resolve(baseDir, includePath));
}

function joinGitConfigContinuedLines(configText: string): string {
  if (!configText.includes("\\\n") && !configText.includes("\\\r\n")) {
    return configText;
  }
  let out = "";
  let inQuotes = false;
  let inComment = false;
  for (let index = 0; index < configText.length; index += 1) {
    const char = configText[index];
    if (char === "\n") {
      inComment = false;
      inQuotes = false;
      out += char;
      continue;
    }
    if (inComment) {
      out += char;
      continue;
    }
    if (char === "\\") {
      const next = configText[index + 1];
      if (next === "\n") {
        index += 1;
        continue;
      }
      if (next === "\r" && configText[index + 2] === "\n") {
        index += 2;
        continue;
      }
      if (next !== undefined) {
        out += char + next;
        index += 1;
        continue;
      }
    }
    if (char === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && (char === "#" || char === ";")) {
      inComment = true;
    }
    out += char;
  }
  return out;
}

function parseConfigSection(line: string): { readonly name: string; readonly rest: string } | null {
  if (!line.startsWith("[")) {
    return null;
  }
  let quote: string | null = null;
  for (let index = 1; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char !== "]") {
      continue;
    }
    return {
      name: line.slice(1, index).replace(/\\(.)/g, "$1").trim().toLowerCase(),
      rest: line.slice(index + 1).trim(),
    };
  }
  return null;
}

function decodeGitConfigEscape(escaped: string): string {
  if (escaped === "n") {
    return "\n";
  }
  if (escaped === "t") {
    return "\t";
  }
  if (escaped === "b") {
    return "\b";
  }
  return escaped;
}

function parseQuotedConfigValue(rawValue: string): string | null {
  if (rawValue[0] !== '"') {
    return null;
  }
  let out = "";
  for (let index = 1; index < rawValue.length; index += 1) {
    const char = rawValue[index];
    if (char === "\\" && index + 1 < rawValue.length) {
      index += 1;
      out += decodeGitConfigEscape(rawValue[index]);
      continue;
    }
    if (char === '"') {
      const trailing = trimGitSpace(rawValue.slice(index + 1));
      if (trailing && !trailing.startsWith("#") && !trailing.startsWith(";")) {
        return null;
      }
      return out;
    }
    out += char;
  }
  return null;
}

function stripInlineConfigComment(value: string): string {
  let out = "";
  let inQuotes = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    if (char === "\\" && index + 1 < value.length) {
      index += 1;
      out += decodeGitConfigEscape(value[index]);
      continue;
    }
    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (char === "#" || char === ";")) {
      break;
    }
    out += char;
  }
  return trimGitSpace(out);
}

function parseIncludedPathFromLine(line: string): string | null {
  const match = line.match(/^path[ \t]*=[ \t]*(.+)$/i);
  if (!match) {
    return null;
  }
  const rawValue = trimGitSpace(match[1]);
  if (!rawValue) {
    return null;
  }
  const quoted = parseQuotedConfigValue(rawValue);
  if (quoted !== null) {
    return quoted;
  }
  const unquoted = stripInlineConfigComment(rawValue);
  return unquoted || null;
}

/**
 * Extracts `[include]` and `[includeIf ...]` `path = ...` targets and conditional-include flags
 * from a Git config file. Returns `null` if an unsupported `~user/` expansion is encountered
 * (caller declines signing).
 */
export function parseIncludedConfigMetadata(input: {
  readonly configText: string;
  readonly baseDir: string;
  readonly home: string;
}): ParsedConfigIncludes | null {
  const { configText, baseDir, home } = input;
  const logicalText = joinGitConfigContinuedLines(configText);
  const includedPaths: string[] = [];
  let inIncludeSection = false;
  let hasConditionalInclude = false;
  let hasOnBranch = false;
  let cursor = 0;
  while (cursor <= logicalText.length) {
    const newlineIndex = logicalText.indexOf("\n", cursor);
    const end = newlineIndex === -1 ? logicalText.length : newlineIndex;
    const lineEnd = end > cursor && logicalText.charCodeAt(end - 1) === 13 ? end - 1 : end;
    let line = logicalText.slice(cursor, lineEnd).trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) {
      if (newlineIndex === -1) {
        break;
      }
      cursor = newlineIndex + 1;
      continue;
    }
    if (line.charCodeAt(0) === 91) {
      const section = parseConfigSection(line);
      if (section) {
        const isConditional = /^includeif[\s.]/.test(section.name);
        inIncludeSection = section.name === "include" || isConditional;
        hasConditionalInclude ||= isConditional;
        hasOnBranch ||= isConditional && /^includeif[\s.]+["']?onbranch:/.test(section.name);
        line = section.rest;
      }
    }
    if (inIncludeSection) {
      const rawInclude = parseIncludedPathFromLine(line);
      if (rawInclude) {
        const resolved = resolveIncludeConfigPath({
          includePath: rawInclude,
          baseDir,
          home,
        });
        if (resolved === null) {
          return null;
        }
        includedPaths.push(ownRetainedString(resolved));
      }
    }
    if (newlineIndex === -1) {
      break;
    }
    cursor = newlineIndex + 1;
  }
  return {
    paths: includedPaths,
    hasConditionalInclude,
    hasOnBranch,
  };
}
