import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { pillGlassThemeProps, resolvePillMaterial } from "./pill-surface-model";

const APP_ROOT = path.resolve(__dirname, "../../..");
const REPO_ROOT = path.resolve(APP_ROOT, "../..");
const ALLOWED_GLASS_IMPORTER = path.resolve(APP_ROOT, "src/components/ui/pill-surface.ios.tsx");

// Matches static imports, side-effect imports, re-exports, dynamic imports, and require() calls
// targeting `expo-glass-effect` or any subpath under it.
const GLASS_IMPORT_PATTERN =
  /(?:(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)["']expo-glass-effect(?:\/[^"']*)?["']/;

function walkSourceFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".expo") {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(fullPath));
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe("resolvePillMaterial", () => {
  it("returns glass when native Liquid Glass is available and solid otherwise", () => {
    expect(resolvePillMaterial(true)).toBe("glass");
    expect(resolvePillMaterial(false)).toBe("solid");
  });
});

describe("pillGlassThemeProps", () => {
  it("derives explicit colorScheme from Paseo's theme and never returns auto", () => {
    expect(pillGlassThemeProps(lightTheme, "raised")).toEqual({
      colorScheme: "light",
      tintColor: undefined,
    });
    expect(pillGlassThemeProps(darkTheme, "raised")).toEqual({
      colorScheme: "dark",
      tintColor: undefined,
    });
    expect(pillGlassThemeProps(darkPureBlackTheme, "raised")).toEqual({
      colorScheme: "dark",
      tintColor: undefined,
    });
  });

  it("applies the theme accent tint only for primary pills", () => {
    expect(pillGlassThemeProps(lightTheme, "primary")).toEqual({
      colorScheme: "light",
      tintColor: lightTheme.colors.accent,
    });
    expect(pillGlassThemeProps(darkTheme, "primary")).toEqual({
      colorScheme: "dark",
      tintColor: darkTheme.colors.accent,
    });
    expect(pillGlassThemeProps(darkPureBlackTheme, "primary")).toEqual({
      colorScheme: "dark",
      tintColor: darkPureBlackTheme.colors.accent,
    });
  });
});

describe("expo-glass-effect platform isolation", () => {
  it("restricts all expo-glass-effect imports solely to pill-surface.ios.tsx and forbids .native.tsx", () => {
    // Sanity-check the scanner against every module import syntax that Metro bundles.
    expect(GLASS_IMPORT_PATTERN.test('import { GlassView } from "expo-glass-effect";')).toBe(true);
    expect(GLASS_IMPORT_PATTERN.test('import "expo-glass-effect";')).toBe(true);
    expect(GLASS_IMPORT_PATTERN.test('const m = await import("expo-glass-effect");')).toBe(true);
    expect(GLASS_IMPORT_PATTERN.test('export * from "expo-glass-effect/build/GlassView";')).toBe(
      true,
    );
    expect(GLASS_IMPORT_PATTERN.test('require("expo-glass-effect")')).toBe(true);

    const sourceFiles = [
      ...walkSourceFiles(path.join(APP_ROOT, "src")),
      ...walkSourceFiles(path.join(APP_ROOT, "gpui")),
    ].filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".test.tsx"));

    const glassImporters = sourceFiles.filter((file) =>
      GLASS_IMPORT_PATTERN.test(fs.readFileSync(file, "utf8")),
    );

    expect(glassImporters).toEqual([ALLOWED_GLASS_IMPORTER]);

    const nativePillFiles = sourceFiles.filter((file) =>
      /pill-surface\.native\./.test(path.basename(file)),
    );
    expect(nativePillFiles).toEqual([]);
  });

  it("pins expo-glass-effect in packages/app and hoists a single deduped copy in package-lock.json", () => {
    const appPkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const pinnedVersion = appPkg.dependencies?.["expo-glass-effect"];
    expect(pinnedVersion).toMatch(/^\d+\.\d+\.\d+$/);

    const lockfile = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"),
    ) as { packages?: Record<string, { version?: string }> };
    const glassLockEntries = Object.entries(lockfile.packages ?? {}).filter(
      ([pkgPath]) =>
        pkgPath === "node_modules/expo-glass-effect" ||
        pkgPath.endsWith("/node_modules/expo-glass-effect"),
    );

    expect(glassLockEntries.map(([pkgPath, meta]) => [pkgPath, meta.version])).toEqual([
      ["node_modules/expo-glass-effect", pinnedVersion],
    ]);
  });
});
