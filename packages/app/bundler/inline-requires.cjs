const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

// Libraries whose inner loops call functions imported from a sibling module. Inlined, each call
// is a `require`, so a `Map` lookup: ChaCha20 did 320 of them per 64-byte block. Listed as each
// workspace in the app bundle imports them; a package keeps its modules beside these entries.
const HOT_LOOP_IMPORTS = {
  relay: ["@noble/ciphers/chacha.js", "@noble/curves/ed25519.js", "@noble/hashes/sha2.js"],
  client: ["@noble/curves/ed25519.js"],
};

function hotLoopDirectories() {
  return new Set(
    Object.entries(HOT_LOOP_IMPORTS).flatMap(([workspace, specifiers]) => {
      const manifest = path.resolve(__dirname, "../..", workspace, "package.json");
      const requireFromWorkspace = createRequire(manifest);
      return specifiers.map((specifier) => path.dirname(requireFromWorkspace.resolve(specifier)));
    }),
  );
}

// Metro's `inlineRequires.blockList` is keyed by the absolute path of the module being
// transformed (the importer), with no patterns, so every file is listed.
function hotLoopModules() {
  const files = Array.from(hotLoopDirectories()).flatMap((directory) =>
    fs
      .readdirSync(directory, { recursive: true })
      .filter((file) => file.endsWith(".js"))
      .map((file) => path.join(directory, file)),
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
// Modules in HOT_LOOP_IMPORTS packages keep their imports bound at the top of the module.
// Importing them is still inlined, so they evaluate on first use like everything else.
//
// Call this after setting the config's own `cacheVersion`.
function applyInlineRequires(config) {
  // Change the suffix with the rule, to invalidate transform caches written under the old one.
  config.cacheVersion = `${config.cacheVersion}-inline-requires-hot-loops`;
  const inlineRequires = { blockList: hotLoopModules() };
  const getTransformOptions = config.transformer.getTransformOptions;
  config.transformer.getTransformOptions = async (...args) => {
    const options = await getTransformOptions(...args);
    return { ...options, transform: { ...options.transform, inlineRequires } };
  };
}

module.exports = { applyInlineRequires };
