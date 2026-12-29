import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export const CHROME_FILE_NAME = "window-chrome.json";

const SCHEMA_VERSION = 1;
const DEFAULT_DARK_BACKGROUND = "#000000";
const DEFAULT_LIGHT_BACKGROUND = "#ffffff";

export type ChromeAppearance = "system" | "dark" | "light";

export interface StartupChromePreference {
  appearance: ChromeAppearance;
  backgroundColor?: string;
  darkBackgroundColor?: string;
  lightBackgroundColor?: string;
}

export interface StartupWindowChrome {
  backgroundColor: string;
  themeSource: ChromeAppearance;
}

export interface StartupChromeWriteInput {
  version?: number;
  appearance: ChromeAppearance;
  backgroundColor?: string;
  darkBackgroundColor?: string;
  lightBackgroundColor?: string;
}

export interface StartupChromeStore {
  /**
   * Resolves the frame-0 background color and `nativeTheme.themeSource`.
   * Reads `window-chrome.json` once on first access and retains any subsequent
   * valid `save()` preference in memory so a failed disk write cannot revert
   * live windows when another window opens.
   */
  load(isOsDark: boolean): StartupWindowChrome;
  /**
   * Validates, caches in memory, deduplicates, and atomically persists the
   * preference. Returns `true` if persisted (or already persisted identically)
   * and `false` on invalid input or I/O failure. Never throws.
   */
  save(payload: StartupChromeWriteInput): boolean;
}

const HEX_DIGITS = /^[0-9a-fA-F]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isChromeAppearance(value: unknown): value is ChromeAppearance {
  return value === "system" || value === "dark" || value === "light";
}

export function getStartupChromePath(userDataPath: string): string {
  return path.join(userDataPath, CHROME_FILE_NAME);
}

function normalizeCssHexColor(input: string): string | null {
  const trimmed = input.trim();
  const hex = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (!HEX_DIGITS.test(hex)) {
    return null;
  }
  const lower = hex.toLowerCase();
  if (lower.length === 3) {
    const [r, g, b] = lower;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  if (lower.length === 6 || lower.length === 8) {
    return `#${lower}`;
  }
  return null;
}

/**
 * Parses CSS `#RGB`, `#RRGGBB`, or `#RRGGBBAA` (with or without `#`) and
 * converts it to Electron's `BrowserWindow.backgroundColor` format (`#RRGGBB`
 * or `#AARRGGBB`). Opaque `#RRGGBBff` collapses to `#rrggbb`.
 */
export function normalizeHexColorForElectron(input: string): string | null {
  const cssHex = normalizeCssHexColor(input);
  if (cssHex === null) {
    return null;
  }
  if (cssHex.length === 9) {
    const rgb = cssHex.slice(1, 7);
    const alpha = cssHex.slice(7, 9);
    if (alpha === "ff") {
      return `#${rgb}`;
    }
    return `#${alpha}${rgb}`;
  }
  return cssHex;
}

interface RawStartupChromeRecord {
  version?: unknown;
  appearance?: unknown;
  backgroundColor?: unknown;
  darkBackgroundColor?: unknown;
  lightBackgroundColor?: unknown;
}

function parseVersionAndAppearance(
  rawObject: RawStartupChromeRecord,
): { appearance: ChromeAppearance } | null {
  if (Object.hasOwn(rawObject, "version") && rawObject.version !== undefined) {
    if (rawObject.version !== SCHEMA_VERSION) {
      return null;
    }
  }
  if (!isChromeAppearance(rawObject.appearance)) {
    return null;
  }
  return { appearance: rawObject.appearance };
}

function readNormalizedColor(
  record: RawStartupChromeRecord,
  key: "backgroundColor" | "darkBackgroundColor" | "lightBackgroundColor",
  normalize: (value: string) => string | null,
): string | undefined {
  const value = record[key];
  if (typeof value !== "string") {
    return undefined;
  }
  return normalize(value) ?? undefined;
}

function toElectronPreference(record: RawStartupChromeRecord): StartupChromePreference | null {
  const header = parseVersionAndAppearance(record);
  if (!header) {
    return null;
  }

  const backgroundColor = readNormalizedColor(
    record,
    "backgroundColor",
    normalizeHexColorForElectron,
  );
  const darkBackgroundColor = readNormalizedColor(
    record,
    "darkBackgroundColor",
    normalizeHexColorForElectron,
  );
  const lightBackgroundColor = readNormalizedColor(
    record,
    "lightBackgroundColor",
    normalizeHexColorForElectron,
  );

  return {
    appearance: header.appearance,
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    ...(darkBackgroundColor !== undefined ? { darkBackgroundColor } : {}),
    ...(lightBackgroundColor !== undefined ? { lightBackgroundColor } : {}),
  };
}

/**
 * Parses persisted startup window chrome JSON. Returns `null` for corrupt JSON,
 * unsupported schema versions, or unknown appearance modes. Unknown extra fields
 * are ignored for forward compatibility.
 */
export function parseStartupChromePreference(raw: string): StartupChromePreference | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  return toElectronPreference(parsed);
}

