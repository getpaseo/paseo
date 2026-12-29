import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginThemeContribution } from "@getpaseo/plugin";
import { afterEach, describe, expect, it } from "vitest";
import { APP_SETTINGS_KEY } from "@/hooks/use-settings/keys";
import { darkClaudeTheme, darkPureBlackTheme, darkTheme, lightTheme } from "./theme";
import { resolveInitialTheme } from "./initial-theme.gpui";

const MOCHA_CONTRIBUTION: PluginThemeContribution = {
  id: "mocha",
  name: "Catppuccin Mocha",
  appearance: "dark",
  colors: {
    background: "#1e1e2e",
    foreground: "#cdd6f4",
    raised: "#313244",
    control: "#45475a",
    border: "#45475a",
    accent: "#cba6f7",
    mutedForeground: "#a6adc8",
    ring: "#6c7086",
  },
};

const LATTE_CONTRIBUTION: PluginThemeContribution = {
  id: "latte",
  name: "Catppuccin Latte",
  appearance: "light",
  colors: {
    background: "#eff1f5",
    foreground: "#4c4f69",
    raised: "#e6e9ef",
    control: "#ccd0da",
    border: "#bcc0cc",
    accent: "#8839ef",
    mutedForeground: "#6c6f85",
    ring: "#9ca0b0",
  },
};

const tempDirs: string[] = [];

function createTempAppDataDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-initial-theme-"));
  tempDirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function writeStorageRecord(appDataDir: string, key: string, value: string): void {
  const dir = path.join(appDataDir, "paseo-gpui", "storage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sha256(key)}.json`), JSON.stringify({ key, value }), "utf8");
}

function writeRawStorageFile(appDataDir: string, key: string, rawContent: string): void {
  const dir = path.join(appDataDir, "paseo-gpui", "storage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sha256(key)}.json`), rawContent, "utf8");
}

function readFromDisk(appDataDir: string) {
  return resolveInitialTheme({
    appDataDir,
    hashKey: sha256,
    readFileSync: (filePath) => readFileSync(filePath, "utf8"),
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("initial-theme.gpui", () => {
  it("resolves missing storage file to system (dark #000000 / light #ffffff)", () => {
    const appDataDir = createTempAppDataDir();

    const result = readFromDisk(appDataDir);

    expect(result.unistylesSettings).toEqual({ adaptiveThemes: true });
    expect(result.themes.dark.colors.surface0).toBe(darkPureBlackTheme.colors.surface0);
    expect(result.themes.dark.colors.surface0).toBe("#000000");
    expect(result.themes.light.colors.surface0).toBe(lightTheme.colors.surface0);
    expect(result.themes.light.colors.surface0).toBe("#ffffff");
    expect(result.initialSettings?.theme).toBe("system");
  });

  it("resolves persisted light theme without adaptive switching", () => {
    const appDataDir = createTempAppDataDir();
    writeStorageRecord(appDataDir, APP_SETTINGS_KEY, JSON.stringify({ theme: "light" }));

    const result = readFromDisk(appDataDir);

    expect(result.unistylesSettings).toEqual({ adaptiveThemes: false, initialTheme: "light" });
    expect(result.themes.light.colors.surface0).toBe("#ffffff");
    expect(result.initialSettings?.theme).toBe("light");
  });

  it("resolves persisted claude theme to darkClaude", () => {
    const appDataDir = createTempAppDataDir();
    writeStorageRecord(appDataDir, APP_SETTINGS_KEY, JSON.stringify({ theme: "claude" }));

    const result = readFromDisk(appDataDir);

    expect(result.unistylesSettings).toEqual({
      adaptiveThemes: false,
      initialTheme: "darkClaude",
    });
    expect(result.themes.darkClaude.colors.surface0).toBe(darkClaudeTheme.colors.surface0);
    expect(result.themes.darkClaude.colors.surface0).toBe("#1f1f1e");
    expect(result.initialSettings?.theme).toBe("claude");
  });

  it("resolves persisted legacy auto theme to adaptive with #181B1A dark side", () => {
    const appDataDir = createTempAppDataDir();
    writeStorageRecord(appDataDir, APP_SETTINGS_KEY, JSON.stringify({ theme: "auto" }));

    const result = readFromDisk(appDataDir);

    expect(result.unistylesSettings).toEqual({ adaptiveThemes: true });
    expect(result.themes.dark.colors.surface0).toBe(darkTheme.colors.surface0);
    expect(result.themes.dark.colors.surface0).toBe("#181B1A");
    expect(result.initialSettings?.theme).toBe("auto");
  });

  it("resolves persisted dark and light plugin theme snapshots", () => {
    const darkDir = createTempAppDataDir();
    writeStorageRecord(
      darkDir,
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "plugin",
        pluginThemeId: "catppuccin/theme/mocha",
        pluginThemeSnapshot: {
          id: "catppuccin/theme/mocha",
          serverId: "host-a",
          contribution: MOCHA_CONTRIBUTION,
        },
      }),
    );

    const darkResult = readFromDisk(darkDir);
    expect(darkResult.unistylesSettings).toEqual({
      adaptiveThemes: false,
      initialTheme: "pluginDark",
    });
    expect(darkResult.themes.pluginDark.colors.surface0).toBe("#1e1e2e");
    expect(darkResult.initialSettings?.theme).toBe("plugin");

    const lightDir = createTempAppDataDir();
    writeStorageRecord(
      lightDir,
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "plugin",
        pluginThemeId: "catppuccin/theme/latte",
        pluginThemeSnapshot: {
          id: "catppuccin/theme/latte",
          serverId: "host-a",
          contribution: LATTE_CONTRIBUTION,
        },
      }),
    );

    const lightResult = readFromDisk(lightDir);
    expect(lightResult.unistylesSettings).toEqual({
      adaptiveThemes: false,
      initialTheme: "pluginLight",
    });
    expect(lightResult.themes.pluginLight.colors.surface0).toBe("#eff1f5");
  });

  it("falls back to system when plugin theme has no snapshot", () => {
    const appDataDir = createTempAppDataDir();
    writeStorageRecord(
      appDataDir,
      APP_SETTINGS_KEY,
      JSON.stringify({ theme: "plugin", pluginThemeId: "missing/theme/one" }),
    );

    const result = readFromDisk(appDataDir);

    expect(result.unistylesSettings).toEqual({ adaptiveThemes: true });
    expect(result.themes.dark.colors.surface0).toBe("#000000");
  });

  it("falls back gracefully on corrupt outer or inner JSON", () => {
    const outerCorruptDir = createTempAppDataDir();
    writeRawStorageFile(outerCorruptDir, APP_SETTINGS_KEY, "{not-json");
    const outerResult = readFromDisk(outerCorruptDir);
    expect(outerResult.unistylesSettings).toEqual({ adaptiveThemes: true });
    expect(outerResult.themes.dark.colors.surface0).toBe("#000000");
    expect(outerResult.initialSettings?.theme).toBe("system");

    const innerCorruptDir = createTempAppDataDir();
    writeStorageRecord(innerCorruptDir, APP_SETTINGS_KEY, "{not-json");
    const innerResult = readFromDisk(innerCorruptDir);
    expect(innerResult.unistylesSettings).toEqual({ adaptiveThemes: true });
    expect(innerResult.themes.dark.colors.surface0).toBe("#000000");
    expect(innerResult.initialSettings?.theme).toBe("system");
  });

  it("patches persisted appearance tokens into the initial themes", () => {
    const appDataDir = createTempAppDataDir();
    writeStorageRecord(
      appDataDir,
      APP_SETTINGS_KEY,
      JSON.stringify({
        theme: "claude",
        uiBaseFontSize: 16,
        codeFontSize: 14,
      }),
    );

    const result = readFromDisk(appDataDir);

    expect(result.themes.darkClaude.fontSize.base).toBe(16);
    expect(result.themes.darkClaude.fontSize.code).toBe(14);
    expect(result.themes.darkClaude.lineHeight.diff).toBe(21);
  });
});
