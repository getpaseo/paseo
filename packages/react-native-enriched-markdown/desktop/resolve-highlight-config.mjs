#!/usr/bin/env node
// Configure-time helper for desktop/CMakeLists.txt. Reads the consumer app's
// "enriched-markdown" block (the same one iOS and Android read), generates the
// grammar registry for that language set, and writes highlight-config.cmake.
//
// Unlike the podspec and build.gradle it ignores the deprecated ENV and gradle
// property fallbacks: the desktop client never had them.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOG_PREFIX = "[react-native-enriched-markdown]";
const here = path.dirname(fileURLToPath(import.meta.url));

const PACKAGE_PATHS = {
  manifestPath: path.join(here, "../cpp/highlight/grammar-versions.json"),
  vendorDir: path.join(here, "../cpp/highlight/vendor"),
  genRegistryPath: path.join(here, "../cpp/highlight/gen-registry.mjs"),
};

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function cmakeString(value) {
  return `"${value.replace(/\\/g, "/").replace(/"/g, '\\"')}"`;
}

function loadDefaultLanguages(manifestPath) {
  return Object.entries(readJson(manifestPath).grammars ?? {})
    .filter(([, spec]) => spec?.default)
    .map(([id]) => id);
}

// Paseo's GPUI project lives in packages/app/gpui, one directory below the app
// package.json that iOS and Android read. A standalone project keeps its own.
function findConsumerConfig(projectRoot) {
  const candidates = [
    path.resolve(projectRoot, "package.json"),
    path.resolve(projectRoot, "../package.json"),
  ].filter((candidate) => fs.existsSync(candidate));
  for (const candidate of candidates) {
    const block = readJson(candidate)["enriched-markdown"];
    if (block && typeof block === "object" && !Array.isArray(block)) {
      return { config: block, watchedFiles: candidates };
    }
  }
  return { config: {}, watchedFiles: candidates };
}

function normalizeLanguages(languages) {
  return [...new Set(languages.map((language) => String(language).trim()).filter(Boolean))];
}

function isDefaultSet(languages, defaults) {
  return (
    languages.length === defaults.length && defaults.every((language) => languages.includes(language))
  );
}

/**
 * Resolves the grammars GPUI compiles and writes the CMake fragment that lists
 * them. `generatedDir` is the committed registry for the default set, or a
 * registry generated into `outDir` for any other set.
 */
export function resolveDesktopHighlightConfig({
  projectRoot,
  outDir,
  cmakeOut,
  manifestPath = PACKAGE_PATHS.manifestPath,
  vendorDir = PACKAGE_PATHS.vendorDir,
  genRegistryPath = PACKAGE_PATHS.genRegistryPath,
}) {
  const defaults = loadDefaultLanguages(manifestPath);
  const { config, watchedFiles } = findConsumerConfig(projectRoot);

  const languages = Array.isArray(config.codeHighlightLanguages)
    ? normalizeLanguages(config.codeHighlightLanguages)
    : defaults;
  const enabled = config.enableCodeHighlight !== false && languages.length > 0;

  let generatedDir = "";
  if (enabled) {
    const stampPath = path.join(vendorDir, "grammars/.stamp");
    if (!fs.existsSync(stampPath)) {
      throw new Error(
        `${LOG_PREFIX} code highlighting is enabled but the tree-sitter grammars are not installed at ${stampPath}. Run \`npm rebuild react-native-enriched-markdown\`, or set "enriched-markdown".enableCodeHighlight to false in the app package.json.`,
      );
    }
    const committedDir = path.join(vendorDir, "generated");
    if (
      isDefaultSet(languages, defaults) &&
      fs.existsSync(path.join(committedDir, "generated_registry.cpp"))
    ) {
      generatedDir = committedDir;
    } else {
      execFileSync(
        process.execPath,
        [
          genRegistryPath,
          "--vendor-dir",
          vendorDir,
          "--languages",
          languages.join(","),
          "--out",
          outDir,
          "--manifest",
          manifestPath,
        ],
        { stdio: "inherit" },
      );
      generatedDir = outDir;
    }
  }

  const configureDependencies = [
    ...watchedFiles,
    manifestPath,
    genRegistryPath,
    fileURLToPath(import.meta.url),
  ];
  fs.mkdirSync(path.dirname(cmakeOut), { recursive: true });
  fs.writeFileSync(
    cmakeOut,
    [
      `set(ENRICHED_MARKDOWN_CODE_HIGHLIGHT ${enabled ? "ON" : "OFF"})`,
      `set(ENRICHED_MARKDOWN_HIGHLIGHT_LANGUAGES ${cmakeString(enabled ? languages.join(";") : "")})`,
      `set(ENRICHED_MARKDOWN_HIGHLIGHT_GENERATED_DIR ${cmakeString(generatedDir)})`,
      `set(ENRICHED_MARKDOWN_HIGHLIGHT_CONFIGURE_DEPENDS ${cmakeString(configureDependencies.join(";"))})`,
      "",
    ].join("\n"),
  );

  return { enabled, languages: enabled ? languages : [], generatedDir };
}

const isEntrypoint =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const [projectRoot, outDir, cmakeOut] = process.argv.slice(2);
  if (!projectRoot || !outDir || !cmakeOut) {
    throw new Error("usage: resolve-highlight-config.mjs <project-root> <generated-dir> <cmake-out>");
  }
  resolveDesktopHighlightConfig({ projectRoot, outDir, cmakeOut });
}
