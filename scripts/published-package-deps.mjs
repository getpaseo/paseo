import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(__dirname, "..");

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

/**
 * Explicit, documented dev-only exceptions in source files that cannot be
 * eliminated by fixing package manifests or build configs. Each entry must be
 * guarded so production dist/ execution never resolves it.
 */
export const DEV_ONLY_EXCEPTIONS = [
  {
    packageName: "@getpaseo/server",
    file: "packages/server/src/server/source-loader.ts",
    dependency: "tsx",
    guardPattern: /\.endsWith\(["']\.ts["']\)/,
    reason: "Only resolved when launching .ts source entrypoints in dev; built dist/ uses .js.",
  },
];

/**
 * Explicit exceptions when auditing actual packed tarball contents post-build.
 */
export const PACKED_TARBALL_EXCEPTIONS = [
  {
    packageName: "@getpaseo/server",
    filePattern: /^dist\/(?:server|src)\/server\/source-loader\.js$/,
    dependency: "tsx",
    guardPattern: /\.endsWith\(["']\.ts["']\)/,
    reason: "Only resolved when launching .ts source entrypoints in dev; built dist/ uses .js.",
  },
];

export function toPosix(filePath) {
  return filePath.split(path.sep).join("/");
}

export function getWorkspaceManifests(rootDir = repoRoot) {
  const rootPkg = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const workspaces = new Map();
  for (const relDir of rootPkg.workspaces ?? []) {
    const dir = path.resolve(rootDir, relDir);
    const manifestPath = path.join(dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.name) {
      workspaces.set(manifest.name, { dir, relDir: toPosix(relDir), manifest });
    }
  }
  return workspaces;
}

function collectTsconfigFileNames(tsconfigPath) {
  const diagnostics = [];
  const parseHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic(diagnostic) {
      diagnostics.push(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    },
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(tsconfigPath, undefined, parseHost);
  if (!parsed) {
    throw new Error(
      `Failed to parse tsconfig ${tsconfigPath}: ${diagnostics.join("; ") || "unknown error"}`,
    );
  }
  if (parsed.errors.length > 0) {
    const messages = parsed.errors.map((error) =>
      ts.flattenDiagnosticMessageText(error.messageText, "\n"),
    );
    throw new Error(`Invalid tsconfig ${tsconfigPath}:\n${messages.join("\n")}`);
  }
  return parsed.fileNames.filter((filePath) => !filePath.endsWith(".d.ts"));
}

function walkShippedBuiltinPlugins(pluginsDir) {
  const files = [];
  const entries = readdirSync(pluginsDir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    const rel = path.relative(pluginsDir, fullPath);
    const segments = rel.split(path.sep);
    if (segments.includes("node_modules") || segments.includes("test")) continue;
    if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(fullPath)) continue;
    if (fullPath.endsWith(".tsbuildinfo") || fullPath.endsWith(".d.ts")) continue;
    if (!CODE_EXTENSIONS.has(path.extname(fullPath))) continue;
    files.push(fullPath);
  }
  return files.sort();
}

function addDeclaredBinFiles(files, pkgDir, manifest) {
  if (typeof manifest.bin === "string") {
    const full = path.resolve(pkgDir, manifest.bin);
    if (existsSync(full)) files.add(full);
    return;
  }
  if (manifest.bin && typeof manifest.bin === "object") {
    for (const relBin of Object.values(manifest.bin)) {
      if (typeof relBin === "string") {
        const full = path.resolve(pkgDir, relBin);
        if (existsSync(full)) files.add(full);
      }
    }
  }
}

export function collectPackageShippedFiles(pkgName, pkgInfo, rootDir = repoRoot) {
  const files = new Set();
  const { dir, manifest } = pkgInfo;

  const tsconfigs =
    pkgName === "@getpaseo/server"
      ? ["tsconfig.server.json", "tsconfig.scripts.json"]
      : ["tsconfig.json"];

  for (const tsconfigName of tsconfigs) {
    const tsconfigPath = path.join(dir, tsconfigName);
    assert.ok(existsSync(tsconfigPath), `Expected build tsconfig ${tsconfigPath} for ${pkgName}`);
    for (const file of collectTsconfigFileNames(tsconfigPath)) {
      files.add(path.resolve(file));
    }
  }

  addDeclaredBinFiles(files, dir, manifest);

  if (pkgName === "@getpaseo/server") {
    // Non-tsc runtime JS/MJS files copied or bundled into dist/ during build:lib and build:scripts.
    for (const extraRel of [
      "scripts/mcp-stdio-socket-bridge-cli.mjs",
      "src/terminal/terminal-ts-loader.mjs",
      "src/server/agent/providers/opencode/bridge-plugin.mjs",
      "src/server/agent/providers/opencode/v2/bridge-plugin.mjs",
      "src/server/agent/providers/opencode/v2/state.mjs",
    ]) {
      const extraPath = path.resolve(dir, extraRel);
      if (existsSync(extraPath)) {
        files.add(extraPath);
      }
    }

    // Built-in plugins are copied and pre-bundled into packages/server/dist/server/builtin-plugins.
    const pluginsDir = path.join(rootDir, "plugins");
    if (existsSync(pluginsDir)) {
      for (const pluginFile of walkShippedBuiltinPlugins(pluginsDir)) {
        files.add(path.resolve(pluginFile));
      }
    }
  }

  return [...files].sort();
}

/**
 * Collect every shipped code file and declared bin entrypoint inside an
 * unpacked npm tarball directory so post-build checks cover all files that
 * actually reach users (including copied scripts and built-in plugins).
 */
export function collectUnpackedTarballFiles(pkgDir, manifest) {
  const files = new Set();
  addDeclaredBinFiles(files, pkgDir, manifest);

  const entries = readdirSync(pkgDir, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(entry.parentPath, entry.name);
    const rel = toPosix(path.relative(pkgDir, fullPath));
    const segments = rel.split("/");
    if (segments.includes("node_modules") || segments.includes("web-ui")) continue;
    if (/\.d\.[cm]?ts$/.test(rel)) continue;
    if (!CODE_EXTENSIONS.has(path.extname(fullPath).toLowerCase())) continue;
    files.add(path.resolve(fullPath));
  }

  return [...files].sort();
}

function scriptKindForFile(filePath) {
  switch (path.extname(filePath).toLowerCase()) {
    case ".ts":
    case ".mts":
    case ".cts":
      return ts.ScriptKind.TS;
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".js":
    case ".mjs":
    case ".cjs":
    case "":
    default:
      return ts.ScriptKind.JS;
  }
}

function isCreateRequireCall(expr) {
  if (!ts.isCallExpression(expr)) return false;
  if (ts.isIdentifier(expr.expression) && expr.expression.text === "createRequire") return true;
  return (
    ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === "createRequire"
  );
}

function isResolveMethodCall(expr) {
  return (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    expr.expression.name.text === "resolve"
  );
}

function isPackageJsonJoinCall(expr) {
  if (!ts.isCallExpression(expr)) return false;
  const callee = expr.expression;
  const isJoin =
    (ts.isIdentifier(callee) && callee.text === "join") ||
    (ts.isPropertyAccessExpression(callee) && callee.name.text === "join");
  if (!isJoin || expr.arguments.length < 2) return false;
  const lastArg = expr.arguments.at(-1);
  return ts.isStringLiteral(lastArg) && lastArg.text === "package.json";
}

function containsLocalModuleAnchor(node) {
  if (!node) return false;
  if (ts.isIdentifier(node) && node.text === "__filename") return true;
  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "url" &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword
  ) {
    return true;
  }
  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && containsLocalModuleAnchor(child)) found = true;
  });
  return found;
}

