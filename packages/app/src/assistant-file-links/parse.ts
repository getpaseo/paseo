import { isHardBlockedExternalProtocol } from "@getpaseo/protocol/link-classification";
import { ASSISTANT_FILE_EXTENSIONS } from "./extensions";

function safeDecodeURIComponent(value: string): string {
  if (!value.includes("%")) {
    return value;
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface InlinePathTarget {
  raw: string;
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

const FILE_PROTOCOL = "file:";
// Codex writes links to files it saw in its sandbox as `sandbox:/absolute/path`.
const SANDBOX_ABSOLUTE_PATH_LINK = /^sandbox:(\/(?!\/).*)$/i;
const INLINE_LINE_FRAGMENT = /^L([0-9]+)(?:C[0-9]+)?(?:-L?([0-9]+)(?:C[0-9]+)?)?$/i;
const INLINE_COLON_LINE_SUFFIX = /^(.+?):([0-9]+)(?::[0-9]+)?(?:-([0-9]+)(?::[0-9]+)?)?$/;
const INLINE_PAREN_LINE_SUFFIX = /^(.+?)\(([0-9]+)(?:,[0-9]+)?(?:-([0-9]+)(?:,[0-9]+)?)?\)$/;
const INLINE_WORD_LINE_SUFFIX = /^(.+?)\s+lines?\s+([0-9]+)(?:-([0-9]+))?$/i;
const EMPTY_LINES: Pick<InlinePathTarget, "lineStart" | "lineEnd"> = {
  lineStart: undefined,
  lineEnd: undefined,
};
export interface AssistantHrefParseOptions {
  workspaceRoot?: string;
  /** Authored document links resolve from this directory, independently of the workspace. */
  relativePathBase?: string;
  /** Authored links identify a file; only inferred text needs filename heuristics. */
  explicitLink?: boolean;
  /**
   * True only when `value` is a markdown href. Hrefs may be percent-encoded
   * (`my%20file.md`), so the path must be decoded. md4c passes an
   * angle-bracket destination through as written, so a href may also hold
   * literal spaces and non-ASCII characters. Raw path text (inline code,
   * linkified tokens) is not encoded; decoding it would send a real file
   * named `my%20file.md` to `my file.md`.
   */
  decodeHref?: boolean;
}

export type AssistantFileLinkClassification =
  | {
      kind: "external";
      raw: string;
    }
  | {
      kind: "directFile";
      target: InlinePathTarget;
    }
  | {
      kind: "ambiguousFileCandidate";
      target: InlinePathTarget;
    };

export interface NormalizedInlinePathTarget {
  directory: string;
  file?: string;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isQuoteChar(code: number): boolean {
  return code === 39 || code === 34 || code === 96;
}

function isDrivePathPrefix(value: string): boolean {
  if (value.length < 3) {
    return false;
  }
  const c2 = value.charCodeAt(2);
  return (
    value.charCodeAt(1) === 58 && (c2 === 47 || c2 === 92) && isAsciiLetter(value.charCodeAt(0))
  );
}

function isAbsolutePathFast(value: string): boolean {
  const len = value.length;
  if (len === 0) {
    return false;
  }
  const c0 = value.charCodeAt(0);
  if (c0 === 47) {
    return true;
  }
  if (c0 === 92) {
    return len >= 2 && value.charCodeAt(1) === 92;
  }
  return isDrivePathPrefix(value);
}

function hasFileProtocolPrefixSlow(value: string): boolean {
  const len = value.length;
  let i = 0;
  while (i < len && value.charCodeAt(i) <= 0x20) {
    i++;
  }
  const target = FILE_PROTOCOL;
  let matched = 0;
  while (i < len && matched < 5) {
    const ch = value.charCodeAt(i++);
    if (ch === 9 || ch === 10 || ch === 13) {
      continue;
    }
    const lower = ch >= 65 && ch <= 90 ? ch + 32 : ch;
    if (lower !== target.charCodeAt(matched)) {
      return false;
    }
    matched++;
  }
  return matched === 5;
}

function hasFileProtocolPrefix(value: string): boolean {
  if (value.length < 5) {
    return false;
  }
  const c0 = value.charCodeAt(0);
  if (c0 === 102 || c0 === 70) {
    const c1 = value.charCodeAt(1);
    const c2 = value.charCodeAt(2);
    const c3 = value.charCodeAt(3);
    const c4 = value.charCodeAt(4);
    if (
      (c1 === 105 || c1 === 73) &&
      (c2 === 108 || c2 === 76) &&
      (c3 === 101 || c3 === 69) &&
      c4 === 58
    ) {
      return true;
    }
    if (c1 > 13 && c2 > 13 && c3 > 13 && c4 > 13) {
      return false;
    }
    return hasFileProtocolPrefixSlow(value);
  }
  return c0 <= 0x20 && hasFileProtocolPrefixSlow(value);
}

function hasFileDoubleSlashPrefix(value: string): boolean {
  if (value.length < 7) {
    return false;
  }
  const c0 = value.charCodeAt(0);
  const c1 = value.charCodeAt(1);
  const c2 = value.charCodeAt(2);
  const c3 = value.charCodeAt(3);
  return (
    (c0 === 102 || c0 === 70) &&
    (c1 === 105 || c1 === 73) &&
    (c2 === 108 || c2 === 76) &&
    (c3 === 101 || c3 === 69) &&
    value.charCodeAt(4) === 58 &&
    value.charCodeAt(5) === 47 &&
    value.charCodeAt(6) === 47
  );
}

function normalizePathToken(value: string): string | null {
  let trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  let start = 0;
  let end = trimmed.length;
  if (isQuoteChar(trimmed.charCodeAt(0))) {
    start = 1;
  }
  if (end > start && isQuoteChar(trimmed.charCodeAt(end - 1))) {
    end -= 1;
  }
  if (start >= end) {
    return null;
  }
  if (start !== 0 || end !== trimmed.length) {
    trimmed = trimmed.slice(start, end);
  }

  return trimmed.includes("\\") ? trimmed.replaceAll("\\", "/") : trimmed;
}

function parseLineFragment(value: string): Pick<InlinePathTarget, "lineStart" | "lineEnd"> | null {
  const rawFragment = value.startsWith("#") ? value.slice(1) : value;
  if (!rawFragment) {
    return EMPTY_LINES;
  }

  const c0 = rawFragment.charCodeAt(0);
  if (c0 !== 76 && c0 !== 108) {
    return EMPTY_LINES;
  }

  const lineMatch = INLINE_LINE_FRAGMENT.exec(rawFragment);
  const lineStart = lineMatch?.[1] ? parseInt(lineMatch[1], 10) : undefined;
  const lineEnd = lineMatch?.[2] ? parseInt(lineMatch[2], 10) : undefined;

  if (
    (lineStart !== undefined && (!Number.isFinite(lineStart) || lineStart <= 0)) ||
    (lineEnd !== undefined && (!Number.isFinite(lineEnd) || lineEnd <= 0)) ||
    (lineStart !== undefined && lineEnd !== undefined && lineEnd < lineStart)
  ) {
    return null;
  }

  return { lineStart, lineEnd };
}

/**
 * Strict VSCode-style markers only.
 *
 * Supported:
 * - `filename:linenumber`
 * - `filename:linenumber:columnnumber` as a line target
 * - `filename:lineStart-lineEnd`
 *
 * Not supported (by design):
 * - plain `filename` (no line)
 * - `:linenumber` (range-only)
 */
export function parseInlinePathToken(value: string): InlinePathTarget | null {
  const rawValue = value ?? "";
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return null;
  }
  return parseInlinePathTokenTrimmed(rawValue, trimmed);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function matchInlineLineSuffix(trimmed: string): RegExpExecArray | null {
  const len = trimmed.length;
  if (len < 3) {
    return null;
  }

  const lastCode = trimmed.charCodeAt(len - 1);
  if (isAsciiDigit(lastCode)) {
    const lastColon = trimmed.lastIndexOf(":");
    if (lastColon >= 1 && isAsciiDigit(trimmed.charCodeAt(lastColon + 1))) {
      const colonMatch = INLINE_COLON_LINE_SUFFIX.exec(trimmed);
      if (colonMatch) {
        return colonMatch;
      }
    }
    if (len >= 8 && /\s/.test(trimmed)) {
      return INLINE_WORD_LINE_SUFFIX.exec(trimmed);
    }
    return null;
  }

  if (lastCode === 41 && len >= 4) {
    const lastParen = trimmed.lastIndexOf("(");
    if (lastParen >= 1 && isAsciiDigit(trimmed.charCodeAt(lastParen + 1))) {
      return INLINE_PAREN_LINE_SUFFIX.exec(trimmed);
    }
  }

  return null;
}

function parseInlinePathTokenTrimmed(rawValue: string, trimmed: string): InlinePathTarget | null {
  const match = matchInlineLineSuffix(trimmed);
  if (!match) {
    return null;
  }

  const basePathRaw = match[1]?.trim();
  if (!basePathRaw) {
    return null;
  }

  // Avoid accidentally treating URLs as file paths.
  if (basePathRaw.includes("://")) {
    return null;
  }

  const normalizedPath = normalizePathToken(basePathRaw);
  if (!normalizedPath) {
    return null;
  }

  const lineStart = parseInt(match[2], 10);
  if (!Number.isFinite(lineStart) || lineStart <= 0) {
    return null;
  }

  const lineEnd = match[3] ? parseInt(match[3], 10) : undefined;
  if (lineEnd !== undefined) {
    if (!Number.isFinite(lineEnd) || lineEnd <= 0) {
      return null;
    }
    if (lineEnd < lineStart) {
      return null;
    }
  }

  return {
    raw: rawValue,
    path: normalizedPath,
    lineStart,
    lineEnd,
  };
}

export function parseFileProtocolUrl(value: string): InlinePathTarget | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  return parseFileProtocolUrlTrimmed(value, trimmed);
}

function parseFileProtocolUrlTrimmed(rawValue: string, trimmed: string): InlinePathTarget | null {
  if (!hasFileProtocolPrefix(trimmed)) {
    return null;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsedUrl.protocol !== FILE_PROTOCOL) {
    return null;
  }

  const normalizedPath = normalizeFileUrlPath(parsedUrl.pathname);
  if (!normalizedPath) {
    return null;
  }

  const lines = parseLineFragment(parsedUrl.hash);
  if (!lines) {
    return null;
  }

  return {
    raw: rawValue,
    path: normalizedPath,
    ...lines,
  };
}

interface ParsedAssistantFileLinkResult {
  target: InlinePathTarget;
  relativeLocalPath?: string;
  resolvedUnderWorkspaceRoot?: boolean;
}

function parseAssistantInlinePathLinkFromTarget(
  inlinePathTarget: InlinePathTarget | null,
  options: Pick<AssistantHrefParseOptions, "decodeHref">,
): InlinePathTarget | null {
  if (!inlinePathTarget) {
    return null;
  }

  let pathPart = inlinePathTarget.path;
  if (options.decodeHref) {
    pathPart = safeDecodeURIComponent(pathPart);
  }
  const normalizedPath = normalizePathToken(pathPart);
  if (!normalizedPath || !isAbsolutePathFast(normalizedPath)) {
    return null;
  }

  return {
    ...inlinePathTarget,
    path: normalizedPath,
  };
}

export function classifyAssistantFileLink(
  value: string,
  options: AssistantHrefParseOptions = {},
): AssistantFileLinkClassification | null {
  const raw = value ?? "";
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const sandboxTarget = parseSandboxAbsolutePathLink(trimmed, options);
  if (sandboxTarget) {
    return { kind: "directFile", target: sandboxTarget };
  }

  const externalCheck = checkExternalHref(trimmed);
  if (externalCheck === true) {
    return {
      kind: "external",
      raw,
    };
  }

  // Inferred text with whitespace is prose, not a path. Authored link
  // destinations may hold spaces: `[x](<C:/paseo-link-test/claude code>)` reaches here raw.
  if (!options.explicitLink && /\s/.test(trimmed)) {
    return null;
  }

  const precomputedInlineTarget = externalCheck === false ? undefined : externalCheck;
  const parsed = parseAssistantFileLinkInternal(
    trimmed,
    trimmed,
    options,
    true,
    precomputedInlineTarget,
  );
  if (!parsed) {
    return null;
  }

  if (!options.explicitLink && parsed.relativeLocalPath !== undefined) {
    if (!parsed.relativeLocalPath.includes("/")) {
      if (parsed.resolvedUnderWorkspaceRoot) {
        return {
          kind: "ambiguousFileCandidate",
          target: parsed.target,
        };
      }
      const normalizedWorkspaceRoot = normalizePathInput(options.workspaceRoot);
      if (
        normalizedWorkspaceRoot &&
        isAllowedAbsolutePathNormalized(parsed.target.path, normalizedWorkspaceRoot)
      ) {
        return {
          kind: "ambiguousFileCandidate",
          target: parsed.target,
        };
      }
    }
  }

  return {
    kind: "directFile",
    target: parsed.target,
  };
}

/** A `sandbox:/abs/path` link is the plain absolute path; `raw` drops the prefix
 * so every later absolute-path check treats it like any other absolute path. */
function parseSandboxAbsolutePathLink(
  trimmed: string,
  options: AssistantHrefParseOptions,
): InlinePathTarget | null {
  const absolutePath = trimmed.match(SANDBOX_ABSOLUTE_PATH_LINK)?.[1];
  if (!absolutePath) {
    return null;
  }
  return parseAssistantFileLink(absolutePath, {
    ...options,
    explicitLink: true,
  });
}

export function parseAssistantFileLink(
  value: string,
  options: AssistantHrefParseOptions = {},
): InlinePathTarget | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = parseAssistantFileLinkInternal(value, trimmed, options, false, undefined);
  return parsed ? parsed.target : null;
}

function parseAssistantFileLinkInternal(
  rawValue: string,
  trimmedInput: string,
  options: AssistantHrefParseOptions,
  skipExternalCheck: boolean,
  precomputedInlineTarget: InlinePathTarget | null | undefined,
): ParsedAssistantFileLinkResult | null {
  const fileUrlTarget = parseFileProtocolUrlTrimmed(rawValue, trimmedInput);
  if (fileUrlTarget) {
    return { target: fileUrlTarget };
  }

  const trimmed = normalizeWindowsLinkPath(trimmedInput, options.workspaceRoot);
  if (!trimmed) {
    return null;
  }

  let inlineTarget = trimmed === trimmedInput ? precomputedInlineTarget : undefined;
  if (!skipExternalCheck) {
    const externalCheck = checkExternalHref(trimmed);
    if (externalCheck === true) {
      return null;
    }
    if (externalCheck !== false) {
      inlineTarget = externalCheck;
    }
  }

  if (inlineTarget === undefined) {
    inlineTarget = parseInlinePathTokenTrimmed(trimmed, trimmed);
  }

  const inlinePathTarget = parseAssistantInlinePathLinkFromTarget(inlineTarget, options);
  if (inlinePathTarget) {
    return { target: { ...inlinePathTarget, raw: rawValue } };
  }

  const windowsTarget = parseWindowsFileLink(trimmed, rawValue, options);
  if (windowsTarget) {
    return { target: windowsTarget };
  }

  const relativeResult = parseWorkspaceRelativeFileLinkInternal(trimmed, options, inlineTarget);
  if (relativeResult) {
    return relativeResult;
  }

  if (!isAbsolutePathFast(trimmed)) {
    return null;
  }

  // Hrefs go through URL parsing so `%`-escapes and `.`/`..` segments
  // normalize before decode. Raw paths must not: `new URL` percent-encodes
  // non-ASCII characters, which would corrupt `/tmp/开户.md` into the
  // still-encoded name.
  let pathPart: string;
  let hashPart: string;
  if (options.decodeHref) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed, "http://paseo.invalid");
    } catch {
      return null;
    }
    pathPart = safeDecodeURIComponent(parsedUrl.pathname);
    hashPart = parsedUrl.hash;
  } else {
    const hashIndex = trimmed.indexOf("#");
    pathPart = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
    hashPart = hashIndex >= 0 ? trimmed.slice(hashIndex) : "";
  }

  const normalizedPath = normalizePathToken(pathPart);
  if (!normalizedPath || !isAbsolutePathFast(normalizedPath)) {
    return null;
  }

  const lines = hashPart ? parseLineFragment(hashPart) : EMPTY_LINES;
  if (!lines) {
    return null;
  }

  return {
    target: {
      raw: rawValue,
      path: normalizedPath,
      ...lines,
    },
  };
}

