// Bundles @getpaseo/cli into thin ESM entrypoints plus lazy code-split command chunks.
// Keeps @getpaseo/server's thin subpaths (daemon-files, compile-cache, network) bundled for cheap
// startup and standalone bundling while leaving @getpaseo/server and its heavy subpaths external so
// daemon spawning and heavy commands resolve from the installed @getpaseo/server package.

import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import ts from "typescript";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const defaultOutDir = path.join(packageRoot, "dist");
const classifySource = path.join(packageRoot, "src/classify.ts");

const BUNDLED_SERVER_SUBPATHS = new Set([
  "@getpaseo/server/daemon-files",
  "@getpaseo/server/compile-cache",
  "@getpaseo/server/network",
]);

// Exported so the startup boundary test analyzes the same graph the build ships.
export const externalServerExceptThinSubpaths = {
  name: "external-server-except-thin-subpaths",
  setup(buildContext) {
    buildContext.onResolve({ filter: /^@getpaseo\/server(\/.*)?$/ }, (args) => {
      if (BUNDLED_SERVER_SUBPATHS.has(args.path)) {
        return null;
      }
      return { path: args.path, external: true };
    });
  },
};

// The desktop package typechecks against dist/classify.js; esbuild emits no declarations.
async function writeClassifyDeclaration(outDir) {
  const { diagnostics, outputText } = ts.transpileDeclaration(
    await readFile(classifySource, "utf8"),
    { compilerOptions: {}, fileName: classifySource, reportDiagnostics: true },
  );
  if (diagnostics?.length) {
    throw new Error(
      diagnostics
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
        .join("\n"),
    );
  }
  await writeFile(path.join(outDir, "classify.d.ts"), outputText);
}

/**
 * Bundles `@getpaseo/cli` into thin ESM entrypoints and shared lazy command chunks.
 */
export async function buildCli(options = {}) {
  const outDir = options.outDir ?? defaultOutDir;
  const minify = options.minify ?? true;
  const clean = options.clean ?? true;
  const pkg = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8"));

  if (clean) {
    await rm(outDir, { recursive: true, force: true });
  }

  await build({
    entryPoints: {
      index: path.join(packageRoot, "src/index.ts"),
      // Electron imports runCli to supply its own argv and handle the exit code.
      run: path.join(packageRoot, "src/run.ts"),
      // Electron classifies its launch argv before deciding whether to start the GUI.
      classify: classifySource,
    },
    outdir: outDir,
    bundle: true,
    splitting: true,
    format: "esm",
    minify,
    platform: "node",
    target: "node22",
    ...(options.conditions ? { conditions: options.conditions } : {}),
    chunkNames: "chunks/[name]-[hash]",
    define: {
      __PASEO_CLI_VERSION__: JSON.stringify(pkg.version),
    },
    external: [
      // Optional native addons probed by `ws` at runtime.
      "bufferutil",
      "utf-8-validate",
    ],
    plugins: [externalServerExceptThinSubpaths],
    // Bundled CommonJS dependencies (`commander`, `ws`) call require() for Node built-ins.
    banner: {
      js: 'import { createRequire as __paseoCliCreateRequire } from "node:module"; const require = __paseoCliCreateRequire(import.meta.url);',
    },
    logLevel: "warning",
  });

  await writeClassifyDeclaration(outDir);

  return { entrypoint: path.join(outDir, "index.js"), outDir };
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  await buildCli();
}
