import { execFileSync } from "node:child_process";
import { builtinModules, createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { darkHighlightColors, lightHighlightColors } from "../colors.js";

// electron-builder packs node_modules by walking declared production
// `dependencies` only. A package that imports something it lists as a peer
// dependency resolves fine in this hoisted workspace and then throws
// ERR_MODULE_NOT_FOUND inside app.asar, taking the desktop daemon down at
// startup. That shipped twice from @replit/codemirror-lang-* grammars, which
// are editor extensions published as if they were bare parsers.
//
// This replicates the packer's traversal statically: build the closure of
// declared dependencies reachable from @getpaseo/highlight, walk each package's
// real entry points, and assert every bare specifier they reach lands inside
// the closure.

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const repoRoot = path.resolve(packageRoot, "../..");
const require = createRequire(import.meta.url);

const builtins = new Set(builtinModules);

interface Manifest {
  dependencies?: Record<string, string>;
  main?: string;
  module?: string;
  exports?: unknown;
}

function packageNameOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

function resolvePackageDir(name: string): string | null {
  for (const base of [packageRoot, repoRoot]) {
    const dir = path.join(base, "node_modules", name);
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
  }
  return null;
}

function readManifest(dir: string): Manifest {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
}

function collectClosure(): Map<string, string> {
  const closure = new Map<string, string>();
  const queue = Object.keys(readManifest(packageRoot).dependencies ?? {});

  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (closure.has(name)) continue;
    const dir = resolvePackageDir(name);
    expect(dir, `${name} is declared as a dependency but is not installed`).not.toBeNull();
    closure.set(name, dir as string);
    queue.push(...Object.keys(readManifest(dir as string).dependencies ?? {}));
  }

  return closure;
}

/** Every string leaf of an `exports` map is a file the package can be entered through. */
function collectExportTargets(node: unknown, into: string[]): void {
  if (typeof node === "string") {
    into.push(node);
  } else if (Array.isArray(node)) {
    for (const child of node) collectExportTargets(child, into);
  } else if (node && typeof node === "object") {
    for (const child of Object.values(node)) collectExportTargets(child, into);
  }
}

function entryFiles(dir: string, manifest: Manifest): string[] {
  const targets: string[] = [];
  collectExportTargets(manifest.exports, targets);
  if (manifest.main) targets.push(manifest.main);
  if (manifest.module) targets.push(manifest.module);
  if (targets.length === 0) targets.push("index.js");

  return targets
    .filter((target) => !target.includes("*"))
    .map((target) => resolveFile(path.resolve(dir, target)))
    .filter((file): file is string => file !== null);
}

/** Node's file resolution, minus the parts no dependency here relies on. */
function resolveFile(candidate: string): string | null {
  const attempts = [
    candidate,
    `${candidate}.js`,
    `${candidate}.mjs`,
    `${candidate}.cjs`,
    path.join(candidate, "index.js"),
  ];
  for (const attempt of attempts) {
    if (fs.existsSync(attempt) && fs.statSync(attempt).isFile()) return attempt;
  }
  return null;
}

// Specifiers never contain whitespace, which keeps `from`/`import` inside
// grammar strings (styleTags keys list keywords) from matching.
const IMPORT_PATTERN =
  /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)["']([^"'\s]+)["']/g;

/** Bare specifiers reachable from a package's entry points, following its own relative imports. */
function reachableImports(dir: string, manifest: Manifest): Map<string, string> {
  const bare = new Map<string, string>();
  const seen = new Set<string>();
  const queue = entryFiles(dir, manifest);

  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);

    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(IMPORT_PATTERN)) {
      const specifier = match[1];
      if (specifier.startsWith(".")) {
        const target = resolveFile(path.resolve(path.dirname(file), specifier));
        if (target) queue.push(target);
      } else if (!specifier.startsWith("node:") && !builtins.has(specifier)) {
        bare.set(packageNameOf(specifier), path.relative(repoRoot, file));
      }
    }
  }

  return bare;
}

/** The file a bare specifier enters its package through, by the package's `exports` map. */
function resolveInPackage(specifier: string, dir: string, manifest: Manifest): string | null {
  const subpath = `.${specifier.slice(packageNameOf(specifier).length)}`;
  const exportsMap = manifest.exports as Record<string, unknown> | undefined;
  if (exportsMap) {
    for (const [key, target] of Object.entries(exportsMap)) {
      const star = key.indexOf("*");
      if (star === -1 ? key !== subpath : !subpath.startsWith(key.slice(0, star))) continue;
      const wildcard = star === -1 ? "" : subpath.slice(star);
      const file = importTarget(target)?.replace("*", wildcard);
      if (file) return resolveFile(path.resolve(dir, file));
    }
    return null;
  }
  if (subpath !== ".") return resolveFile(path.resolve(dir, subpath));
  return entryFiles(dir, manifest)[0] ?? null;
}

function importTarget(target: unknown): string | null {
  if (typeof target === "string") return target;
  if (!target || typeof target !== "object") return null;
  const conditions = target as Record<string, unknown>;
  return importTarget(conditions.import ?? conditions.default ?? conditions.require);
}