/**
 * A createRequire(anchor) resolver is only treated as externally anchored
 * (exempt from this package's own dependency rules) when its anchor is provably
 * derived from a resolved dependency or another package's manifest — never when
 * it falls back to import.meta.url / __filename or an arbitrary expression.
 */
function isDependencyAnchoredExpression(anchor, resolvedAnchorVars) {
  if (!anchor || containsLocalModuleAnchor(anchor)) return false;
  if (ts.isParenthesizedExpression(anchor)) {
    return isDependencyAnchoredExpression(anchor.expression, resolvedAnchorVars);
  }
  if (isResolveMethodCall(anchor)) return true;
  if (ts.isIdentifier(anchor) && resolvedAnchorVars.has(anchor.text)) return true;
  if (isPackageJsonJoinCall(anchor)) return true;
  return false;
}

function staticStringValue(node, stringConsts) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isIdentifier(node) && stringConsts.has(node.text)) {
    return stringConsts.get(node.text);
  }
  if (ts.isParenthesizedExpression(node)) {
    return staticStringValue(node.expression, stringConsts);
  }
  return null;
}

function isImportMetaResolve(expr) {
  return (
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === "resolve" &&
    ts.isMetaProperty(expr.expression) &&
    expr.expression.keywordToken === ts.SyntaxKind.ImportKeyword
  );
}