export function isFileLookingAssistantToken(value: string): boolean {
  const normalized = normalizePathToken(value);
  if (
    !normalized ||
    /\s/.test(normalized) ||
    normalized.includes("?") ||
    normalized.includes("://")
  ) {
    return false;
  }

  const path = getHeuristicLocalPath(normalized);
  if (!path) {
    return false;
  }

  return isPlausibleAssistantLocalPath(path);
}

// A drive-based workspace identifies the target host's path syntax, even when
// the client runs elsewhere. Preserve the same spelling on POSIX hosts.
function normalizeWindowsLinkPath(value: string, workspaceRoot?: string): string {
  if (
    value.length >= 4 &&
    value.charCodeAt(0) === 47 &&
    value.charCodeAt(2) === 58 &&
    (value.charCodeAt(3) === 47 || value.charCodeAt(3) === 92) &&
    isAsciiLetter(value.charCodeAt(1))
  ) {
    const trimmedRoot = workspaceRoot?.trim();
    if (trimmedRoot && isDrivePathPrefix(trimmedRoot)) {
      return value.slice(1);
    }
  }
  return value;
}

const WINDOWS_FILE_LINK_PATTERN = /^([A-Za-z]:[\\/][^?#]*)(#[^?]+)?$/;

function parseWindowsFileLink(
  trimmed: string,
  raw: string,
  options: Pick<AssistantHrefParseOptions, "decodeHref"> = {},
): InlinePathTarget | null {
  if (!isDrivePathPrefix(trimmed)) {
    return null;
  }

  const windowsPathMatch = WINDOWS_FILE_LINK_PATTERN.exec(trimmed);
  if (!windowsPathMatch) {
    return null;
  }

  let pathPart = windowsPathMatch[1] ?? "";
  if (options.decodeHref) {
    pathPart = safeDecodeURIComponent(pathPart);
  }
  const normalizedPath = normalizePathToken(pathPart);
  if (!normalizedPath) {
    return null;
  }

  const hashPart = windowsPathMatch[2];
  const lines = hashPart ? parseLineFragment(hashPart) : EMPTY_LINES;
  if (!lines) {
    return null;
  }

  return {
    raw,
    path: normalizedPath,
    ...lines,
  };
}

function parseWorkspaceRelativeFileLinkInternal(
  value: string,
  options: AssistantHrefParseOptions,
  precomputedInlineTarget: InlinePathTarget | null | undefined,
): ParsedAssistantFileLinkResult | null {
  // cmd.exe variables are shell expressions. The file opener only resolves literal paths.
  if (
    !options.explicitLink &&
    value.charCodeAt(0) === 37 &&
    /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(options.workspaceRoot ?? "") &&
    /^%[^%\\/]+%[\\/]/.test(value)
  ) {
    return null;
  }
  const parsed = parseLocalPathParts(value, options, precomputedInlineTarget);
  if (!parsed || isAbsolutePathFast(parsed.path)) {
    return null;
  }

  if (isHomeRelativePath(parsed.path)) {
    return {
      target: {
        raw: value,
        path: parsed.path,
        ...parsed.lines,
      },
      relativeLocalPath: parsed.path,
      resolvedUnderWorkspaceRoot: false,
    };
  }

  const documentBase = options.explicitLink && normalizePathInput(options.relativePathBase);
  if (documentBase) {
    return {
      target: {
        raw: value,
        path: resolveDocumentRelativePath(parsed.path, documentBase),
        ...parsed.lines,
      },
      relativeLocalPath: parsed.path,
      resolvedUnderWorkspaceRoot: false,
    };
  }

  const workspaceRoot = normalizePathInput(options.workspaceRoot);
  if (!workspaceRoot) {
    return null;
  }

  const normalizedPath = resolveRelativePathUnderRoot(parsed.path, workspaceRoot);
  if (!normalizedPath) {
    return null;
  }

  return {
    target: {
      raw: value,
      path: normalizedPath,
      ...parsed.lines,
    },
    relativeLocalPath: parsed.path,
    resolvedUnderWorkspaceRoot: true,
  };
}

function isPlausibleLocalPathAfterDecode(
  beforeHash: string,
  decodedBeforeHash: string,
  explicitLink: boolean | undefined,
): boolean {
  if (explicitLink) {
    return true;
  }
  const plausiblePath =
    decodedBeforeHash !== beforeHash
      ? (parseInlinePathToken(decodedBeforeHash)?.path ?? decodedBeforeHash)
      : decodedBeforeHash;
  return isPlausibleAssistantLocalPath(plausiblePath);
}

function parseLocalPathParts(
  value: string,
  options: Pick<AssistantHrefParseOptions, "decodeHref" | "explicitLink"> = {},
  precomputedInlineTarget?: InlinePathTarget | null,
): {
  path: string;
  lines: Pick<InlinePathTarget, "lineStart" | "lineEnd">;
} | null {
  const normalized = normalizePathToken(value);
  if (!normalized || normalized.includes("?")) {
    return null;
  }

  const hashIndex = normalized.indexOf("#");
  let beforeHash: string;
  let fragmentLines: Pick<InlinePathTarget, "lineStart" | "lineEnd">;
  if (hashIndex >= 0) {
    beforeHash = normalized.slice(0, hashIndex);
    const parsedFragment = parseLineFragment(normalized.slice(hashIndex));
    if (!parsedFragment) {
      return null;
    }
    fragmentLines = parsedFragment;
  } else {
    beforeHash = normalized;
    fragmentLines = EMPTY_LINES;
  }

  // Split literal line markers before decoding; encoded punctuation belongs
  // to the filename. Raw inline-code/path text stays untouched.
  const inlinePathTarget =
    hashIndex < 0 && normalized === value && precomputedInlineTarget !== undefined
      ? precomputedInlineTarget
      : parseInlinePathToken(beforeHash);
  if (inlinePathTarget) {
    const pathPart = options.decodeHref
      ? safeDecodeURIComponent(inlinePathTarget.path)
      : inlinePathTarget.path;
    if (!options.explicitLink && !isPlausibleAssistantLocalPath(pathPart)) {
      return null;
    }
    return {
      path: pathPart,
      lines: {
        lineStart: inlinePathTarget.lineStart,
        lineEnd: inlinePathTarget.lineEnd,
      },
    };
  }

  if (!beforeHash || beforeHash.includes(":")) {
    return null;
  }

  const decodedBeforeHash = options.decodeHref ? safeDecodeURIComponent(beforeHash) : beforeHash;
  if (!isPlausibleLocalPathAfterDecode(beforeHash, decodedBeforeHash, options.explicitLink)) {
    return null;
  }

  return {
    path: decodedBeforeHash,
    lines: fragmentLines,
  };
}

export function normalizeInlinePathTarget(
  rawPath: string,
  cwd?: string,
): NormalizedInlinePathTarget | null {
  if (!rawPath) {
    return null;
  }

  const normalizedInput = normalizePathInput(rawPath);
  if (!normalizedInput) {
    return null;
  }

  let normalized = normalizedInput;
  const cwdRelative = resolvePathAgainstCwd(normalized, cwd);
  if (cwdRelative) {
    normalized = cwdRelative;
  }

  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2) || ".";
  }

  if (!normalized.length) {
    normalized = ".";
  }

  if (normalized === ".") {
    return { directory: "." };
  }

  if (normalized.endsWith("/")) {
    const dir = normalized.replace(/\/+$/, "");
    return { directory: dir.length > 0 ? dir : "." };
  }

  const lastSlash = normalized.lastIndexOf("/");
  const directory = lastSlash >= 0 ? normalized.slice(0, lastSlash) : ".";

  return {
    directory: directory.length > 0 ? directory : ".",
    file: normalized,
  };
}

