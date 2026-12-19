import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveHighlightConfig } from "./resolve-highlight-config.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const resolverPath = path.join(here, "resolve-highlight-config.mjs");
const manifestPath = path.join(here, "grammar-versions.json");

function readManifestDefaults() {
  const { grammars } = JSON.parse(readFileSync(manifestPath, "utf8"));
  return Object.keys(grammars).filter((id) => grammars[id].default);
}

function readPaseoAppLanguages() {
  const appPackage = JSON.parse(
    readFileSync(path.join(repoRoot, "packages/app/package.json"), "utf8"),
  );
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
  const file = path.join(dir, "package.json");
  writeFileSync(file, JSON.stringify({ "enriched-markdown": enrichedMarkdown }));
  return file;
}

function inTempDir(prefix, body) {
  const work = mkdtempSync(path.join(tmpdir(), prefix));
  try {
    body(work);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Resolves against a temp vendor dir holding the manifest defaults plus `extraLanguages`.
function resolve(work, options = {}) {
  const { extraLanguages = [], vendorOptions, ...resolverOptions } = options;
  const vendorDir = makeVendorDir(
    work,
    [...readManifestDefaults(), ...extraLanguages],
    vendorOptions,
  );
  const warnings = [];
  const result = resolveHighlightConfig({
    customRegistryDir: path.join(work, "generated"),
    manifestPath,
    vendorDir,
    warn: (message) => warnings.push(message),
    ...resolverOptions,
  });
  return { result, warnings, vendorDir, customRegistryDir: path.join(work, "generated") };
}

test("compiles the manifest defaults with their committed registry when there is no app config", () => {
  inTempDir("enriched-md-default-", (work) => {
    const { result, vendorDir } = resolve(work, { appPackageJsonPaths: [path.join(work, "none.json")] });

    assert.equal(result.enabled, true);
    assert.deepEqual(result.languages, readManifestDefaults());
    assert.equal(result.registry, "committed");
    assert.equal(result.generatedDir, path.join(vendorDir, "generated"));
  });
});

test("generates a registry for the grammars Paseo configures for every platform", () => {
  inTempDir("enriched-md-paseo-", (work) => {
    const configured = readPaseoAppLanguages();
    const { result, customRegistryDir } = resolve(work, {
      extraLanguages: configured,
      appPackageJsonPaths: [
        path.join(repoRoot, "packages/app/gpui/package.json"),
        path.join(repoRoot, "packages/app/package.json"),
      ],
    });

    assert.deepEqual(result.languages, configured);
    assert.equal(result.registry, "generated");
    assert.equal(result.generatedDir, customRegistryDir);
    const registry = readFileSync(path.join(customRegistryDir, "generated_registry.cpp"), "utf8");
    for (const language of configured) {
      assert.ok(registry.includes(`"${language}"`), `registry lists ${language}`);
    }
  });
});

test("maps each custom language to its grammar entry point", () => {
  inTempDir("enriched-md-registry-", (work) => {
    const appPackage = writeAppPackage(path.join(work, "app"), {
      codeHighlightLanguages: ["cpp", "c-sharp"],
    });
    const { customRegistryDir } = resolve(work, {
      appPackageJsonPaths: [appPackage],
      extraLanguages: ["cpp", "c-sharp"],
    });

    const registry = readFileSync(path.join(customRegistryDir, "generated_registry.cpp"), "utf8");
    assert.match(registry, /\{\s*"cpp",\s*tree_sitter_cpp\b/);
    assert.match(registry, /\{\s*"c-sharp",\s*tree_sitter_c_sharp\b/);
  });
});

test("takes the first app package.json that has an enriched-markdown block", () => {
  inTempDir("enriched-md-precedence-", (work) => {
    const bare = path.join(work, "bare/package.json");
    mkdirSync(path.dirname(bare), { recursive: true });
    writeFileSync(bare, JSON.stringify({ name: "no-block" }));
    const app = writeAppPackage(path.join(work, "app"), { codeHighlightLanguages: ["json", "rust"] });
    const other = writeAppPackage(path.join(work, "other"), { codeHighlightLanguages: ["go"] });

    const { result } = resolve(work, { appPackageJsonPaths: [bare, app, other] });

    assert.deepEqual(result.languages, ["json", "rust"]);
    const appendedQueries = ["jsx.scm", "typescript.scm"].map((file) =>
      path.join(here, "queries", file),
    );
    assert.deepEqual(result.watchedFiles, [bare, app, other, manifestPath, ...appendedQueries]);
  });
});

test("drops blank and repeated languages, and a repeated default set still uses the committed registry", () => {
  inTempDir("enriched-md-dedupe-", (work) => {
    const defaults = readManifestDefaults();
    const app = writeAppPackage(path.join(work, "app"), {
      codeHighlightLanguages: [...defaults, ` ${defaults[0]} `, "", "  "],
    });

    const { result } = resolve(work, { appPackageJsonPaths: [app] });

    assert.deepEqual(result.languages, defaults);
    assert.equal(result.registry, "committed");
  });
});

test("treats the same languages in another order as the default set", () => {
  inTempDir("enriched-md-order-", (work) => {
    const app = writeAppPackage(path.join(work, "app"), {
      codeHighlightLanguages: [...readManifestDefaults()].reverse(),
    });

    const { result } = resolve(work, { appPackageJsonPaths: [app] });

    assert.equal(result.registry, "committed");
  });
});

test("compiles nothing when highlighting is disabled or the language list is empty", () => {
  for (const [name, block] of [
    ["disabled", { enableCodeHighlight: false }],
    ["empty", { codeHighlightLanguages: [] }],
    ["blank", { codeHighlightLanguages: [" ", ""] }],
  ]) {
    inTempDir(`enriched-md-${name}-`, (work) => {
      const app = writeAppPackage(path.join(work, "app"), block);

      const { result } = resolve(work, { appPackageJsonPaths: [app] });

      assert.deepEqual(
        { enabled: result.enabled, languages: result.languages, registry: result.registry },
        { enabled: false, languages: [], registry: "none" },
      );
    });
  }
});

test("fails loudly when highlighting is explicitly on and the grammars are not installed", () => {
  inTempDir("enriched-md-missing-", (work) => {
    const app = writeAppPackage(path.join(work, "app"), { enableCodeHighlight: true });
    assert.throws(
      () => resolve(work, { appPackageJsonPaths: [app], vendorOptions: { stamp: false } }),
      /grammars are not installed/,
    );
  });
});

test("compiles nothing, without failing, when highlighting is only on by default and the grammars are missing", () => {
  inTempDir("enriched-md-implicit-", (work) => {
    const { result } = resolve(work, { appPackageJsonPaths: [], vendorOptions: { stamp: false } });

    assert.equal(result.enabled, false);
  });
});

test("rejects a language the manifest does not know", () => {
  inTempDir("enriched-md-unknown-", (work) => {
    const app = writeAppPackage(path.join(work, "app"), { codeHighlightLanguages: ["json", "cobol"] });
    assert.throws(() => resolve(work, { appPackageJsonPaths: [app] }), /unknown code highlight language\(s\): cobol/);
  });
});

test("falls back to the deprecated build settings only when package.json sets nothing, and warns", () => {
  inTempDir("enriched-md-legacy-", (work) => {
    const none = { appPackageJsonPaths: [] };

    const disabled = resolve(work, { ...none, legacyEnable: "0" });
    assert.equal(disabled.result.enabled, false);
    assert.match(disabled.warnings.join("\n"), /DEPRECATED/);

    const languages = resolve(work, { ...none, legacyLanguages: "json, rust" });
    assert.deepEqual(languages.result.languages, ["json", "rust"]);
    assert.match(languages.warnings.join("\n"), /DEPRECATED/);

    const emptyLanguages = resolve(work, { ...none, legacyLanguages: " , " });
    assert.deepEqual(emptyLanguages.result.languages, readManifestDefaults());

    const app = writeAppPackage(path.join(work, "app"), {
      enableCodeHighlight: true,
      codeHighlightLanguages: ["go"],
    });
    const ignored = resolve(work, {
      appPackageJsonPaths: [app],
      legacyEnable: "0",
      legacyLanguages: "json",
    });
    assert.deepEqual(ignored.result.languages, ["go"]);
    assert.equal(ignored.warnings.length, 2);
  });
});

// CMake consumes the fragment, so run the command line the way CMakeLists.txt does
// and read the variables back through cmake.
function resolveForCmake(work, args) {
  const vendorDir = makeVendorDir(work, readManifestDefaults());
  const fragment = path.join(work, "fragment.cmake");
  const resolved = spawnSync(
    process.execPath,
    [resolverPath, "--vendor-dir", vendorDir, "--manifest", manifestPath, "--cmake-out", fragment, ...args],
    { encoding: "utf8" },
  );
  assert.equal(resolved.status, 0, resolved.stderr);

  const script = path.join(work, "read-config.cmake");
  writeFileSync(
    script,
    [
      `include("${fragment.replace(/\\/g, "/")}")`,
      'message("enabled=${ENRICHED_MARKDOWN_CODE_HIGHLIGHT}")',
      'message("languages=${ENRICHED_MARKDOWN_HIGHLIGHT_LANGUAGES}")',
      'message("generatedDir=${ENRICHED_MARKDOWN_HIGHLIGHT_GENERATED_DIR}")',
      'message("dependencies=${ENRICHED_MARKDOWN_HIGHLIGHT_CONFIGURE_DEPENDS}")',
    ].join("\n"),
  );
  const { stderr, error, status } = spawnSync("cmake", ["-P", script], { encoding: "utf8" });
  assert.ifError(error);
  assert.equal(status, 0, stderr);
  return Object.fromEntries(
    stderr
      .split(/\r?\n/)
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

test("hands CMake the language list, registry directory and files to watch", () => {
  inTempDir("enriched-md-cmake-", (work) => {
    const app = writeAppPackage(path.join(work, "app"), { codeHighlightLanguages: ["json", "rust"] });
    const customDir = path.join(work, "custom-registry");

    const on = resolveForCmake(work, ["--app-package-json", app, "--custom-registry-dir", customDir]);

    assert.equal(on.enabled, "ON");
    assert.equal(on.languages, "json;rust");
    assert.equal(on.generatedDir, customDir.replace(/\\/g, "/"));
    const watched = on.dependencies.split(";");
    assert.ok(watched.includes(app.replace(/\\/g, "/")), "watches the app package.json");
    assert.ok(watched.includes(manifestPath.replace(/\\/g, "/")), "watches the manifest it read");

    const offApp = writeAppPackage(path.join(work, "off"), { enableCodeHighlight: false });
    const off = resolveForCmake(work, ["--app-package-json", offApp]);
    assert.equal(off.enabled, "OFF");
    assert.equal(off.languages, "");
    assert.equal(off.generatedDir, "");
  });
});

test("the command line prints the result as JSON and fails with the reason on stderr", () => {
  inTempDir("enriched-md-cli-", (work) => {
    const vendorDir = makeVendorDir(work, readManifestDefaults());
    const base = [resolverPath, "--vendor-dir", vendorDir, "--manifest", manifestPath];

    const ok = spawnSync(process.execPath, base, { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout).languages, readManifestDefaults());

    const app = writeAppPackage(path.join(work, "app"), { codeHighlightLanguages: ["cobol"] });
    const failed = spawnSync(process.execPath, [...base, "--app-package-json", app], {
      encoding: "utf8",
    });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /unknown code highlight language\(s\): cobol/);
  });
});
