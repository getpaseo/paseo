#!/usr/bin/env node
// Build-time helper for desktop/CMakeLists.txt: resolves the consumer app's
// "enriched-markdown" config (matching iOS code_highlight_podspec.rb and
// android/build.gradle), invokes gen-registry.mjs when the language list
// differs from the 14 manifest defaults, and emits highlight-config.cmake.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LOG_PREFIX = "[react-native-enriched-markdown]";

function toCmakePath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function escapeCmakeString(value) {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeIfChanged(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === contents) {
    return;
  }
  fs.writeFileSync(filePath, contents, "utf8");
}

function loadDefaultLanguages(manifestPath) {
  const manifest = readJson(manifestPath);
  const grammars = manifest.grammars ?? {};
  return Object.entries(grammars)
    .filter(([, spec]) => Boolean(spec?.default))
    .map(([id]) => id);
}

function findConsumerConfig(projectRoot) {
  const watchedFiles = [];
  if (!projectRoot) {
    return { config: {}, watchedFiles };
  }

  // Check <projectRoot>/package.json first (standalone RN-GPUI app), then
  // <projectRoot>/../package.json (Paseo's packages/app/gpui -> packages/app).
  const candidates = [
    path.resolve(projectRoot, "package.json"),
    path.resolve(projectRoot, "../package.json"),
  ];

  let selectedConfig = null;
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    watchedFiles.push(candidate);
    if (selectedConfig !== null) continue;
    try {
      const parsed = readJson(candidate);
      const block = parsed?.["enriched-markdown"];
      if (block && typeof block === "object" && !Array.isArray(block)) {
        selectedConfig = block;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        `${LOG_PREFIX} could not read ${candidate} (${message}); continuing fallback search.`,
      );
    }
  }

  return { config: selectedConfig ?? {}, watchedFiles };
}

function sameLanguageSet(a, b) {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

function dedupeLanguages(raw) {
  const seen = new Set();
  const result = [];
  for (const item of raw) {
    const trimmed = String(item).trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * Resolves GPUI markdown syntax-highlighting settings and writes a CMake config
 * fragment for desktop/CMakeLists.txt.
 */
export function resolveDesktopHighlightConfig({
  projectRoot = "",
  manifestPath,
  vendorDir,
  genRegistryPath,
  outDir,
  cmakeOut,
  env = process.env,
}) {
  const defaults = loadDefaultLanguages(manifestPath);
  const { config, watchedFiles } = findConsumerConfig(projectRoot);

  const envEnable = env.ENRICHED_MARKDOWN_ENABLE_CODE_HIGHLIGHT;
  let requested = true;
  let explicit = false;
  if (Object.prototype.hasOwnProperty.call(config, "enableCodeHighlight")) {
    requested = config.enableCodeHighlight !== false;
    explicit = requested;
  } else if (envEnable !== undefined && envEnable !== "") {
    requested = envEnable !== "0";
    explicit = requested;
  }

  const stampPath = path.join(vendorDir, "grammars/.stamp");
  const stampPresent = fs.existsSync(stampPath);
  if (requested && !stampPresent && explicit) {
    throw new Error(
      `${LOG_PREFIX} code highlighting is enabled but the tree-sitter grammars are not installed at ${stampPath}. Reinstall or rebuild react-native-enriched-markdown.`,
    );
  }

  let languages = [];
  if (requested && stampPresent) {
    if (Array.isArray(config.codeHighlightLanguages)) {
      languages = dedupeLanguages(config.codeHighlightLanguages);
    } else if (env.ENRICHED_MARKDOWN_CODE_HIGHLIGHT_LANGUAGES) {
      const envLangs = dedupeLanguages(env.ENRICHED_MARKDOWN_CODE_HIGHLIGHT_LANGUAGES.split(","));
      languages = envLangs.length > 0 ? envLangs : [...defaults];
    } else {
      languages = [...defaults];
    }
  }

  const enabled = requested && stampPresent && languages.length > 0;
  const committedGeneratedDir = path.join(vendorDir, "generated");
  const committedRegistry = path.join(committedGeneratedDir, "generated_registry.cpp");

  let generatedDir = "";
  if (enabled) {
    if (sameLanguageSet(languages, defaults) && fs.existsSync(committedRegistry)) {
      generatedDir = committedGeneratedDir;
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

  const cmakeDeps = watchedFiles.map((filePath) => toCmakePath(filePath)).join(";");
  const cmakeLines = [
    `set(ENRICHED_MARKDOWN_CODE_HIGHLIGHT ${enabled ? "ON" : "OFF"})`,
    `set(ENRICHED_MARKDOWN_HIGHLIGHT_LANGUAGES "${escapeCmakeString(languages.join(";"))}")`,
    `set(ENRICHED_MARKDOWN_HIGHLIGHT_GENERATED_DIR "${escapeCmakeString(generatedDir ? toCmakePath(generatedDir) : "")}")`,
    `set(ENRICHED_MARKDOWN_HIGHLIGHT_CONFIGURE_DEPENDS "${escapeCmakeString(cmakeDeps)}")`,
    "",
  ].join("\n");
  writeIfChanged(cmakeOut, cmakeLines);

  return { enabled, languages, generatedDir, watchedFiles };
}

function parseArgs(argv) {
  const args = {
    projectRoot: "",
    manifestPath: "",
    vendorDir: "",
    genRegistryPath: "",
    outDir: "",
    cmakeOut: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--project-root") args.projectRoot = argv[++i] ?? "";
    else if (flag === "--manifest") args.manifestPath = argv[++i] ?? "";
    else if (flag === "--vendor-dir") args.vendorDir = argv[++i] ?? "";
    else if (flag === "--gen-registry") args.genRegistryPath = argv[++i] ?? "";
    else if (flag === "--out") args.outDir = argv[++i] ?? "";
    else if (flag === "--cmake-out") args.cmakeOut = argv[++i] ?? "";
    else throw new Error(`${LOG_PREFIX} unknown argument: ${flag}`);
  }
  for (const key of ["manifestPath", "vendorDir", "genRegistryPath", "outDir", "cmakeOut"]) {
    if (!args[key]) {
      throw new Error(`${LOG_PREFIX} missing required argument for ${key}`);
    }
  }
  return args;
}

const isEntrypoint =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  resolveDesktopHighlightConfig(parseArgs(process.argv.slice(2)));
}