function isAllowedAbsolutePathNormalized(
  pathValue: string,
  normalizedWorkspaceRoot: string,
): boolean {
  const comparePath = normalizePathForCompare(pathValue);
  const rootWithoutTrailing = normalizedWorkspaceRoot.endsWith("/")
    ? normalizedWorkspaceRoot.replace(/\/+$/, "") || "/"
    : normalizedWorkspaceRoot;
  const compareWorkspaceRoot = normalizePathForCompare(rootWithoutTrailing);
  const comparePrefix = compareWorkspaceRoot === "/" ? "/" : `${compareWorkspaceRoot}/`;

  return comparePath === compareWorkspaceRoot || comparePath.startsWith(comparePrefix);
}

function isHomeRelativePath(pathValue: string): boolean {
  return pathValue === "~" || pathValue.startsWith("~/") || pathValue.startsWith("~\\");
}

// Opaque (non-`://`) external URI schemes whose body can be purely numeric (e.g. `tel:5550100`,
// `sms:5550100`) and would otherwise collide with the `filename:line` inline path suffix rule.
const OPAQUE_EXTERNAL_URI_SCHEMES = new Set([
  "tel:",
  "sms:",
  "mailto:",
  "callto:",
  "facetime:",
  "facetime-audio:",
  "geo:",
  "urn:",
]);

