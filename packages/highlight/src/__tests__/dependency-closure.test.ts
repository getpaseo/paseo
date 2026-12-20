import { execFileSync } from "node:child_process";
import { builtinModules, createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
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

/** The installed package `name` as Node finds it from `fromDir`: the nearest `node_modules` up. */
function resolvePackageDir(name: string, fromDir: string = packageRoot): string | null {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(candidate, "package.json"))) return candidate;
    if (dir === path.dirname(dir)) return null;
  }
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

/**
 * Walks the imports of `entries`, following relative imports within a package. With
 * `intoDependencies`, it also enters each bare import's package as Node would resolve it from the
 * importing file, so a package reached only through another package is found too.
 * Returns each bare package reached, with the file that imported it first.
 */
function walkImports(entries: string[], intoDependencies: boolean): Map<string, string> {
  const bare = new Map<string, string>();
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
      if (!bare.has(name)) bare.set(name, path.relative(repoRoot, file));
      if (!intoDependencies) continue;
      const dir = resolvePackageDir(name, path.dirname(file));
      if (!dir) continue;
      const target = resolveInPackage(specifier, dir, readManifest(dir));
      // A walk that quietly stops at a package would pass for want of looking.
      if (!target) throw new Error(`Cannot resolve ${specifier} (imported by ${file})`);
      queue.push(target);
    }
  }

  return bare;
}

/** Bare specifiers reachable from a package's entry points, following its own relative imports. */
function reachableImports(dir: string, manifest: Manifest): Map<string, string> {
  return walkImports(entryFiles(dir, manifest), false);
}

/** The file a bare specifier enters its package through, by the package's `exports` map. */
function resolveInPackage(specifier: string, dir: string, manifest: Manifest): string | null {
  const subpath = `.${specifier.slice(packageNameOf(specifier).length)}`;
  const declared = manifest.exports as Record<string, unknown> | string | undefined;
  if (declared) {
    // `exports` is either a map of subpaths, or the conditions of the package's main entry.
    const exportsMap =
      typeof declared === "object" && Object.keys(declared).every((key) => key.startsWith("."))
        ? declared
        : { ".": declared };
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

/** The file Node's ESM loader takes from an export: the first condition it matches, in order. */
const MATCHED_CONDITIONS = new Set(["node", "import", "default"]);

function importTarget(target: unknown): string | null {
  if (typeof target === "string") return target;
  if (Array.isArray(target)) {
    return target.map(importTarget).find((file) => file !== null) ?? null;
  }
  if (!target || typeof target !== "object") return null;
  for (const [condition, branch] of Object.entries(target)) {
    if (!MATCHED_CONDITIONS.has(condition)) continue;
    const file = importTarget(branch);
    if (file) return file;
  }
  return null;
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

  // What a highlighter needs besides its grammars, for one that brings its own.
  it("reaches no package at all from the rules entry", () => {
    const reached = walkImports([path.join(packageRoot, "dist/rules.js")], true);

    expect([...reached.keys()]).toEqual([]);
  });

  // The web editor brings its own CodeMirror. Reaching it from here would put the editor's DOM
  // runtime (`@codemirror/view`, `style-mod`'s `new Function`) into the daemon, the CLI and the
  // mobile and desktop-native bundles.
  it.each([
    "dist/index.js",
    "dist/legacy.js",
    "dist/rules.js",
    "dist/themes.js",
    "dist/grammars.js",
  ])("reaches no CodeMirror editor runtime from %s", (entry) => {
    const reached = walkImports([path.join(packageRoot, entry)], true);

    expect(
      ["@codemirror/language", "@codemirror/view", "@codemirror/state", "style-mod"].filter(
        (name) => reached.has(name),
      ),
    ).toEqual([]);
  });

  // The root entry runs on the Pierre engine alone; the Lezer grammars are the legacy entry's.
  it("reaches only the Pierre engine from the root entry", () => {
    const reached = walkImports([path.join(packageRoot, "dist/index.js")], true);

    expect([...reached.keys()]).toEqual(["@pierre/highlights"]);
  });

  it("walks into dependencies, so the check above can fail", () => {
    const reached = walkImports([path.join(packageRoot, "dist/legacy.js")], true);

    expect(reached.has("@lezer/javascript")).toBe(true);
    expect(reached.has("@codemirror/legacy-modes")).toBe(true);
  });
});

describe("walkImports", () => {
  it("finds a package reached only through another package, resolved from the importing file", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "walk-imports-"));
    try {
      const write = (file: string, content: string) => {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), content);
      };
      write("entry.js", 'import "pkg-a";\n');
      write("node_modules/pkg-a/package.json", '{"exports":{"import":"./index.js"}}');
      write("node_modules/pkg-a/index.js", 'import "pkg-b/sub";\n');
      // Installed beside pkg-a, so only a lookup from pkg-a's own files finds it.
      write(
        "node_modules/pkg-a/node_modules/pkg-b/package.json",
        '{"exports":{"./sub":"./sub.js"}}',
      );
      write("node_modules/pkg-a/node_modules/pkg-b/sub.js", 'import "style-mod";\n');

      const entry = [path.join(root, "entry.js")];

      expect([...walkImports(entry, false).keys()]).toEqual(["pkg-a"]);
      expect([...walkImports(entry, true).keys()]).toEqual(["pkg-a", "pkg-b", "style-mod"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
