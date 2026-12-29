import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHROME_FILE_NAME,
  createStartupChromeStore,
  getStartupChromePath,
  loadStartupWindowChrome,
  normalizeHexColorForElectron,
  parseStartupChromePreference,
  resolveStartupWindowChrome,
  saveStartupWindowChrome,
} from "./startup-chrome.js";

const tempDirs: string[] = [];

function createTempDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `paseo-startup-chrome-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      chmodSync(dir, 0o755);
    } catch {
      // Ignore cleanup errors on already-removed dirs.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("startup-chrome", () => {
  it("uses window-chrome.json under the provided userData directory", () => {
    expect(CHROME_FILE_NAME).toBe("window-chrome.json");
    expect(getStartupChromePath("/tmp/paseo-user-data")).toBe(
      path.join("/tmp/paseo-user-data", "window-chrome.json"),
    );
  });

  it("defaults to system black on Dark OS and white on Light OS when missing", () => {
    const dir = createTempDir("missing");
    const filePath = getStartupChromePath(dir);

    expect(loadStartupWindowChrome(filePath, true)).toEqual({
      backgroundColor: "#000000",
      themeSource: "system",
    });
    expect(loadStartupWindowChrome(filePath, false)).toEqual({
      backgroundColor: "#ffffff",
      themeSource: "system",
    });
  });

  it("forces white and light themeSource when explicit light is persisted on Dark OS", () => {
    const pref = parseStartupChromePreference(
      JSON.stringify({
        version: 1,
        appearance: "light",
        backgroundColor: "#FFFFFF",
      }),
    );

    expect(pref).not.toBeNull();
    expect(resolveStartupWindowChrome(pref, true)).toEqual({
      backgroundColor: "#ffffff",
      themeSource: "light",
    });
  });

  it("forces Claude dark background and ignores unknown future fields", () => {
    const pref = parseStartupChromePreference(
      JSON.stringify({
        version: 1,
        appearance: "dark",
        backgroundColor: "#1F1F1E",
        futureField: true,
        nestedFuture: { enabled: 1 },
      }),
    );

    expect(pref).not.toBeNull();
    expect(resolveStartupWindowChrome(pref, false)).toEqual({
      backgroundColor: "#1f1f1e",
      themeSource: "dark",
    });
  });

  it("switches between dark and light colors when appearance is system", () => {
    const pref = parseStartupChromePreference(
      JSON.stringify({
        version: 1,
        appearance: "system",
        backgroundColor: "#ffffff",
        darkBackgroundColor: "#181B1A",
        lightBackgroundColor: "#f4f5f6",
      }),
    );

    expect(resolveStartupWindowChrome(pref, true)).toEqual({
      backgroundColor: "#181b1a",
      themeSource: "system",
    });
    expect(resolveStartupWindowChrome(pref, false)).toEqual({
      backgroundColor: "#f4f5f6",
      themeSource: "system",
    });
  });

  it("falls back to system defaults on corrupt JSON, unsupported version, unknown appearance, and unreadable directory", () => {
    const dir = createTempDir("corrupt");
    const filePath = getStartupChromePath(dir);

    writeFileSync(filePath, "{not-valid-json", "utf8");
    expect(loadStartupWindowChrome(filePath, true)).toEqual({
      backgroundColor: "#000000",
      themeSource: "system",
    });

    writeFileSync(
      filePath,
      JSON.stringify({ version: 99, appearance: "light", backgroundColor: "#ffffff" }),
      "utf8",
    );
    expect(loadStartupWindowChrome(filePath, true)).toEqual({
      backgroundColor: "#000000",
      themeSource: "system",
    });

    writeFileSync(
      filePath,
      JSON.stringify({ version: 1, appearance: "sepia", backgroundColor: "#fefefe" }),
      "utf8",
    );
    expect(loadStartupWindowChrome(filePath, false)).toEqual({
      backgroundColor: "#ffffff",
      themeSource: "system",
    });

    // Directory in place of file must not throw.
    expect(loadStartupWindowChrome(dir, true)).toEqual({
      backgroundColor: "#000000",
      themeSource: "system",
    });
  });

  it("normalizes #RGB, #RRGGBB, and #RRGGBBAA hex colors for Electron and rejects invalid values", () => {
    expect(normalizeHexColorForElectron("#fff")).toBe("#ffffff");
    expect(normalizeHexColorForElectron("#0A0")).toBe("#00aa00");
    expect(normalizeHexColorForElectron("#1f1f1e")).toBe("#1f1f1e");
    expect(normalizeHexColorForElectron(" 282C34 ")).toBe("#282c34");
    expect(normalizeHexColorForElectron("#334455FF")).toBe("#334455");
    expect(normalizeHexColorForElectron("#33445580")).toBe("#80334455");

    expect(normalizeHexColorForElectron("")).toBeNull();
    expect(normalizeHexColorForElectron("#1234")).toBeNull();
    expect(normalizeHexColorForElectron("#12345")).toBeNull();
    expect(normalizeHexColorForElectron("#1234567")).toBeNull();
    expect(normalizeHexColorForElectron("#123456789")).toBeNull();
    expect(normalizeHexColorForElectron("#+12345")).toBeNull();
    expect(normalizeHexColorForElectron("rgb(0,0,0)")).toBeNull();

    const pref = parseStartupChromePreference(
      JSON.stringify({
        version: 1,
        appearance: "dark",
        backgroundColor: "not-a-color",
      }),
    );
    expect(resolveStartupWindowChrome(pref, false)).toEqual({
      backgroundColor: "#000000",
      themeSource: "dark",
    });
  });

  it("persists CSS #RRGGBBAA colors without double-converting them on reload", () => {
    const dir = createTempDir("hex8");
    const filePath = getStartupChromePath(dir);

    expect(
      saveStartupWindowChrome(filePath, {
        appearance: "dark",
        backgroundColor: "#33445580",
      }),
    ).toBe(true);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({
      version: 1,
      appearance: "dark",
      backgroundColor: "#33445580",
    });
    expect(loadStartupWindowChrome(filePath, false)).toEqual({
      backgroundColor: "#80334455",
      themeSource: "dark",
    });

    expect(
      saveStartupWindowChrome(filePath, {
        appearance: "dark",
        backgroundColor: "#334455FF",
      }),
    ).toBe(true);
    expect(loadStartupWindowChrome(filePath, false)).toEqual({
      backgroundColor: "#334455",
      themeSource: "dark",
    });
  });

  it("atomically saves valid payloads, omits system colors for non-system appearance, deduplicates identical writes, and leaves prior file intact on invalid write", () => {
    const dir = createTempDir("save");
    const nested = path.join(dir, "nested");
    const filePath = getStartupChromePath(nested);

    expect(
      saveStartupWindowChrome(filePath, {
        appearance: "dark",
        backgroundColor: "#1f1f1e",
        darkBackgroundColor: "#000000",
        lightBackgroundColor: "#ffffff",
      }),
    ).toBe(true);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({
      version: 1,
      appearance: "dark",
      backgroundColor: "#1f1f1e",
    });
    const firstInode = statSync(filePath).ino;

    // Identical write is deduplicated (same inode, no rewrite).
    expect(
      saveStartupWindowChrome(filePath, {
        appearance: "dark",
        backgroundColor: "#1f1f1e",
      }),
    ).toBe(true);
    expect(statSync(filePath).ino).toBe(firstInode);

    // Invalid appearance is rejected without touching the existing file or leaving a .tmp file.
    expect(
      saveStartupWindowChrome(filePath, {
        appearance: "sepia" as never,
        backgroundColor: "#ffffff",
      }),
    ).toBe(false);
    expect(loadStartupWindowChrome(filePath, false)).toEqual({
      backgroundColor: "#1f1f1e",
      themeSource: "dark",
    });
    expect(readdirSync(nested)).toEqual([CHROME_FILE_NAME]);
  });

  it("retains live preference in memory across failed writes, deduplicates successful writes, and retries failed ones", () => {
    const dir = createTempDir("store");
    const targetDirAsFile = path.join(dir, CHROME_FILE_NAME);
    mkdirSync(targetDirAsFile);

    const store = createStartupChromeStore(targetDirAsFile);
    expect(store.load(true)).toEqual({
      backgroundColor: "#000000",
      themeSource: "system",
    });

    // Save fails (target is a directory), yet in-memory preference updates so a new window stays dark.
    expect(
      store.save({
        appearance: "dark",
        backgroundColor: "#1f1f1e",
      }),
    ).toBe(false);
    expect(store.load(false)).toEqual({
      backgroundColor: "#1f1f1e",
      themeSource: "dark",
    });

    // Invalid writes are ignored without clobbering the live in-memory preference.
    expect(
      store.save({
        appearance: "sepia" as never,
        backgroundColor: "#ffffff",
      }),
    ).toBe(false);
    expect(store.load(false)).toEqual({
      backgroundColor: "#1f1f1e",
      themeSource: "dark",
    });

    // Once disk becomes writable, retrying the same preference persists it cleanly.
    rmSync(targetDirAsFile, { recursive: true, force: true });
    expect(
      store.save({
        appearance: "dark",
        backgroundColor: "#1f1f1e",
      }),
    ).toBe(true);
    expect(loadStartupWindowChrome(targetDirAsFile, false)).toEqual({
      backgroundColor: "#1f1f1e",
      themeSource: "dark",
    });
    const firstInode = statSync(targetDirAsFile).ino;
    expect(
      store.save({
        appearance: "dark",
        backgroundColor: "#1f1f1e",
      }),
    ).toBe(true);
    expect(statSync(targetDirAsFile).ino).toBe(firstInode);
  });

  it("swallows write failures and leaves no lingering .tmp file", () => {
    const dir = createTempDir("fail-rename");
    // Target path is an existing directory, so atomic rename fails cleanly.
    const targetDirAsFile = path.join(dir, CHROME_FILE_NAME);
    mkdirSync(targetDirAsFile);

    expect(
      saveStartupWindowChrome(targetDirAsFile, {
        appearance: "light",
        backgroundColor: "#ffffff",
      }),
    ).toBe(false);
    expect(existsSync(`${targetDirAsFile}.${process.pid}.tmp`)).toBe(false);
  });
});