function findCreateRequireInitializerInBlock(block, name) {
  for (const stmt of block.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) {
        if (isCreateRequireCall(decl.initializer)) {
          return decl.initializer;
        }
      }
    }
  }
  return null;
}

function isExternallyAnchoredInScope(identNode, resolvedAnchorVars) {
  const name = identNode.text;
  for (let current = identNode.parent; current; current = current.parent) {
    if (!ts.isBlock(current) && !ts.isSourceFile(current)) continue;
    const initializer = findCreateRequireInitializerInBlock(current, name);
    if (initializer) {
      return isDependencyAnchoredExpression(initializer.arguments[0], resolvedAnchorVars);
    }
  }
  return false;
}

function hasRuntimeImportBindings(clause) {
  if (!clause) return true; // Side-effect import: `import "pkg"`
  if (clause.isTypeOnly) return false;
  if (clause.name) return true;
  const bindings = clause.namedBindings;
  if (!bindings) return false;
  if (ts.isNamespaceImport(bindings)) return true;
  return ts.isNamedImports(bindings) && bindings.elements.some((element) => !element.isTypeOnly);
}

function hasRuntimeExportBindings(clause) {
  if (!clause || ts.isNamespaceExport(clause)) return true;
  return ts.isNamedExports(clause) && clause.elements.some((element) => !element.isTypeOnly);
}

function extractModuleDeclarationSpecifier(node) {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    return hasRuntimeImportBindings(node.importClause)
      ? { specifier: node.moduleSpecifier.text, kind: "import" }
      : null;
  }
  if (
    ts.isExportDeclaration(node) &&
    node.moduleSpecifier &&
    ts.isStringLiteral(node.moduleSpecifier) &&
    !node.isTypeOnly
  ) {
    return hasRuntimeExportBindings(node.exportClause)
      ? { specifier: node.moduleSpecifier.text, kind: "export-from" }
      : null;
  }
  if (
    ts.isImportEqualsDeclaration(node) &&
    !node.isTypeOnly &&
    ts.isExternalModuleReference(node.moduleReference) &&
    ts.isStringLiteral(node.moduleReference.expression)
  ) {
    return { specifier: node.moduleReference.expression.text, kind: "import-equals" };
  }
  return null;
}

function isUnanchoredDynamicPackageTemplate(arg0) {
  if (!arg0 || !ts.isTemplateExpression(arg0)) return false;
  const headText = arg0.head.text;
  return !headText.startsWith(".") && !headText.startsWith("/") && !headText.startsWith("file:");
}

function collectFileBindings(sourceFile) {
  const stringConsts = new Map();
  const resolvedAnchorVars = new Set();
  const requireBindings = new Set(["require"]);

  function scan(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const parentList = node.parent;
      const isConst =
        ts.isVariableDeclarationList(parentList) && (parentList.flags & ts.NodeFlags.Const) !== 0;

      if (
        isConst &&
        (ts.isStringLiteral(node.initializer) ||
          ts.isNoSubstitutionTemplateLiteral(node.initializer))
      ) {
        stringConsts.set(node.name.text, node.initializer.text);
      }
      if (isResolveMethodCall(node.initializer)) {
        resolvedAnchorVars.add(node.name.text);
      }
      if (isCreateRequireCall(node.initializer)) {
        requireBindings.add(node.name.text);
      }
    }
    ts.forEachChild(node, scan);
  }
  scan(sourceFile);

  return { stringConsts, resolvedAnchorVars, requireBindings };
}

/**
 * Extract all runtime module specifiers and unanchored dynamic package
 * resolutions from a TypeScript or JavaScript source file.
 */
