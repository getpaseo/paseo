import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveDesktopHighlightConfig } from "./resolve-highlight-config.mjs";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(pkgDir, "../..");
const manifestPath = path.join(pkgDir, "cpp/highlight/grammar-versions.json");

function readManifestDefaults() {
  const { grammars } = JSON.parse(readFileSync(manifestPath, "utf8"));
  return Object.entries(grammars)
    .filter(([, spec]) => spec.default)
    .map(([id]) => id);
}

function readPaseoAppLanguages() {
  const appPackage = JSON.parse(readFileSync(path.join(repoRoot, "packages/app/package.json"), "utf8"));
  return appPackage["enriched-markdown"].codeHighlightLanguages;
}

// Grammars are downloaded at postinstall and git-ignored, so each test builds a
// vendor dir holding only what the resolver and gen-registry read.
function makeVendorDir(work, languages, { stamp = true } = {}) {
  const vendorDir = path.join(work, "vendor");
  mkdirSync(path.join(vendorDir, "generated"), { recursive: true });
  writeFileSync(path.join(vendorDir, "generated/generated_registry.cpp"), "// committed defaults\n");
  mkdirSync(path.join(vendorDir, "grammars"), { recursive: true });
  if (stamp) {
    writeFileSync(path.join(vendorDir, "grammars/.stamp"), "test");
  }
  for (const language of languages) {
    mkdirSync(path.join(vendorDir, "grammars", language), { recursive: true });
    writeFileSync(
      path.join(vendorDir, "grammars", language, "highlights.scm"),
      "(identifier) @variable\n",
    );
  }
  return vendorDir;
}

function writeAppPackage(dir, enrichedMarkdown) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ "enriched-markdown": enrichedMarkdown }));
}

// Includes the emitted fragment the way CMakeLists.txt does and reads the
// variables it defines, so the tests do not depend on how the file is formatted.
function readEmittedConfig(cmakeOut) {
  const script = path.join(path.dirname(cmakeOut), "read-config.cmake");
  writeFileSync(
    script,
    [
      `include("${cmakeOut.replace(/\\/g, "/")}")`,
      'message("enabled=${ENRICHED_MARKDOWN_CODE_HIGHLIGHT}")',
      'message("languages=${ENRICHED_MARKDOWN_HIGHLIGHT_LANGUAGES}")',
      'message("generatedDir=${ENRICHED_MARKDOWN_HIGHLIGHT_GENERATED_DIR}")',
    ].join("\n"),
  );
  const { stderr, error, status } = spawnSync("cmake", ["-P", script], { encoding: "utf8" });
  assert.ifError(error);
  assert.equal(status, 0, stderr);
  const values = Object.fromEntries(
    stderr
      .split(/\r?\n/)
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  return {
    enabled: values.enabled === "ON",
    languages: values.languages ? values.languages.split(";") : [],
    generatedDir: values.generatedDir,
  };
}

function resolve({ work, projectRoot, vendorLanguages, vendorOptions }) {
  const vendorDir = makeVendorDir(work, vendorLanguages, vendorOptions);
  const outDir = path.join(work, "generated");
  const cmakeOut = path.join(work, "highlight-config.cmake");
  resolveDesktopHighlightConfig({ projectRoot, outDir, cmakeOut, manifestPath, vendorDir });
  return { emitted: readEmittedConfig(cmakeOut), outDir, vendorDir };
}

function inTempDir(prefix, body) {
  const work = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    body(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test("compiles the manifest defaults with their committed registry when no app config exists", () => {
  inTempDir("enriched-md-default-", (work) => {
    const defaults = readManifestDefaults();
    const { emitted, vendorDir } = resolve({
      work,
      projectRoot: path.join(work, "unconfigured-app"),
      vendorLanguages: defaults,
    });

    assert.deepEqual(emitted, {
      enabled: true,
      languages: defaults,
      generatedDir: path.join(vendorDir, "generated").replace(/\\/g, "/"),
    });
  });
});

test("compiles the grammars Paseo configures for iOS and Android, read from the GPUI project's parent", () => {
  inTempDir("enriched-md-paseo-", (work) => {
    const configured = readPaseoAppLanguages();
    const { emitted, outDir } = resolve({
      work,
      projectRoot: path.join(repoRoot, "packages/app/gpui"),
      vendorLanguages: configured,
    });

    assert.deepEqual(emitted, {
      enabled: true,
      languages: configured,
      generatedDir: outDir.replace(/\\/g, "/"),
    });
    const registry = readFileSync(path.join(outDir, "generated_registry.cpp"), "utf8");
    for (const language of configured) {
      assert.ok(registry.includes(`"${language}"`), `registry lists ${language}`);
    }
  });
});

test("maps each configured language to its grammar entry point", () => {
  inTempDir("enriched-md-registry-", (work) => {
    const appDir = path.join(work, "app");
    writeAppPackage(appDir, { codeHighlightLanguages: ["cpp", "c-sharp"] });
    const { outDir } = resolve({ work, projectRoot: appDir, vendorLanguages: ["cpp", "c-sharp"] });

    const registry = readFileSync(path.join(outDir, "generated_registry.cpp"), "utf8");
    assert.match(registry, /\{\s*"cpp",\s*tree_sitter_cpp\b/);
    assert.match(registry, /\{\s*"c-sharp",\s*tree_sitter_c_sharp\b/);
  });
});

test("prefers the project's own package.json over its parent and drops blank and repeated languages", () => {
  inTempDir("enriched-md-precedence-", (work) => {
    const appDir = path.join(work, "parent/gpui");
    writeAppPackage(path.join(work, "parent"), { codeHighlightLanguages: ["json", "rust"] });
    writeAppPackage(appDir, { codeHighlightLanguages: ["cpp", "cpp", " swift ", ""] });

    const { emitted } = resolve({ work, projectRoot: appDir, vendorLanguages: ["cpp", "swift"] });

    assert.deepEqual(emitted.languages, ["cpp", "swift"]);
  });
});

test("compiles no grammars when highlighting is disabled or the language list is empty", () => {
  for (const [name, block] of [
    ["disabled", { enableCodeHighlight: false }],
    ["empty", { codeHighlightLanguages: [] }],
  ]) {
    inTempDir(`enriched-md-${name}-`, (work) => {
      const appDir = path.join(work, "app");
      writeAppPackage(appDir, block);

      const { emitted } = resolve({ work, projectRoot: appDir, vendorLanguages: [] });

      assert.deepEqual(emitted, { enabled: false, languages: [], generatedDir: "" });
    });
  }
});

test("fails loudly when highlighting is on and the grammars are not installed", () => {
  inTempDir("enriched-md-missing-", (work) => {
    assert.throws(
      () =>
        resolve({
          work,
          projectRoot: path.join(work, "unconfigured-app"),
          vendorLanguages: [],
          vendorOptions: { stamp: false },
        }),
      /grammars are not installed/,
    );
  });
});