export function resolveStartupWindowChrome(
  preference: StartupChromePreference | null,
  isOsDark: boolean,
): StartupWindowChrome {
  const defaultSystemColor = isOsDark ? DEFAULT_DARK_BACKGROUND : DEFAULT_LIGHT_BACKGROUND;
  if (!preference) {
    return {
      backgroundColor: defaultSystemColor,
      themeSource: "system",
    };
  }
  if (preference.appearance === "system") {
    return {
      backgroundColor: isOsDark
        ? (preference.darkBackgroundColor ?? DEFAULT_DARK_BACKGROUND)
        : (preference.lightBackgroundColor ?? DEFAULT_LIGHT_BACKGROUND),
      themeSource: "system",
    };
  }
  if (preference.appearance === "dark") {
    return {
      backgroundColor: preference.backgroundColor ?? DEFAULT_DARK_BACKGROUND,
      themeSource: "dark",
    };
  }
  return {
    backgroundColor: preference.backgroundColor ?? DEFAULT_LIGHT_BACKGROUND,
    themeSource: "light",
  };
}

function readPreferenceFromDisk(filePath: string): StartupChromePreference | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    return parseStartupChromePreference(raw);
  } catch {
    return null;
  }
}

/**
 * Synchronously reads `window-chrome.json` and resolves the frame-0 background
 * color and `nativeTheme.themeSource`. Never throws: any read or parse error
 * falls back to `"system"` (`#000000` on Dark OS, `#ffffff` on Light OS).
 */
export function loadStartupWindowChrome(filePath: string, isOsDark: boolean): StartupWindowChrome {
  return resolveStartupWindowChrome(readPreferenceFromDisk(filePath), isOsDark);
}

/**
 * Validates and serializes startup window chrome into the canonical v1 JSON
 * format (preserving CSS `#RRGGBB` / `#RRGGBBAA` byte order for cross-runtime
 * compatibility and lossless reload). Returns `null` when invalid.
 */
function serializeStartupChromePreference(payload: StartupChromeWriteInput): string | null {
  if (!isRecord(payload)) {
    return null;
  }
  const header = parseVersionAndAppearance(payload);
  if (!header) {
    return null;
  }

  const backgroundColor = readNormalizedColor(payload, "backgroundColor", normalizeCssHexColor);
  const document: {
    version: 1;
    appearance: ChromeAppearance;
    backgroundColor?: string;
    darkBackgroundColor?: string;
    lightBackgroundColor?: string;
  } = {
    version: SCHEMA_VERSION,
    appearance: header.appearance,
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
  };

  if (header.appearance === "system") {
    const darkBackgroundColor = readNormalizedColor(
      payload,
      "darkBackgroundColor",
      normalizeCssHexColor,
    );
    const lightBackgroundColor = readNormalizedColor(
      payload,
      "lightBackgroundColor",
      normalizeCssHexColor,
    );
    if (darkBackgroundColor !== undefined) {
      document.darkBackgroundColor = darkBackgroundColor;
    }
    if (lightBackgroundColor !== undefined) {
      document.lightBackgroundColor = lightBackgroundColor;
    }
  }

  return JSON.stringify(document);
}

function writeSerializedAtomically(filePath: string, serialized: string): boolean {
  try {
    if (readFileSync(filePath, "utf8") === serialized) {
      return true;
    }
  } catch {
    // Missing or unreadable file: proceed to write a fresh copy.
  }

  let tmpPath: string | null = null;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    tmpPath = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, serialized, "utf8");
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    if (tmpPath !== null) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failures after a write/rename error.
      }
    }
    return false;
  }
}

/**
 * Validates and atomically persists `window-chrome.json` via sibling
 * `<file>.<pid>.tmp` + `renameSync`. Deduplicates identical content already on
 * disk, cleans up the temp file on failure, and swallows all I/O errors.
 */
export function saveStartupWindowChrome(
  filePath: string,
  payload: StartupChromeWriteInput,
): boolean {
  const serialized = serializeStartupChromePreference(payload);
  if (serialized === null) {
    return false;
  }
  return writeSerializedAtomically(filePath, serialized);
}

export function createStartupChromeStore(filePath: string): StartupChromeStore {
  let inMemoryPreference: StartupChromePreference | null | undefined;
  let lastPersistedJson: string | null = null;

  return {
    load(isOsDark: boolean): StartupWindowChrome {
      if (inMemoryPreference === undefined) {
        inMemoryPreference = readPreferenceFromDisk(filePath);
      }
      return resolveStartupWindowChrome(inMemoryPreference, isOsDark);
    },

    save(payload: StartupChromeWriteInput): boolean {
      const serialized = serializeStartupChromePreference(payload);
      if (serialized === null) {
        return false;
      }

      const nextPreference = toElectronPreference(payload);
      if (nextPreference !== null) {
        inMemoryPreference = nextPreference;
      }

      if (serialized === lastPersistedJson) {
        return true;
      }

      const wrote = writeSerializedAtomically(filePath, serialized);
      if (wrote) {
        lastPersistedJson = serialized;
      }
      return wrote;
    },
  };
}