export function extractRuntimeSpecifiers(filePath, sourceText) {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindForFile(filePath),
  );
  const { stringConsts, resolvedAnchorVars, requireBindings } = collectFileBindings(sourceFile);

  const specifiers = [];
  const dynamicResolveIssues = [];

  function lineOf(node) {
    return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  }

  function isEffectiveLocalRequire(expr) {
    if (!ts.isIdentifier(expr) || !requireBindings.has(expr.text)) return false;
    return !isExternallyAnchoredInScope(expr, resolvedAnchorVars);
  }

  function isLocalResolveExpression(expr) {
    return (
      isImportMetaResolve(expr) ||
      (ts.isPropertyAccessExpression(expr) &&
        expr.name.text === "resolve" &&
        isEffectiveLocalRequire(expr.expression))
    );
  }

  function visitCallExpression(node) {
    const arg0 = node.arguments[0];
    if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const value = staticStringValue(arg0, stringConsts);
      if (value !== null) {
        specifiers.push({ specifier: value, line: lineOf(node), kind: "dynamic-import" });
      }
      return;
    }
    if (isEffectiveLocalRequire(node.expression)) {
      const value = staticStringValue(arg0, stringConsts);
      if (value !== null) {
        specifiers.push({ specifier: value, line: lineOf(node), kind: "require" });
      }
      return;
    }
    if (isLocalResolveExpression(node.expression)) {
      const value = staticStringValue(arg0, stringConsts);
      if (value !== null) {
        specifiers.push({ specifier: value, line: lineOf(node), kind: "require.resolve" });
      } else if (isUnanchoredDynamicPackageTemplate(arg0)) {
        dynamicResolveIssues.push({ line: lineOf(node), text: node.getText(sourceFile) });
      }
    }
  }

  function visit(node) {
    const declSpec = extractModuleDeclarationSpecifier(node);
    if (declSpec) {
      specifiers.push({ specifier: declSpec.specifier, line: lineOf(node), kind: declSpec.kind });
    } else if (ts.isCallExpression(node)) {
      visitCallExpression(node);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { specifiers, dynamicResolveIssues };
}

/**
 * Split a bare module specifier into `{ packageName, subpath }`, or return null
 * for relative paths, absolute paths, URLs, and Node.js built-ins.
 */
export function parsePackageSpecifier(specifier) {
  if (
    !specifier ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("file:") ||
    specifier.startsWith("data:") ||
    specifier.startsWith("http:") ||
    specifier.startsWith("https:") ||
    specifier.startsWith("#")
  ) {
    return null;
  }
  if (isBuiltin(specifier)) {
    return null;
  }

  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    if (parts.length < 2) return null;
    const packageName = `${parts[0]}/${parts[1]}`;
    const rest = parts.slice(2).join("/");
    return { packageName, subpath: rest ? `./${rest}` : "." };
  }

  const slashIndex = specifier.indexOf("/");
  if (slashIndex === -1) {
    return { packageName: specifier, subpath: "." };
  }
  return {
    packageName: specifier.slice(0, slashIndex),
    subpath: `./${specifier.slice(slashIndex + 1)}`,
  };
}

/**
 * Check whether `subpath` (e.g. `"."` or `"./server/provider"`) is exported by
 * `manifest.exports`. Follows Node's subpath export matching for exact keys and
 * single-`*` pattern keys (e.g. `"./*"`).
 */
export function matchesPackageExport(manifest, subpath) {
  const exportsField = manifest.exports;
  if (exportsField === undefined) {
    return true;
  }
  if (typeof exportsField === "string") {
    return subpath === ".";
  }
  if (typeof exportsField !== "object" || exportsField === null) {
    return false;
  }
  const keys = Object.keys(exportsField);
  const isSubpathMap = keys.some((key) => key.startsWith("."));
  if (!isSubpathMap) {
    return subpath === ".";
  }

  if (Object.hasOwn(exportsField, subpath)) {
    return exportsField[subpath] !== null;
  }

  for (const key of keys) {
    if (exportsField[key] === null) continue;
    const starIndex = key.indexOf("*");
    if (starIndex === -1) continue;
    const prefix = key.slice(0, starIndex);
    const suffix = key.slice(starIndex + 1);
    if (
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix) &&
      subpath.length >= prefix.length + suffix.length
    ) {
      return true;
    }
  }
  return false;
}

function declaredRuntimeDeps(manifest) {
  return new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ]);
}

function matchesException(entry, pkgName, relFile, dependency) {
  if (entry.packageName !== pkgName || entry.dependency !== dependency) return false;
  if (entry.file !== undefined) return entry.file === relFile;
  if (entry.filePattern !== undefined) return entry.filePattern.test(relFile);
  return false;
}

