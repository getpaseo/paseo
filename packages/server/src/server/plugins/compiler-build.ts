import { stat } from "node:fs/promises";
import { readDaemonPluginManifest } from "./manifest.js";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { createPluginImportReader, type PluginImportKind } from "./compiler-imports.js";
import type { ImportKind, Metafile, OnResolveResult, Plugin, ResolveResult } from "esbuild";
import {
  isPluginClientOnlySdkSpecifier,
  isPluginServerOnlySdkSpecifier,
  PLUGIN_SDK_SPECIFIERS,
} from "./plugin-sdk-specifiers.js";

import { loadEsbuild, SERVER_HOST_MODULES } from "./compiler-esbuild.js";

type PluginBuildTarget = "client" | "server";

type PluginModuleLocation = PluginBuildTarget | "shared" | "invalid";

function directoryTarget(filePath: string, pluginDirectory: string): PluginModuleLocation | null {
  const relative = path.relative(pluginDirectory, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return "invalid";
  const segments = relative.split(path.sep);
  if (segments.includes("node_modules")) return null;
  if (segments[0] === "client") return "client";
  if (segments[0] === "server") return "server";
  if (segments[0] === "shared") return "shared";
  if (/^index\.client\.tsx?$/.test(relative)) return "client";
  if (/^index\.server\.tsx?$/.test(relative)) return "server";
  return "invalid";
}

function containsPath(directory: string, filePath: string): boolean {
  const relative = path.relative(directory, filePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

// @types/node can declare builtins newer than the host Node (node:stream/iter on Node 24).
function isNodeSpecifier(specifier: string): boolean {
  return isBuiltin(specifier) || specifier.startsWith("node:") || specifier === "@types/node";
}

function isHostModule(specifier: string): boolean {
  return (
    (PLUGIN_SDK_SPECIFIERS as readonly string[]).includes(specifier) ||
    /^(zod|react|react-native|@tanstack\/react-query)(\/|$)/.test(specifier) ||
    isNodeSpecifier(specifier)
  );
}

function declaredPackage(input: {
  specifier: string;
  kind: PluginImportKind;
  typeOnly: boolean;
}): string {
  const { specifier, kind, typeOnly } = input;
  if (kind === "type-reference") return `@types/${specifier.replace(/^@/, "").replace("/", "__")}`;
  // Declarations load Node's ambient types with `import "node"`.
  if (typeOnly && specifier === "node") return "@types/node";
  return specifier;
}

function dependencyName(specifier: string): string {
  const segments = specifier.split("/");
  return specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0];
}

function findDependencyRoot(
  resolvedPath: string,
  specifier: string,
  pluginDirectory: string,
): string | null {
  const expectedName = dependencyName(specifier);
  const ambientName = `@types/${expectedName.replace(/^@/, "").replace("/", "__")}`;
  let directory = path.dirname(resolvedPath);
  for (;;) {
    const manifestPath = path.join(directory, "package.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown };
      if (manifest.name === expectedName || manifest.name === ambientName) {
        if (containsPath(pluginDirectory, directory) || containsPath(directory, pluginDirectory)) {
          return null;
        }
        return directory;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

function moduleBoundaryError(
  moduleLocation: PluginModuleLocation | null,
  target: PluginBuildTarget | "shared",
  filePath: string,
): OnResolveResult | null {
  if (moduleLocation === "invalid") {
    return {
      errors: [{ text: `Plugin modules belong in client/, server/, or shared/: ${filePath}` }],
    };
  }
  if (moduleLocation === null || moduleLocation === "shared" || moduleLocation === target) {
    return null;
  }
  return {
    errors: [
      {
        text: `${moduleLocation}-only module cannot be imported into the plugin ${target} bundle: ${filePath}`,
      },
    ],
  };
}

function lexicalBoundaryError(
  specifier: string,
  resolveDirectory: string,
  pluginDirectory: string,
  target: PluginBuildTarget | "shared",
): OnResolveResult | null {
  if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) return null;
  const lexicalPath = path.resolve(resolveDirectory, specifier);
  if (containsPath(pluginDirectory, lexicalPath)) {
    return moduleBoundaryError(directoryTarget(lexicalPath, pluginDirectory), target, lexicalPath);
  }
  // Normalize only a containing root alias. Resolving the whole import would erase
  // an authored server/ or client/ location when the final file is a symlink.
  for (let ancestor = path.dirname(lexicalPath); ; ancestor = path.dirname(ancestor)) {
    if (existsSync(ancestor) && realpathSync.native(ancestor) === pluginDirectory) {
      const ownedPath = path.join(pluginDirectory, path.relative(ancestor, lexicalPath));
      return moduleBoundaryError(directoryTarget(ownedPath, pluginDirectory), target, lexicalPath);
    }
    if (path.dirname(ancestor) === ancestor) return null;
  }
}

export function createRuntimeBoundaryPlugin(
  target: PluginBuildTarget,
  pluginDirectory: string,
): Plugin {
  const boundaryResolution = {};
  const linkedDependencyRoots = new Set<string>();
  return {
    name: `paseo-plugin-${target}-runtime-boundary`,
    async setup(buildContext) {
      const checked = new Set<string>();
      const imports = await createPluginImportReader(pluginDirectory);
      const resolutions = new Map<string, Promise<ResolveResult>>();
      // Every resolution is a round trip to the esbuild process, and both the source walk and
      // esbuild itself ask for each import. The directory decides the answer, not the file in it.
      function resolveFileImport(
        file: string,
        specifier: string,
        kind: ImportKind,
      ): Promise<ResolveResult> {
        const resolveDir = path.dirname(file);
        const key = JSON.stringify([resolveDir, specifier, kind]);
        let resolution = resolutions.get(key);
        if (!resolution) {
          resolution = buildContext.resolve(specifier, {
            importer: file,
            namespace: "file",
            resolveDir,
            kind,
            pluginData: boundaryResolution,
          });
          // The walk can stop at an earlier import and never await this one.
          resolution.catch(() => undefined);
          resolutions.set(key, resolution);
        }
        return resolution;
      }
      function directOwner(importer: string): PluginBuildTarget | "shared" {
        return directoryTarget(importer, pluginDirectory) === "shared" ? "shared" : target;
      }
      function checkResolvedDirectImport(
        resolution: ResolveResult,
        specifier: string,
        importer: string,
      ):
        | { kind: "accepted"; file: string }
        | { kind: "rejected"; error: OnResolveResult }
        | { kind: "unmanaged" } {
        if (
          resolution.errors.length > 0 ||
          resolution.external ||
          resolution.namespace !== "file"
        ) {
          return { kind: "unmanaged" };
        }
        const file = realpathSync.native(resolution.path);
        const error = resolvedBoundaryError(file, specifier, importer, directOwner(importer));
        return error ? { kind: "rejected", error } : { kind: "accepted", file };
      }
      function resolvedBoundaryError(
        resolvedFile: string,
        specifier: string,
        importer: string,
        owner: PluginBuildTarget | "shared",
      ) {
        const file = realpathSync.native(resolvedFile);
        const location = directoryTarget(file, pluginDirectory);
        if (location === "invalid") {
          if (
            [...linkedDependencyRoots].some(
              (root) => containsPath(root, importer) && containsPath(root, file),
            )
          )
            return null;
          if (!specifier.startsWith(".") && !path.isAbsolute(specifier)) {
            const root = findDependencyRoot(file, specifier, pluginDirectory);
            if (root) {
              linkedDependencyRoots.add(root);
              return null;
            }
          }
        }
        return moduleBoundaryError(location, owner, file);
      }
      async function resolveImportFiles(
        file: string,
        specifier: string,
        kind: PluginImportKind,
        typeOnly: boolean,
        owner: PluginBuildTarget | "shared",
      ): Promise<{ files: Set<string>; error: OnResolveResult | null }> {
        const declaration = imports.resolve(specifier, file, kind);
        const fromDeclaration = /\.d\.[cm]?ts$/.test(file);
        const dependencyFiles = new Set<string>();
        if (declaration && (typeOnly || /\.d\.[cm]?ts$/.test(declaration))) {
          const boundaryError = resolvedBoundaryError(declaration, specifier, file, owner);
          if (boundaryError) return { files: dependencyFiles, error: boundaryError };
          dependencyFiles.add(declaration);
        }
        if (typeOnly && !declaration && !fromDeclaration) {
          throw new Error(`Could not resolve type dependency "${specifier}" imported by ${file}`);
        }
        if (!typeOnly && !fromDeclaration && kind !== "type-reference") {
          const resolution = await resolveFileImport(file, specifier, kind);
          // esbuild owns missing-runtime errors: erased imports and guarded optional
          // requires are legal. Inspect every dependency that actually resolves, and leave
          // one this bundle may not contain to onResolve, which only sees imports that stay.
          const checkedImport = checkResolvedDirectImport(resolution, specifier, file);
          if (checkedImport.kind === "accepted") {
            if (owner !== directOwner(file)) {
              const inheritedError = resolvedBoundaryError(
                checkedImport.file,
                specifier,
                file,
                owner,
              );
              if (inheritedError) return { files: dependencyFiles, error: inheritedError };
            }
            dependencyFiles.add(checkedImport.file);
          }
        }
        return { files: dependencyFiles, error: null };
      }
      async function checkSourceImports(
        sourcePath: string,
        inheritedOwner: PluginBuildTarget | "shared",
      ): Promise<OnResolveResult | null> {
        const file = realpathSync.native(sourcePath);
        const owner =
          directoryTarget(file, pluginDirectory) === "shared" ? "shared" : inheritedOwner;
        const key = `${owner}:${file}`;
        if (checked.has(key) || !/\.[cm]?[jt]sx?$/.test(file)) return null;
        checked.add(key);
        const sourceImports = imports.read(file);
        const inDeclaration = /\.d\.[cm]?ts$/.test(file);
        // Ask for all of them at once; the checks below still run in source order.
        for (const { specifier, kind, typeOnly } of sourceImports) {
          if (!inDeclaration && !typeOnly && kind !== "type-reference" && !isHostModule(specifier))
            void resolveFileImport(file, specifier, kind);
        }
        for (const { specifier, kind, typeOnly } of sourceImports) {
          const packageSpecifier = declaredPackage({ specifier, kind, typeOnly });
          const error =
            (inDeclaration ? null : runtimeSpecifierError(specifier, owner, file)) ??
            (inDeclaration ? null : runtimeSpecifierError(packageSpecifier, owner, file)) ??
            lexicalBoundaryError(specifier, path.dirname(file), pluginDirectory, owner);
          if (error) return error;
          // Protocol types are shared host contracts, also exposed by the SDK's peer
          // dependency during development. Erased imports need no plugin-local install;
          // runtime imports still go through normal dependency resolution below.
          if (typeOnly && specifier.startsWith("@getpaseo/protocol/")) continue;
          // Host modules have separately enforced SDK boundaries and need no local installation.
          if (isHostModule(specifier) || packageSpecifier === "@types/node") continue;
          const { files: dependencyFiles, error: resolveError } = await resolveImportFiles(
            file,
            specifier,
            kind,
            typeOnly,
            owner,
          );
          if (resolveError) return resolveError;
          for (const dependencyFile of dependencyFiles) {
            const dependencyError = await checkSourceImports(dependencyFile, owner);
            if (dependencyError) return dependencyError;
          }
        }
        return null;
      }
      buildContext.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, (args) =>
        checkSourceImports(args.path, target),
      );
      buildContext.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === "entry-point") return null;
        if (args.pluginData === boundaryResolution) return null;
        const importer =
          args.namespace === "file" ? realpathSync.native(args.importer) : args.importer;
        const resolveDir = args.namespace === "file" ? path.dirname(importer) : args.resolveDir;
        const owner = directOwner(importer);
        const specifierError = runtimeSpecifierError(args.path, owner, importer);
        if (specifierError) return specifierError;
        const lexicalError = lexicalBoundaryError(args.path, resolveDir, pluginDirectory, owner);
        if (lexicalError) return lexicalError;
        const resolution =
          args.namespace === "file" && Object.keys(args.with).length === 0
            ? await resolveFileImport(importer, args.path, args.kind)
            : await buildContext.resolve(args.path, {
                importer,
                namespace: args.namespace,
                resolveDir,
                kind: args.kind,
                pluginData: boundaryResolution,
                with: args.with,
              });
        const checkedImport = checkResolvedDirectImport(resolution, args.path, importer);
        return checkedImport.kind === "rejected" ? checkedImport.error : null;
      });
    },
  };
}

function wrapCommonJsBundle(code: string): string {
  return `(function(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\n${code}\nreturn module.exports;\n})`;
}

function fixHermesInteropLoopBinding(code: string): string {
  // Hermes evaluates esbuild's CommonJS interop getters from a string with
  // the final loop binding, so every named import can resolve to the last export.
  // Bind each key in its own closure while keeping host module getters lazy so
  // enumerating a host namespace (such as react-native) never triggers unrelated getters.
  // esbuild suffixes both bindings when plugin globals collide. Match only its helper.
  return code.replace(
    /^([ \t]+__defProp\d*\(to\d*, (key\d*), \{ get: )\(\) => (from\d*)\[\2\](?=, enumerable:)/m,
    "$1((k) => () => $3[k])($2)",
  );
}

async function minifyClientBundle(code: string): Promise<string> {
  const { transform } = await loadEsbuild();
  // Minify after the loop-binding rewrite. Whitespace minify rewrites the getter
  // this replace matches, and identifier minify can delete the helper entirely.
  const result = await transform(code, {
    minifyWhitespace: true,
    minifySyntax: true,
    minifyIdentifiers: false,
    target: "es2020",
    supported: { "async-await": false },
    charset: "ascii",
    legalComments: "inline",
  });
  return result.code;
}

function runtimeSpecifierError(
  specifier: string,
  target: PluginBuildTarget | "shared",
  importer: string,
): OnResolveResult | null {
  let kind: string | null = null;
  if (specifier === "@getpaseo/plugin/client/host") kind = "host-private";
  else if (
    (specifier === "@getpaseo/plugin" ||
      specifier.startsWith("@getpaseo/plugin/") ||
      specifier === "@paseo/plugin" ||
      specifier.startsWith("@paseo/plugin/")) &&
    !(PLUGIN_SDK_SPECIFIERS as readonly string[]).includes(specifier)
  )
    kind = "Unknown SDK";
  else if (target !== "server" && isNodeSpecifier(specifier)) kind = "Node";
  else if (target !== "server" && isPluginServerOnlySdkSpecifier(specifier)) kind = "server-only";
  else if (
    target !== "client" &&
    (isPluginClientOnlySdkSpecifier(specifier) ||
      /^((?:@types\/)?react(?:-dom|-native)?|use-sync-external-store|@tanstack\/react-query)(\/|$)/.test(
        specifier,
      ))
  )
    kind = "client-only";
  return kind
    ? {
        errors: [
          {
            text: `${kind} module cannot be imported into the plugin ${target} bundle: ${specifier} imported by ${importer}`,
          },
        ],
      }
    : null;
}

function checkSharedDependencies(inputs: Metafile["inputs"], pluginDirectory: string): void {
  function inputLocation(file: string): PluginModuleLocation | null {
    const absolutePath = path.resolve(pluginDirectory, file);
    // Metafile keys must stay unchanged for graph traversal. Only filesystem
    // inputs have canonical paths; data URLs and external specifiers do not.
    return directoryTarget(
      existsSync(absolutePath) ? realpathSync.native(absolutePath) : absolutePath,
      pluginDirectory,
    );
  }
  const pending = Object.keys(inputs).filter((file) => inputLocation(file) === "shared");
  const visited = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const dependency of inputs[file]?.imports ?? []) {
      const location = dependency.external ? null : inputLocation(dependency.path);
      const error =
        runtimeSpecifierError(dependency.original ?? dependency.path, "shared", file) ??
        (dependency.external
          ? null
          : moduleBoundaryError(
              location === "invalid" ? null : location,
              "shared",
              dependency.path,
            ));
      if (error?.errors?.length) throw new Error(error.errors[0].text);
      if (!dependency.external) pending.push(dependency.path);
    }
  }
}

async function compileTarget(entryPath: string, target: PluginBuildTarget): Promise<string> {
  const { build } = await loadEsbuild();
  // Use native canonical paths throughout: TypeScript expands Windows short names
  // when resolving type references, while the JS realpath implementation retains them.
  const pluginDirectory = realpathSync.native(path.dirname(entryPath));
  const result = await build({
    // Keep esbuild's resolver independent of the daemon's launch directory.
    absWorkingDir: pluginDirectory,
    entryPoints: [realpathSync.native(entryPath)],
    bundle: true,
    format: "cjs",
    jsx: "automatic",
    // `import icon from "./icon.svg"` yields the markup for an inline `{ svg }` icon.
    loader: { ".svg": "text" },
    platform: target === "server" ? "node" : "neutral",
    target: target === "server" ? "node20" : "es2020",
    // The neutral platform reads no package.json entry fields, so packages without
    // `exports` would not resolve. Read the same fields as esbuild's browser platform
    // minus `browser`, since the bundle also runs in React Native.
    mainFields: target === "client" ? ["module", "main"] : undefined,
    // Metro lowers async syntax before Hermes sees app code. Plugin client bundles bypass Metro,
    // so apply the same compatibility transform before the app evaluates them from source.
    supported: target === "client" ? { "async-await": false } : undefined,
    external:
      target === "client"
        ? [
            ...PLUGIN_SDK_SPECIFIERS,
            "@tanstack/react-query",
            "react",
            "react/jsx-runtime",
            "react-native",
            "zod",
          ]
        : SERVER_HOST_MODULES,
    plugins: [createRuntimeBoundaryPlugin(target, pluginDirectory)],
    metafile: true,
    logLevel: "silent",
    treeShaking: true,
    write: false,
  });
  checkSharedDependencies(result.metafile.inputs, pluginDirectory);
  const output = result.outputFiles[0]?.text;
  if (!output) throw new Error(`Plugin ${target} compilation produced no output`);
  const hermesSafe = fixHermesInteropLoopBinding(output);
  let prepared = hermesSafe;
  if (target === "client") prepared = await minifyClientBundle(hermesSafe);
  return wrapCommonJsBundle(prepared);
}

export async function compilePlugin(entryPaths: {
  client: string | null;
  server: string | null;
}): Promise<{
  clientBundle: string | null;
  serverBundle: string | null;
}> {
  // Settle both targets before rethrowing so the compiler worker has no build
  // left in flight when it replies with an error and can stay warm for reuse.
  const [clientResult, serverResult] = await Promise.allSettled([
    entryPaths.client ? compileTarget(entryPaths.client, "client") : Promise.resolve(null),
    entryPaths.server ? compileTarget(entryPaths.server, "server") : Promise.resolve(null),
  ]);
  if (clientResult.status === "rejected") throw clientResult.reason;
  if (serverResult.status === "rejected") throw serverResult.reason;
  return { clientBundle: clientResult.value, serverBundle: serverResult.value };
}

const CLIENT_ENTRY_FILENAMES = ["index.client.ts", "index.client.tsx"] as const;
const SERVER_ENTRY_FILENAMES = ["index.server.ts", "index.server.tsx"] as const;
async function findEntry(directory: string, filenames: readonly string[]): Promise<string | null> {
  for (const filename of filenames) {
    const filePath = path.join(directory, filename);
    const info = await stat(filePath).catch(() => null);
    if (info?.isFile()) return filePath;
  }
  return null;
}

async function resolveEntryPaths(directory: string): Promise<{
  client: string | null;
  server: string | null;
}> {
  const [client, server] = await Promise.all([
    findEntry(directory, CLIENT_ENTRY_FILENAMES),
    findEntry(directory, SERVER_ENTRY_FILENAMES),
  ]);
  if (client || server) return { client, server };
  const legacyEntry = await findEntry(directory, ["index.ts", "index.tsx"]);
  if (legacyEntry) {
    throw new Error(
      "This plugin was made for an older version of Paseo and cannot run on Paseo v0.8. Ask its author to update it. Plugin authors can follow the migration guide: https://paseo.sh/docs/plugins/migration",
    );
  }
  throw new Error(
    `Plugin entry points are missing: expected ${CLIENT_ENTRY_FILENAMES.join(" or ")} and/or ${SERVER_ENTRY_FILENAMES.join(" or ")} in ${directory}`,
  );
}

export async function compileDirectoryPlugin(
  directory: string,
  version: string,
  builtinId?: string,
) {
  const manifest = await readDaemonPluginManifest({ directory, version, builtinId });
  const bundles = await compilePlugin(await resolveEntryPaths(directory));
  return { ...bundles, manifest };
}
