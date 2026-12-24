const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

// Packages whose inner loops call functions imported from a sibling module. Inlined, each call
// is a `require`, so a `Map` lookup: ChaCha20 did 320 of them per 64-byte block.
const HOT_LOOP_PACKAGES = ["@noble/ciphers", "@noble/curves", "@noble/hashes"];
// The workspaces in the app bundle that import them.
const CONSUMERS = ["relay", "client"].map((workspace) =>
  path.resolve(__dirname, "../..", workspace, "package.json"),
);

function installedDirectories(packageName) {
  const directories = CONSUMERS.flatMap((consumer) => {
    const directory = createRequire(consumer)
      .resolve.paths(packageName)
      .map((nodeModules) => path.join(nodeModules, packageName))
      .find((candidate) => fs.existsSync(path.join(candidate, "package.json")));
    return directory ? [fs.realpathSync(directory)] : [];
  });
  if (directories.length === 0) throw new Error(`${packageName} is not installed`);
  return new Set(directories);
}

// Metro's `inlineRequires.blockList` is keyed by the absolute path of the module being
// transformed (the importer), with no patterns, so every file is listed.
function hotLoopModules() {
  const files = HOT_LOOP_PACKAGES.flatMap((packageName) =>
    Array.from(installedDirectories(packageName)).flatMap((directory) =>
      fs
        .readdirSync(directory, { recursive: true })
        .filter((file) => file.endsWith(".js"))
        .map((file) => path.join(directory, file)),
    ),
  );
  return Object.fromEntries(files.map((file) => [file, true]));
}

// Inline requires: a named, default or namespace import becomes a `require` at each use, so a
// module evaluates when the code that uses it first runs, not when the bundle loads. Cold start
// then evaluates what the first screen renders instead of the whole app. A bare `import "x"`
// stays eager and in source order; `index.ts` lists the startup side effects that way. A
// module whose only purpose is an import-time side effect stops running once nothing
// references it: start that work explicitly from `index.ts`.
//
// Modules in HOT_LOOP_PACKAGES keep their imports bound at the top of the module. Importing
// them is still inlined, so they evaluate on first use like everything else.
function applyInlineRequires(config) {
  const inlineRequires = { blockList: hotLoopModules() };
  const getTransformOptions = config.transformer.getTransformOptions;
  config.transformer.getTransformOptions = async (...args) => {
    const options = await getTransformOptions(...args);
    return { ...options, transform: { ...options.transform, inlineRequires } };
  };
}

module.exports = { applyInlineRequires };