function auditPackageFile({
  pkg,
  filePath,
  baseDir,
  byName,
  allowedDeps,
  exceptions,
  usedExceptions,
}) {
  const violations = [];
  const relFile = toPosix(path.relative(baseDir, filePath));
  const sourceText = readFileSync(filePath, "utf8");
  const { specifiers, dynamicResolveIssues } = extractRuntimeSpecifiers(filePath, sourceText);

  for (const issue of dynamicResolveIssues) {
    violations.push(
      `${pkg.name}: ${relFile}:${issue.line} calls package-local ${issue.text}. ` +
        `Anchor createRequire() on a declared dependency (e.g. createRequire(require.resolve("<dep>/package.json"))) so pnpm/PnP can resolve nested packages.`,
    );
  }

  for (const { specifier, line, kind } of specifiers) {
    const parsed = parsePackageSpecifier(specifier);
    if (!parsed) continue;
    const { packageName, subpath } = parsed;

    const targetPkg = byName.get(packageName);
    if (targetPkg && !matchesPackageExport(targetPkg.manifest, subpath)) {
      violations.push(
        `${pkg.name}: ${relFile}:${line} (${kind}) imports "${specifier}", but subpath "${subpath}" is not exported by ${packageName}.`,
      );
    }

    if (packageName === pkg.name || allowedDeps.has(packageName)) continue;

    const exception = exceptions.find((entry) =>
      matchesException(entry, pkg.name, relFile, packageName),
    );
    if (exception) {
      usedExceptions.add(exception);
      if (exception.guardPattern && !exception.guardPattern.test(sourceText)) {
        violations.push(
          `${pkg.name}: ${relFile}:${line} matched dev-only exception for "${packageName}", ` +
            `but the required guard (${exception.guardPattern}) is no longer present.`,
        );
      }
      continue;
    }

    const inDevDeps = Boolean(pkg.manifest.devDependencies?.[packageName]);
    violations.push(
      `${pkg.name}: ${relFile}:${line} (${kind}) imports "${specifier}", ` +
        `but "${packageName}" is ${inDevDeps ? "only in devDependencies" : "not declared in dependencies/optionalDependencies/peerDependencies"} of ${pkg.relDir}/package.json.`,
    );
  }

  return violations;
}

function auditRequiredPeerDependencies(pkg, byName, allowedDeps) {
  const violations = [];
  const directDeps = [
    ...Object.keys(pkg.manifest.dependencies ?? {}),
    ...Object.keys(pkg.manifest.optionalDependencies ?? {}),
  ];
  for (const depName of directDeps) {
    const targetPkg = byName.get(depName);
    if (!targetPkg) continue;
    const peers = targetPkg.manifest.peerDependencies ?? {};
    const peerMeta = targetPkg.manifest.peerDependenciesMeta ?? {};
    for (const peerName of Object.keys(peers)) {
      if (peerMeta[peerName]?.optional === true) continue;
      if (!allowedDeps.has(peerName) && peerName !== pkg.name) {
        violations.push(
          `${pkg.name}: depends on ${depName}, which declares non-optional peerDependency "${peerName}", ` +
            `but ${pkg.relDir}/package.json does not declare "${peerName}" (mark it optional in ${targetPkg.relDir}/package.json peerDependenciesMeta or declare it in ${pkg.name}).`,
        );
      }
    }
  }
  return violations;
}

/**
 * Audit a set of published packages for phantom dependencies, invalid internal
 * subpath exports, unanchored dynamic resolves, and unsatisfied non-optional
 * peer dependencies between published packages.
 */
export function auditPublishedPackages({
  packages,
  rootDir = repoRoot,
  exceptions = DEV_ONLY_EXCEPTIONS,
}) {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const violations = [];
  const usedExceptions = new Set();

  for (const pkg of packages) {
    const allowedDeps = declaredRuntimeDeps(pkg.manifest);
    const baseDir = pkg.relativeBaseDir ?? rootDir;
    for (const filePath of pkg.files) {
      violations.push(
        ...auditPackageFile({
          pkg,
          filePath,
          baseDir,
          byName,
          allowedDeps,
          exceptions,
          usedExceptions,
        }),
      );
    }
    violations.push(...auditRequiredPeerDependencies(pkg, byName, allowedDeps));
  }

  for (const exception of exceptions) {
    if (byName.has(exception.packageName) && !usedExceptions.has(exception)) {
      violations.push(
        `Stale exception for ${exception.packageName} (${exception.file ?? exception.filePattern} -> ${exception.dependency}): remove it.`,
      );
    }
  }

  return violations;
}
