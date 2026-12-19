import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveDesktopHighlightConfig } from "./resolve-highlight-config.mjs";

const desktopDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(desktopDir, "..");
const repoRoot = path.resolve(pkgDir, "../..");
const manifestPath = path.join(pkgDir, "cpp/highlight/grammar-versions.json");
const genRegistryPath = path.join(pkgDir, "cpp/highlight/gen-registry.mjs");

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

// Grammars are downloaded at postinstall and git-ignored, so the tests build a
// vendor dir holding only what the resolver and gen-registry read.
function makeVendorDir(work, languages) {
  const vendorDir = path.join(work, "vendor");
  mkdirSync(path.join(vendorDir, "grammars"), { recursive: true });
  writeFileSync(path.join(vendorDir, "grammars/.stamp"), "test");
  for (const language of languages) {
    mkdirSync(path.join(vendorDir, "grammars", language), { recursive: true });
    writeFileSync(path.join(vendorDir, "grammars", language, "highlights.scm"), "(identifier) @variable\n");
  }
  mkdirSync(path.join(vendorDir, "generated"), { recursive: true });
  writeFileSync(path.join(vendorDir, "generated/generated_registry.cpp"), "// committed defaults\n");
  return vendorDir;
}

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

function resolveWith({ work, projectRoot, languages, name = "out" }) {
  const outDir = path.join(work, `${name}-generated`);
  const cmakeOut = path.join(work, `${name}.cmake`);
  const vendorDir = makeVendorDir(work, languages);
  const result = resolveDesktopHighlightConfig({
    projectRoot,
    manifestPath,
    vendorDir,
    genRegistryPath,
    outDir,
    cmakeOut,
  });
  return { result, outDir, cmakeOut, vendorDir };
}

function writeAppPackage(dir, enrichedMarkdown) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ "enriched-markdown": enrichedMarkdown }));
}

test("falls back to the manifest defaults when no app config is present", () => {
  const work = makeTempDir("enriched-md-cmake-default-");
  try {
    const defaults = readManifestDefaults();
    const { result, outDir, cmakeOut, vendorDir } = resolveWith({
      work,
      projectRoot: path.join(work, "unconfigured-app"),
      languages: defaults,
    });

    assert.deepEqual(result.languages, defaults);
    assert.equal(result.languages.includes("cpp"), false);
    assert.equal(result.generatedDir, path.join(vendorDir, "generated"));
    assert.equal(existsSync(outDir), false);
    assert.match(readFileSync(cmakeOut, "utf8"), /set\(ENRICHED_MARKDOWN_CODE_HIGHLIGHT ON\)/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("uses the grammar list Paseo configures for iOS and Android, found one directory above the GPUI project", () => {
  const work = makeTempDir("enriched-md-cmake-paseo-");
  try {
    const configured = readPaseoAppLanguages();
    const { result, outDir, cmakeOut } = resolveWith({
      work,
      projectRoot: path.join(repoRoot, "packages/app/gpui"),
      languages: configured,
    });

    assert.deepEqual(result.languages, configured);
    assert.equal(configured.length, 19);
    for (const extra of ["cpp", "swift", "php", "ruby", "c-sharp"]) {
      assert.ok(result.languages.includes(extra), `expected ${extra} in resolved languages`);
    }
    assert.equal(result.generatedDir, outDir);

    const registryCpp = readFileSync(path.join(outDir, "generated_registry.cpp"), "utf8");
    assert.match(registryCpp, /\{"cpp", tree_sitter_cpp/);
    assert.match(registryCpp, /\{"c-sharp", tree_sitter_c_sharp/);
    assert.match(readFileSync(cmakeOut, "utf8"), /set\(ENRICHED_MARKDOWN_CODE_HIGHLIGHT ON\)/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("prefers projectRoot/package.json over the parent package.json", () => {
  const work = makeTempDir("enriched-md-cmake-direct-");
  try {
    const appDir = path.join(work, "parent/gpui");
    writeAppPackage(path.join(work, "parent"), { codeHighlightLanguages: ["json", "rust"] });
    writeAppPackage(appDir, { codeHighlightLanguages: ["cpp", "cpp", " swift "] });

    const { result } = resolveWith({ work, projectRoot: appDir, languages: ["cpp", "swift"] });

    assert.deepEqual(result.languages, ["cpp", "swift"]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("disables code highlighting when enableCodeHighlight is false or codeHighlightLanguages is empty", () => {
  const work = makeTempDir("enriched-md-cmake-disabled-");
  try {
    const appA = path.join(work, "app-false");
    writeAppPackage(appA, { enableCodeHighlight: false });
    const a = resolveWith({ work, projectRoot: appA, languages: [], name: "a" });
    assert.equal(a.result.enabled, false);
    assert.match(readFileSync(a.cmakeOut, "utf8"), /set\(ENRICHED_MARKDOWN_CODE_HIGHLIGHT OFF\)/);

    const appB = path.join(work, "app-empty");
    writeAppPackage(appB, { codeHighlightLanguages: [] });
    const b = resolveWith({ work, projectRoot: appB, languages: [], name: "b" });
    assert.equal(b.result.enabled, false);
    assert.match(readFileSync(b.cmakeOut, "utf8"), /set\(ENRICHED_MARKDOWN_CODE_HIGHLIGHT OFF\)/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
