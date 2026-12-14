import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  buildThemeInitScript,
  getSystemTheme,
  isTheme,
  readStoredTheme,
  resolveTheme,
  THEME_COLOR_META,
  THEME_STORAGE_KEY,
} from "./theme";

function createInitHarness(options: {
  prefersDark: boolean;
  stored?: string | null;
  throwStorage?: boolean;
  existingMeta?: boolean;
}) {
  const classes = new Set<string>(["dark"]);
  const dataset: Record<string, string> = {};
  const style = { colorScheme: "" };
  let metaAttributes: Record<string, string> | null =
    options.existingMeta === false ? null : { content: THEME_COLOR_META.dark };

  const root = {
    dataset,
    style,
    classList: {
      toggle(name: string, force?: boolean) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) {
          classes.add(name);
          return true;
        }
        classes.delete(name);
        return false;
      },
      contains(name: string) {
        return classes.has(name);
      },
    },
  };

  const makeMetaHandle = () => ({
    setAttribute(name: string, value: string) {
      if (!metaAttributes) {
        metaAttributes = {};
      }
      metaAttributes[name] = value;
    },
  });

  const context = {
    localStorage: {
      getItem(key: string) {
        if (options.throwStorage) {
          throw new Error("Storage disabled");
        }
        return key === THEME_STORAGE_KEY ? (options.stored ?? null) : null;
      },
    },
    window: {
      matchMedia(query: string) {
        return {
          matches: query === "(prefers-color-scheme: dark)" ? options.prefersDark : false,
        };
      },
    },
    document: {
      documentElement: root,
      head: {
        appendChild(node: unknown) {
          return node;
        },
      },
      createElement() {
        return makeMetaHandle();
      },
      querySelector(selector: string) {
        if (selector === 'meta[name="theme-color"]' && metaAttributes) {
          return makeMetaHandle();
        }
        return null;
      },
    },
  };

  vm.runInNewContext(buildThemeInitScript(), context);

  return {
    theme: dataset.theme,
    colorScheme: style.colorScheme,
    hasDarkClass: classes.has("dark"),
    hasLightClass: classes.has("light"),
    themeColorMeta: metaAttributes?.content,
  };
}

describe("theme resolution helpers", () => {
  it("validates theme values", () => {
    expect(isTheme("light")).toBe(true);
    expect(isTheme("dark")).toBe(true);
    expect(isTheme("auto")).toBe(false);
    expect(isTheme(null)).toBe(false);
    expect(isTheme(undefined)).toBe(false);
  });

  it("falls back cleanly when window/document are absent (SSR)", () => {
    expect(readStoredTheme()).toBeNull();
    expect(getSystemTheme()).toBe("dark");
    expect(resolveTheme()).toBe("dark");
  });
});

describe("buildThemeInitScript", () => {
  it("resolves light theme from OS prefers-color-scheme when no override is stored", () => {
    const result = createInitHarness({ prefersDark: false, stored: null });
    expect(result).toEqual({
      theme: "light",
      colorScheme: "light",
      hasDarkClass: false,
      hasLightClass: true,
      themeColorMeta: THEME_COLOR_META.light,
    });
  });

  it("resolves dark theme from OS prefers-color-scheme when no override is stored", () => {
    const result = createInitHarness({ prefersDark: true, stored: null });
    expect(result).toEqual({
      theme: "dark",
      colorScheme: "dark",
      hasDarkClass: true,
      hasLightClass: false,
      themeColorMeta: THEME_COLOR_META.dark,
    });
  });

  it("prefers explicit stored override over opposing OS preference", () => {
    expect(createInitHarness({ prefersDark: true, stored: "light" })).toEqual({
      theme: "light",
      colorScheme: "light",
      hasDarkClass: false,
      hasLightClass: true,
      themeColorMeta: THEME_COLOR_META.light,
    });

    expect(createInitHarness({ prefersDark: false, stored: "dark" })).toEqual({
      theme: "dark",
      colorScheme: "dark",
      hasDarkClass: true,
      hasLightClass: false,
      themeColorMeta: THEME_COLOR_META.dark,
    });
  });

  it("ignores invalid stored values and falls back to OS preference", () => {
    const result = createInitHarness({ prefersDark: false, stored: "sepia" });
    expect(result.theme).toBe("light");
    expect(result.hasLightClass).toBe(true);
    expect(result.hasDarkClass).toBe(false);
  });

  it("creates meta[name='theme-color'] when missing from SSR head", () => {
    const result = createInitHarness({ prefersDark: false, existingMeta: false });
    expect(result.themeColorMeta).toBe(THEME_COLOR_META.light);
  });

  it("falls back to OS preference when localStorage throws", () => {
    const result = createInitHarness({ prefersDark: false, throwStorage: true });
    expect(result).toEqual({
      theme: "light",
      colorScheme: "light",
      hasDarkClass: false,
      hasLightClass: true,
      themeColorMeta: THEME_COLOR_META.light,
    });
  });
});

function parseDeclarations(blockBody: string): string[] {
  return blockBody
    .split(";")
    .map((line) => line.replace(/\/\*[\s\S]*?\*\//g, "").trim())
    .filter(Boolean)
    .map((decl) => decl.replace(/\s+/g, " "));
}

describe("styles.css light palette blocks", () => {
  it("keeps :root[data-theme='light'] and @media (prefers-color-scheme: light) in parity", () => {
    const css = fs.readFileSync(path.resolve(__dirname, "styles.css"), "utf8");
    const explicitMatch = css.match(/\n:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/);
    const mediaMatch = css.match(
      /@media\s*\(prefers-color-scheme:\s*light\)\s*\{\s*:root:not\(\[data-theme\]\)\s*\{([\s\S]*?)\n\s*\}\s*\}/,
    );

    expect(explicitMatch).not.toBeNull();
    expect(mediaMatch).not.toBeNull();

    const explicitDecls = parseDeclarations(explicitMatch![1]);
    const mediaDecls = parseDeclarations(mediaMatch![1]);
    expect(explicitDecls.length).toBeGreaterThan(50);
    expect(mediaDecls).toEqual(explicitDecls);
  });
});