function hasSchemePrefix(value: string, colonIdx: number): boolean {
  if (colonIdx < 1 || !isAsciiLetter(value.charCodeAt(0))) {
    return false;
  }
  for (let i = 1; i < colonIdx; i++) {
    const c = value.charCodeAt(i);
    if (
      !(
        (c >= 97 && c <= 122) ||
        (c >= 65 && c <= 90) ||
        (c >= 48 && c <= 57) ||
        c === 43 ||
        c === 45 ||
        c === 46
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether a trimmed href is external.
 * Returns `true` when external, `false` when not external, or an already-parsed
 * `InlinePathTarget` when `parseInlinePathTokenTrimmed` succeeded during disambiguation.
 */
function checkExternalHref(value: string): boolean | InlinePathTarget {
  const colonIdx = value.indexOf(":");
  if (colonIdx === -1) {
    return false;
  }

  if (value.includes("://", colonIdx)) {
    return !hasFileDoubleSlashPrefix(value);
  }

  if (!hasSchemePrefix(value, colonIdx)) {
    return false;
  }

  if (colonIdx === 1) {
    const c2 = value.charCodeAt(2);
    if (c2 === 47 || c2 === 92) {
      return false;
    }
  }

  const scheme = value.slice(0, colonIdx + 1).toLowerCase();
  if (isHardBlockedExternalProtocol(scheme) || OPAQUE_EXTERNAL_URI_SCHEMES.has(scheme)) {
    return true;
  }

  const inlinePathTarget = parseInlinePathTokenTrimmed(value, value);
  return inlinePathTarget ?? true;
}

export function isExternalHref(value: string): boolean {
  return checkExternalHref(value.trimEnd()) === true;
}

function getHeuristicLocalPath(value: string): string | null {
  const hashIndex = value.indexOf("#");
  let beforeHash: string;
  if (hashIndex >= 0) {
    beforeHash = value.slice(0, hashIndex);
    if (!parseLineFragment(value.slice(hashIndex))) {
      return null;
    }
  } else {
    beforeHash = value;
  }

  const inlinePathTarget = parseInlinePathToken(beforeHash);
  if (inlinePathTarget) {
    return inlinePathTarget.path;
  }

  if (!beforeHash || beforeHash.includes(":")) {
    return null;
  }

  return beforeHash;
}

function isPlausibleAssistantLocalPath(pathValue: string): boolean {
  const normalized = normalizePathToken(pathValue);
  if (!normalized) {
    return false;
  }

  if (isAbsolutePathFast(normalized)) {
    return true;
  }

  const explicitRelative =
    normalized.startsWith("./") || normalized.startsWith("../") || normalized.startsWith("~/");
  if (explicitRelative) {
    return true;
  }

  const firstSlash = normalized.indexOf("/");
  if (firstSlash === -1) {
    return isPlausibleAssistantFileName(normalized);
  }

  const firstSegment = normalized.slice(0, firstSlash);
  let end = normalized.length;
  while (end > firstSlash && normalized.charCodeAt(end - 1) === 47) {
    end--;
  }
  if (end <= firstSlash) {
    return isPlausibleAssistantFileName(firstSegment);
  }

  const lastSlash = normalized.lastIndexOf("/", end - 1);
  const lastSegment = normalized.slice(lastSlash + 1, end);
  return isPlausibleAssistantFileName(lastSegment) && !isDomainLikePathSegment(firstSegment);
}

function isPlausibleAssistantFileName(fileName: string | undefined): boolean {
  if (!fileName) {
    return false;
  }

  if (fileName.charCodeAt(0) === 46 && fileName.length > 1) {
    return true;
  }

  const lastDot = fileName.lastIndexOf(".");
  if (lastDot < 0) {
    return false;
  }

  const extension = fileName.slice(lastDot + 1).toLowerCase();
  return ASSISTANT_FILE_EXTENSIONS.has(extension);
}

const DOMAIN_LIKE_SEGMENT = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

function isDomainLikePathSegment(segment: string): boolean {
  return segment.includes(".") && DOMAIN_LIKE_SEGMENT.test(segment);
}

function resolveDocumentRelativePath(relativePath: string, baseDirectory: string): string {
  const prefix = baseDirectory.startsWith("/") ? "/" : "";
  const segments = baseDirectory.split("/").filter(Boolean);
  for (const segment of relativePath.split("/")) {
    const last = segments.at(-1) ?? "";
    if (!segment || segment === ".") continue;
    if (segment !== "..") {
      segments.push(segment);
    } else if (last && last !== "~" && last !== ".." && !/^[A-Za-z]:$/.test(last)) {
      segments.pop();
    } else if (!prefix && !/^[A-Za-z]:$/.test(last)) {
      segments.push("..");
    }
  }
  const resolved = prefix + segments.join("/");
  return /^[A-Za-z]:$/.test(resolved) ? `${resolved}/` : resolved;
}

function resolveRelativePathUnderRoot(pathValue: string, workspaceRoot: string): string | null {
  const normalizedPath = normalizePathToken(pathValue);
  if (!normalizedPath || isAbsolutePathFast(normalizedPath)) {
    return null;
  }

  const root = workspaceRoot.endsWith("/")
    ? workspaceRoot.replace(/\/+$/, "") || "/"
    : workspaceRoot;

  // Fast path: clean relative path without `.` / `..` segments or duplicate/trailing slashes.
  if (
    normalizedPath !== "." &&
    normalizedPath !== ".." &&
    !normalizedPath.startsWith("./") &&
    !normalizedPath.startsWith("../") &&
    !normalizedPath.endsWith("/") &&
    !normalizedPath.includes("//") &&
    !normalizedPath.includes("/.")
  ) {
    return root === "/" ? `/${normalizedPath}` : `${root}/${normalizedPath}`;
  }

  const pathSegments = normalizedPath.split("/");
  const resolvedSegments: string[] = [];
  for (const segment of pathSegments) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (resolvedSegments.length === 0) {
        return null;
      }
      resolvedSegments.pop();
      continue;
    }
    resolvedSegments.push(segment);
  }

  if (resolvedSegments.length === 0) {
    return root;
  }

  return root === "/" ? `/${resolvedSegments.join("/")}` : `${root}/${resolvedSegments.join("/")}`;
}

function normalizeFileUrlPath(pathname: string): string | null {
  if (!pathname) {
    return null;
  }

  const decodedRaw = safeDecodeURIComponent(pathname);
  const decoded = decodedRaw.includes("\\") ? decodedRaw.replaceAll("\\", "/") : decodedRaw;
  if (!decoded) {
    return null;
  }

  if (
    decoded.length >= 4 &&
    decoded.charCodeAt(0) === 47 &&
    decoded.charCodeAt(2) === 58 &&
    decoded.charCodeAt(3) === 47 &&
    isAsciiLetter(decoded.charCodeAt(1))
  ) {
    return decoded.slice(1);
  }

  return decoded;
}

let lastPathInputRaw: string | undefined;
let lastPathInputNormalized: string | null = null;

function normalizePathInput(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  if (value === lastPathInputRaw) {
    return lastPathInputNormalized;
  }

  const normalized = normalizePathToken(value);
  const result =
    normalized && normalized.includes("//") ? normalized.replace(/\/{2,}/g, "/") : normalized;
  lastPathInputRaw = value;
  lastPathInputNormalized = result;
  return result;
}

function resolvePathAgainstCwd(pathValue: string, cwd?: string): string | null {
  const normalizedCwd = normalizePathInput(cwd);
  if (!normalizedCwd || !isAbsolutePathFast(pathValue) || !isAbsolutePathFast(normalizedCwd)) {
    return null;
  }

  const normalizedCwdBase = normalizedCwd.endsWith("/")
    ? normalizedCwd.replace(/\/+$/, "") || "/"
    : normalizedCwd;
  const comparePath = normalizePathForCompare(pathValue);
  const compareCwd = normalizePathForCompare(normalizedCwdBase);
  const prefix = normalizedCwdBase === "/" ? "/" : `${normalizedCwdBase}/`;
  const comparePrefix = normalizePathForCompare(prefix);

  if (comparePath === compareCwd) {
    return ".";
  }

  if (comparePath.startsWith(comparePrefix)) {
    return pathValue.slice(prefix.length) || ".";
  }

  return null;
}

function normalizePathForCompare(value: string): string {
  return value.length >= 2 && value.charCodeAt(1) === 58 && isAsciiLetter(value.charCodeAt(0))
    ? value.toLowerCase()
    : value;
}