/** Every package whose code is reached by following imports from `entries` into dependencies. */
function reachablePackages(entries: string[]): Set<string> {
  const packages = new Set<string>();
  const seen = new Set<string>();
  const queue = [...entries];

  while (queue.length > 0) {
    const file = queue.shift() as string;
    if (seen.has(file)) continue;
    seen.add(file);

    for (const match of fs.readFileSync(file, "utf8").matchAll(IMPORT_PATTERN)) {
      const specifier = match[1];
      if (specifier.startsWith(".")) {
        const target = resolveFile(path.resolve(path.dirname(file), specifier));
        if (target) queue.push(target);
        continue;
      }
      if (specifier.startsWith("node:") || builtins.has(specifier)) continue;
      const name = packageNameOf(specifier);
      packages.add(name);
      const dir = resolvePackageDir(name);
      if (!dir) continue;
      const target = resolveInPackage(specifier, dir, readManifest(dir));
      if (target) queue.push(target);
    }
  }

  return packages;
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Tests import devDependencies, which are never packaged.
      if (entry.name === "__tests__") continue;
      files.push(...collectSourceFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

describe("packaged dependency closure", () => {
  const closure = collectClosure();

  it("resolves every declared dependency", () => {
    expect(closure.size).toBeGreaterThan(0);
  });

  it("imports nothing this package does not declare", () => {
    const undeclared = new Map<string, string>();

    for (const file of collectSourceFiles(path.join(packageRoot, "src"))) {
      for (const match of fs.readFileSync(file, "utf8").matchAll(IMPORT_PATTERN)) {
        const specifier = match[1];
        if (specifier.startsWith(".") || specifier.startsWith("node:")) continue;
        if (builtins.has(specifier)) continue;
        const name = packageNameOf(specifier);
        if (!closure.has(name)) undeclared.set(name, path.relative(repoRoot, file));
      }
    }

    expect([...undeclared].map(([name, file]) => `${name} (imported by ${file})`)).toEqual([]);
  });

  it.each([...closure.keys()].sort())("%s imports nothing outside the closure", (name) => {
    const dir = closure.get(name) as string;
    const undeclared = [...reachableImports(dir, readManifest(dir))]
      .filter(([specifier]) => specifier !== name && !closure.has(specifier))
      .map(([specifier, file]) => `${specifier} (imported by ${file})`);

    expect(
      undeclared,
      `${name} imports packages it does not declare as dependencies; electron-builder omits those from app.asar`,
    ).toEqual([]);
  });
});

describe("@getpaseo/highlight/themes boundary", () => {
  beforeAll(() => {
    const tscBin = require.resolve("typescript/bin/tsc", { paths: [packageRoot, repoRoot] });
    execFileSync(process.execPath, [tscBin, "-p", "tsconfig.json", "--incremental", "false"], {
      cwd: packageRoot,
      stdio: "inherit",
    });
  });

  it("declares the ./themes subpath export without any external or parser imports", async () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as {
      exports?: Record<string, { default?: string; source?: string; types?: string }>;
    };
    const themesExport = manifest.exports?.["./themes"];
    expect(themesExport?.default).toBe("./dist/themes.js");
    expect(themesExport?.types).toBe("./dist/themes.d.ts");

    // Inspect emitted JS so erased TypeScript `import type` statements do not count.
    const reached = reachableImports(packageRoot, { exports: { ".": themesExport?.default } });
    expect([...reached.entries()]).toEqual([]);

    const mod = await import("@getpaseo/highlight/themes");
    expect(mod.darkHighlightColors).toEqual(darkHighlightColors);
    expect(mod.lightHighlightColors).toEqual(lightHighlightColors);
    expect(Object.keys(mod).sort()).toEqual([
      "SYNTAX_THEME_IDS",
      "SYNTAX_THEME_OPTIONS",
      "darkHighlightColors",
      "isSyntaxThemeId",
      "lightHighlightColors",
      "resolveSyntaxColors",
    ]);
  });

  // The web editor brings its own CodeMirror. Reaching it from here would put the editor's DOM
  // runtime (`@codemirror/view`, `style-mod`'s `new Function`) into the daemon, the CLI and the
  // mobile and desktop-native bundles.
  it.each(["dist/index.js", "dist/themes.js", "dist/grammars.js"])(
    "reaches no CodeMirror editor runtime from %s",
    (entry) => {
      const reached = reachablePackages([path.join(packageRoot, entry)]);

      expect(
        ["@codemirror/language", "@codemirror/view", "@codemirror/state", "style-mod"].filter(
          (name) => reached.has(name),
        ),
      ).toEqual([]);
    },
  );

  it("walks into dependencies, so the check above can fail", () => {
    const reached = reachablePackages([path.join(packageRoot, "dist/index.js")]);

    expect(reached).toContain("@lezer/javascript");
    expect(reached).toContain("@codemirror/legacy-modes");
  });
});
