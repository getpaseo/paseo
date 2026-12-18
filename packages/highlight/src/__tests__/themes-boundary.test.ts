import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const IMPORT_PATTERN =
  /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["']([^"'\s]+)["']/g;

function resolveRelativeFile(fromFile: string, specifier: string): string {
  const raw = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [raw, raw.replace(/\.js$/, ".ts"), `${raw}.ts`, `${raw}.js`];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Could not resolve relative import ${specifier} from ${fromFile}`);
}

function collectBareImports(entryFile: string): string[] {
  const queue = [entryFile];
  const seen = new Set<string>();
  const bareImports: string[] = [];

  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);

    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(IMPORT_PATTERN)) {
      const specifier = match[1];
      if (specifier.startsWith(".")) {
        queue.push(resolveRelativeFile(file, specifier));
      } else {
        bareImports.push(`${specifier} (in ${path.relative(packageRoot, file)})`);
      }
    }
  }

  return bareImports;
}

describe("@getpaseo/highlight/themes boundary", () => {
  it("declares the ./themes subpath export without any external parser imports", async () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as {
      exports?: Record<string, { default?: string; types?: string; source?: string }>;
    };

    const themesExport = manifest.exports?.["./themes"];
    expect(themesExport).toBeDefined();
    expect(themesExport?.default).toBe("./dist/themes.js");
    expect(themesExport?.types).toBe("./dist/themes.d.ts");

    const sourceEntry = path.join(packageRoot, "src/themes.ts");
    const distEntry = path.join(packageRoot, "dist/themes.js");
    expect(collectBareImports(sourceEntry)).toEqual([]);
    expect(collectBareImports(distEntry)).toEqual([]);

    const mod = await import("@getpaseo/highlight/themes");
    expect(mod.darkHighlightColors).toBeDefined();
    expect(mod.lightHighlightColors).toBeDefined();
    expect(mod.SYNTAX_THEME_IDS.length).toBeGreaterThan(0);
    expect(mod.SYNTAX_THEME_OPTIONS.length).toBe(mod.SYNTAX_THEME_IDS.length);
    expect(mod.isSyntaxThemeId("github")).toBe(true);
    expect(mod.resolveSyntaxColors("github", "light")).toEqual(mod.lightHighlightColors);
  });
});
