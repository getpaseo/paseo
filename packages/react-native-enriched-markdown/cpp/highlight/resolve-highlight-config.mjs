#!/usr/bin/env node
// The one place that decides which tree-sitter grammars an app compiles. iOS
// (code_highlight_podspec.rb), Android (build.gradle) and desktop GPUI
// (desktop/CMakeLists.txt) each locate their inputs, call this, and wire the
// result into their own build:
//
//   node resolve-highlight-config.mjs \
//     --app-package-json <path>      (repeatable; first with an "enriched-markdown" block wins)
//     --custom-registry-dir <dir>    (where a non-default language set generates its registry)
//     [--legacy-enable <value>]      (deprecated ENV / gradle property)
//     [--legacy-languages <a,b,c>]   (deprecated ENV / gradle property)
//     [--cmake-out <file>]           (writes the fragment CMake include()s)
//     [--vendor-dir <dir>] [--manifest <file>]   (default: the ones next to this file)
//
// Prints the result as JSON on stdout. Deprecation warnings go to stderr.
// Offline: reads only the vendored grammars next to this file.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOG_PREFIX = "[react-native-enriched-markdown]";
const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MANIFEST_PATH = path.join(here, "grammar-versions.json");
const DEFAULT_VENDOR_DIR = path.join(here, "vendor");
const GEN_REGISTRY_PATH = path.join(here, "gen-registry.mjs");

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function cmakeString(value) {
  return `"${value.replace(/\\/g, "/").replace(/"/g, '\\"')}"`;
}

// The app package.json that iOS and Android read is one directory above their
// native project. Desktop GPUI passes both its own and that parent.
function findConsumerConfig(appPackageJsonPaths, warn) {
  const existing = appPackageJsonPaths.filter((candidate) => fs.existsSync(candidate));
  for (const candidate of existing) {
    try {
      const block = readJson(candidate)["enriched-markdown"];
      if (block && typeof block === "object" && !Array.isArray(block)) {
        return { config: block, watchedFiles: existing };
      }
    } catch (error) {
      warn(`${LOG_PREFIX} could not read ${candidate} (${error.message}); using defaults.`);
    }
  }
  return { config: {}, watchedFiles: existing };
}

function normalizeLanguages(languages) {
  return [...new Set(languages.map((language) => String(language).trim()).filter(Boolean))];
}

function sameSet(a, b) {
  return a.length === b.length && b.every((item) => a.includes(item));
}

function resolveEnabled(config, legacyEnable, warn) {
  if (Object.hasOwn(config, "enableCodeHighlight")) {
    if (legacyEnable) {
      warn(
        `${LOG_PREFIX} DEPRECATED: the build-environment setting for code highlighting is ignored when "enriched-markdown".enableCodeHighlight is set in your package.json.`,
      );
    }
    const requested = config.enableCodeHighlight !== false;
    return { requested, explicit: requested };
  }
  if (legacyEnable) {
    warn(
      `${LOG_PREFIX} DEPRECATED: the build-environment setting for code highlighting will be removed in a future version. Configure "enriched-markdown".enableCodeHighlight in your package.json instead.`,
    );
    const requested = !["0", "false"].includes(legacyEnable.toLowerCase());
    return { requested, explicit: requested };
  }
  return { requested: true, explicit: false };
}

function resolveLanguages(config, legacyLanguages, defaults, warn) {
  if (Array.isArray(config.codeHighlightLanguages)) {
    if (legacyLanguages) {
      warn(
        `${LOG_PREFIX} DEPRECATED: the build-environment setting for code highlight languages is ignored when "enriched-markdown".codeHighlightLanguages is set in your package.json.`,
      );
    }
    return normalizeLanguages(config.codeHighlightLanguages);
  }
  if (legacyLanguages) {
    warn(
      `${LOG_PREFIX} DEPRECATED: the build-environment setting for code highlight languages will be removed in a future version. Configure "enriched-markdown".codeHighlightLanguages in your package.json instead.`,
    );
    const languages = normalizeLanguages(legacyLanguages.split(","));
    return languages.length > 0 ? languages : defaults;
  }
  return defaults;
}

export function resolveHighlightConfig({
  appPackageJsonPaths = [],
  legacyEnable,
  legacyLanguages,
  customRegistryDir,
  manifestPath = DEFAULT_MANIFEST_PATH,
  vendorDir = DEFAULT_VENDOR_DIR,
  warn = console.warn,
}) {
  const grammars = readJson(manifestPath).grammars ?? {};
  const defaults = Object.keys(grammars).filter((id) => grammars[id]?.default);
  const { config, watchedFiles: appFiles } = findConsumerConfig(appPackageJsonPaths, warn);
  const appendedQueries = new Set(
    Object.values(grammars).flatMap((grammar) => grammar.appendQueries ?? []),
  );
  const watchedFiles = [
    ...appFiles,
    manifestPath,
    ...[...appendedQueries].map((file) => path.join(path.dirname(manifestPath), file)),
  ];
  const disabled = { enabled: false, languages: [], registry: "none", generatedDir: "", watchedFiles };

  const { requested, explicit } = resolveEnabled(config, legacyEnable, warn);
  if (!requested) {
    return disabled;
  }

  // The stamp is written only after every grammar is fully vendored. An explicit
  // opt-in without grammars fails with the fix; highlighting that is merely on by
  // default degrades to none so a missing download never breaks the build.
  const stampPath = path.join(vendorDir, "grammars/.stamp");
  if (!fs.existsSync(stampPath)) {
    if (explicit) {
      throw new Error(
        `${LOG_PREFIX} code highlighting is enabled but the tree-sitter grammars are not installed at ${stampPath}. Reinstall to fetch them: \`npm rebuild react-native-enriched-markdown\`. To disable, set "enriched-markdown".enableCodeHighlight = false in your app package.json.`,
      );
    }
    return disabled;
  }

  const languages = resolveLanguages(config, legacyLanguages, defaults, warn);
  if (languages.length === 0) {
    return disabled;
  }
  const unknown = languages.filter((language) => !Object.hasOwn(grammars, language));
  if (unknown.length > 0) {
    throw new Error(
      `${LOG_PREFIX} unknown code highlight language(s): ${unknown.join(", ")}. Available: ${Object.keys(grammars).join(", ")}.`,
    );
  }

  const committedDir = path.join(vendorDir, "generated");
  if (
    sameSet(languages, defaults) &&
    fs.existsSync(path.join(committedDir, "generated_registry.cpp"))
  ) {
    return { enabled: true, languages, registry: "committed", generatedDir: committedDir, watchedFiles };
  }

  if (!customRegistryDir) {
    throw new Error(`${LOG_PREFIX} a custom code highlight language set needs --custom-registry-dir.`);
  }
  execFileSync(
    process.execPath,
    [
      GEN_REGISTRY_PATH,
      "--vendor-dir",
      vendorDir,
      "--languages",
      languages.join(","),
      "--out",
      customRegistryDir,
      "--manifest",
      manifestPath,
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  return { enabled: true, languages, registry: "generated", generatedDir: customRegistryDir, watchedFiles };
}

// The fragment desktop CMakeLists.txt and android/src/main/jni/CMakeLists.txt include().
export function renderCmakeConfig(result) {
  return [
    `set(ENRICHED_MARKDOWN_CODE_HIGHLIGHT ${result.enabled ? "ON" : "OFF"})`,
    `set(ENRICHED_MARKDOWN_HIGHLIGHT_LANGUAGES ${cmakeString(result.languages.join(";"))})`,
    `set(ENRICHED_MARKDOWN_HIGHLIGHT_GENERATED_DIR ${cmakeString(result.generatedDir)})`,
    `set(ENRICHED_MARKDOWN_HIGHLIGHT_CONFIGURE_DEPENDS ${cmakeString(
      [...result.watchedFiles, GEN_REGISTRY_PATH, fileURLToPath(import.meta.url)].join(";"),
    )})`,
    "",
  ].join("\n");
}

function parseArgs(argv) {
  const options = { appPackageJsonPaths: [] };
  const flags = {
    "--app-package-json": (value) => options.appPackageJsonPaths.push(value),
    "--custom-registry-dir": (value) => (options.customRegistryDir = value),
    "--legacy-enable": (value) => (options.legacyEnable = value),
    "--legacy-languages": (value) => (options.legacyLanguages = value),
    "--cmake-out": (value) => (options.cmakeOut = value),
    "--vendor-dir": (value) => (options.vendorDir = value),
    "--manifest": (value) => (options.manifestPath = value),
  };
  for (let i = 0; i < argv.length; i += 2) {
    const apply = flags[argv[i]];
    if (!apply || argv[i + 1] === undefined) {
      throw new Error(`${LOG_PREFIX} unknown or incomplete argument: ${argv[i]}`);
    }
    apply(argv[i + 1]);
  }
  return options;
}

const isEntrypoint =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  try {
    const { cmakeOut, ...options } = parseArgs(process.argv.slice(2));
    const result = resolveHighlightConfig(options);
    if (cmakeOut) {
      fs.mkdirSync(path.dirname(cmakeOut), { recursive: true });
      fs.writeFileSync(cmakeOut, renderCmakeConfig(result));
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
