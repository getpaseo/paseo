const fs = require("node:fs");
const path = require("node:path");
const parser = require("@babel/parser");
const t = require("@babel/types");

const IMPORTED_STYLE_PATTERN = /(?:Styles|Stylesheet)$|^syntaxTokenStyle/;
const HOOK_CALL_PATTERN = /^use[A-Z0-9]/;
const COMPONENT_OR_HOOK_NAME = /^[A-Z]|^use[A-Z0-9]/;
const RESOLVE_EXTENSIONS = [
  ".gpui.tsx",
  ".gpui.ts",
  ".gpui.jsx",
  ".gpui.js",
  ".native.tsx",
  ".native.ts",
  ".native.jsx",
  ".native.js",
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
];

const moduleExportCache = new Map();

function isLocalImport(source) {
  return source.startsWith("./") || source.startsWith("../") || source.startsWith("@/");
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveCandidateFile(basePath) {
  if (isFile(basePath)) return basePath;
  for (const ext of RESOLVE_EXTENSIONS) {
    if (isFile(`${basePath}${ext}`)) return `${basePath}${ext}`;
  }
  for (const ext of RESOLVE_EXTENSIONS) {
    const indexPath = path.join(basePath, `index${ext}`);
    if (isFile(indexPath)) return indexPath;
  }
  return null;
}

function resolveLocalModulePath(source, currentFile, appRoot) {
  let rawTarget = null;
  if (source.startsWith("@/")) {
    rawTarget = path.join(appRoot, source.slice(2));
  } else if (source.startsWith("./") || source.startsWith("../")) {
    rawTarget = path.resolve(path.dirname(currentFile), source);
  }
  if (!rawTarget) return null;

  const direct = resolveCandidateFile(rawTarget);
  if (direct) return direct;

  const stripped = rawTarget.replace(/\.(?:[cm]?js|jsx)$/, "");
  return stripped !== rawTarget ? resolveCandidateFile(stripped) : null;
}

function isTypeOrParenWrapper(node) {
  return (
    t.isTSAsExpression(node) ||
    t.isTSTypeAssertion(node) ||
    t.isTSSatisfiesExpression(node) ||
    t.isTSNonNullExpression(node) ||
    t.isTypeCastExpression(node) ||
    t.isParenthesizedExpression(node)
  );
}

function unwrapExpressionNode(node) {
  let cur = node;
  while (cur && isTypeOrParenWrapper(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function unwrapExpressionPath(exprPath) {
  let cur = exprPath;
  while (cur && cur.node && isTypeOrParenWrapper(cur.node)) {
    cur = cur.get("expression");
  }
  return cur;
}

function isStyleSheetCreateNode(node, styleSheetLocalNames) {
  const unwrapped = unwrapExpressionNode(node);
  if (!t.isCallExpression(unwrapped)) return false;
  const { callee } = unwrapped;
  return (
    t.isMemberExpression(callee) &&
    t.isIdentifier(callee.object) &&
    styleSheetLocalNames.has(callee.object.name) &&
    t.isIdentifier(callee.property, { name: "create" })
  );
}

function nodeReferencesAny(node, names) {
  if (!node || names.size === 0) return false;
  let found = false;
  t.traverseFast(node, (child) => {
    if (found) return;
    if (t.isIdentifier(child) && names.has(child.name)) {
      found = true;
    }
  });
  return found;
}

function nodeContainsJsxOrHook(node) {
  if (!node) return false;
  let found = false;
  t.traverseFast(node, (child) => {
    if (found) return;
    if (t.isJSXElement(child) || t.isJSXFragment(child)) {
      found = true;
      return;
    }
    if (t.isCallExpression(child) && isHookOrComponentCall(child.callee)) {
      found = true;
    }
  });
  return found;
}

function isLowercaseHelperName(name) {
  return Boolean(name) && !COMPONENT_OR_HOOK_NAME.test(name);
}

function classifyAstVariable(declarator, styleSheetLocalNames, localStyleBindings) {
  if (!t.isIdentifier(declarator.id) || !declarator.init) return null;
  const name = declarator.id.name;
  if (localStyleBindings.has(name)) return null;

  const init = unwrapExpressionNode(declarator.init);
  if (isStyleSheetCreateNode(init, styleSheetLocalNames)) {
    return { name, kind: "sheet" };
  }
  if (t.isIdentifier(init) && localStyleBindings.has(init.name)) {
    return { name, kind: localStyleBindings.get(init.name) };
  }
  if (!isLowercaseHelperName(name) || !nodeReferencesAny(init, localStyleBindings)) {
    return null;
  }
  if (t.isArrowFunctionExpression(init) || t.isFunctionExpression(init)) {
    return nodeContainsJsxOrHook(init) ? null : { name, kind: "helper" };
  }
  return nodeContainsJsxOrHook(init) ? null : { name, kind: "saved" };
}

function applyStatementStyleBindings(stmt, styleSheetLocalNames, localStyleBindings) {
  const declNode = t.isExportNamedDeclaration(stmt) ? stmt.declaration : stmt;
  if (!declNode) return false;

  let added = false;
  if (t.isVariableDeclaration(declNode)) {
    for (const declarator of declNode.declarations) {
      const match = classifyAstVariable(declarator, styleSheetLocalNames, localStyleBindings);
      if (match) {
        localStyleBindings.set(match.name, match.kind);
        added = true;
      }
    }
    return added;
  }

  if (t.isFunctionDeclaration(declNode)) {
    const name = declNode.id?.name;
    if (
      isLowercaseHelperName(name) &&
      !localStyleBindings.has(name) &&
      !nodeContainsJsxOrHook(declNode.body) &&
      nodeReferencesAny(declNode.body, localStyleBindings)
    ) {
      localStyleBindings.set(name, "helper");
      return true;
    }
  }
  return false;
}

function collectAstDeclarationStyles(body, styleSheetLocalNames, localStyleBindings) {
  let changed = true;
  while (changed) {
    changed = false;
    for (const stmt of body) {
      if (applyStatementStyleBindings(stmt, styleSheetLocalNames, localStyleBindings)) {
        changed = true;
      }
    }
  }
}

function addExportedReExports(stmt, filePath, appRoot, visited, depsOut, exportedKinds) {
  const source = stmt.source?.value;
  if (!source || !isLocalImport(source)) return;
  const resolved = resolveLocalModulePath(source, filePath, appRoot);
  if (!resolved) return;
  const targetExports = collectFileUnistylesExports(resolved, appRoot, visited, depsOut);
  if (t.isExportAllDeclaration(stmt)) {
    for (const [name, kind] of targetExports) exportedKinds.set(name, kind);
    return;
  }
  for (const spec of stmt.specifiers) {
    if (!t.isExportSpecifier(spec) || spec.exportKind === "type") continue;
    const kind = targetExports.get(spec.local.name);
    if (kind && t.isIdentifier(spec.exported)) {
      exportedKinds.set(spec.exported.name, kind);
    }
  }
}

function addNamedDeclarationExports(stmt, localStyleBindings, exportedKinds) {
  if (t.isVariableDeclaration(stmt.declaration)) {
    for (const d of stmt.declaration.declarations) {
      if (t.isIdentifier(d.id)) {
        const kind = localStyleBindings.get(d.id.name);
        if (kind) exportedKinds.set(d.id.name, kind);
      }
    }
  } else if (t.isFunctionDeclaration(stmt.declaration)) {
    const name = stmt.declaration.id?.name;
    const kind = name ? localStyleBindings.get(name) : null;
    if (name && kind) exportedKinds.set(name, kind);
  }
  for (const spec of stmt.specifiers) {
    if (!t.isExportSpecifier(spec)) continue;
    const kind = localStyleBindings.get(spec.local.name);
    if (kind && t.isIdentifier(spec.exported)) {
      exportedKinds.set(spec.exported.name, kind);
    }
  }
}

function addStatementExports(
  stmt,
  filePath,
  appRoot,
  visited,
  depsOut,
  styleSheetLocalNames,
  localStyleBindings,
  exportedKinds,
) {
  if (t.isExportAllDeclaration(stmt) || (t.isExportNamedDeclaration(stmt) && stmt.source)) {
    addExportedReExports(stmt, filePath, appRoot, visited, depsOut, exportedKinds);
    return;
  }
  if (t.isExportDefaultDeclaration(stmt)) {
    const decl = unwrapExpressionNode(stmt.declaration);
    if (isStyleSheetCreateNode(decl, styleSheetLocalNames)) {
      exportedKinds.set("default", "sheet");
    } else if (t.isIdentifier(decl) && localStyleBindings.has(decl.name)) {
      exportedKinds.set("default", localStyleBindings.get(decl.name));
    }
    return;
  }
  if (t.isExportNamedDeclaration(stmt) && stmt.exportKind !== "type") {
    addNamedDeclarationExports(stmt, localStyleBindings, exportedKinds);
  }
}

function copyMatchingSpecifiers(specifiers, targetExports, localStyleBindings) {
  for (const spec of specifiers) {
    if (spec.importKind === "type") continue;
    let importedName = null;
    if (t.isImportDefaultSpecifier(spec)) {
      importedName = "default";
    } else if (t.isImportSpecifier(spec) && t.isIdentifier(spec.imported)) {
      importedName = spec.imported.name;
    }
    if (!importedName) continue;
    const kind = targetExports.get(importedName);
    if (kind) localStyleBindings.set(spec.local.name, kind);
  }
}

function collectAstImports(
  body,
  filePath,
  appRoot,
  visited,
  depsOut,
  styleSheetLocalNames,
  localStyleBindings,
) {
  for (const stmt of body) {
    if (!t.isImportDeclaration(stmt) || stmt.importKind === "type") continue;
    const source = stmt.source.value;
    if (source === "react-native-unistyles") {
      addValueImportSpecifiers(stmt.specifiers, (n) => n === "StyleSheet", styleSheetLocalNames);
      continue;
    }
    if (!isLocalImport(source)) continue;
    const target = resolveLocalModulePath(source, filePath, appRoot);
    if (!target) continue;
    copyMatchingSpecifiers(
      stmt.specifiers,
      collectFileUnistylesExports(target, appRoot, visited, depsOut),
      localStyleBindings,
    );
  }
}

function getMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return -1;
  }
}

function isCacheEntryFresh(entry) {
  for (const [depPath, depMtime] of entry.deps) {
    if (getMtimeMs(depPath) !== depMtime) return false;
  }
  return true;
}

function mergeDeps(targetMap, sourceMap) {
  if (!targetMap) return;
  for (const [k, v] of sourceMap) targetMap.set(k, v);
}

function collectFileUnistylesExports(filePath, appRoot, visited = new Set(), parentDeps = null) {
  const mtimeMs = getMtimeMs(filePath);
  if (mtimeMs < 0) return new Map();

  const cached = moduleExportCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && isCacheEntryFresh(cached)) {
    mergeDeps(parentDeps, cached.deps);
    return cached.exports;
  }
  if (visited.has(filePath)) return new Map();
  visited.add(filePath);

  const ownDeps = new Map([[filePath, mtimeMs]]);
  const code = fs.readFileSync(filePath, "utf8");
  if (!code.includes("StyleSheet") && !/\bfrom\s+["'](?:\.|@\/)/.test(code)) {
    const empty = new Map();
    moduleExportCache.set(filePath, { mtimeMs, deps: ownDeps, exports: empty });
    mergeDeps(parentDeps, ownDeps);
    return empty;
  }

  const ast = parser.parse(code, { sourceType: "module", plugins: ["typescript", "jsx"] });
  const styleSheetLocalNames = new Set();
  const localStyleBindings = new Map();
  const exportedKinds = new Map();

  collectAstImports(
    ast.program.body,
    filePath,
    appRoot,
    visited,
    ownDeps,
    styleSheetLocalNames,
    localStyleBindings,
  );
  collectAstDeclarationStyles(ast.program.body, styleSheetLocalNames, localStyleBindings);
  for (const stmt of ast.program.body) {
    addStatementExports(
      stmt,
      filePath,
      appRoot,
      visited,
      ownDeps,
      styleSheetLocalNames,
      localStyleBindings,
      exportedKinds,
    );
  }

  moduleExportCache.set(filePath, { mtimeMs, deps: ownDeps, exports: exportedKinds });
  mergeDeps(parentDeps, ownDeps);
  return exportedKinds;
}

function isHookOrComponentCall(callee) {
  if (t.isIdentifier(callee)) {
    return callee.name === "memo" || callee.name === "forwardRef";
  }
  if (
    t.isMemberExpression(callee) &&
    t.isIdentifier(callee.object, { name: "React" }) &&
    t.isIdentifier(callee.property)
  ) {
    return callee.property.name === "memo" || callee.property.name === "forwardRef";
  }
  return false;
}

function unwrapReactComponentCall(exprPath) {
  let current = unwrapExpressionPath(exprPath);
  let wrapped = false;
  while (current && current.isCallExpression()) {
    if (!isHookOrComponentCall(current.node.callee)) break;
    const arg0 = current.get("arguments.0");
    if (!arg0 || Array.isArray(arg0)) break;
    wrapped = true;
    current = unwrapExpressionPath(arg0);
  }
  if (current && (current.isArrowFunctionExpression() || current.isFunctionExpression())) {
    return { fnPath: current, wrapped };
  }
  return null;
}

function isMemoOrCallbackCall(callee) {
  if (t.isIdentifier(callee)) {
    return callee.name === "useMemo" || callee.name === "useCallback";
  }
  if (
    t.isMemberExpression(callee) &&
    t.isIdentifier(callee.object, { name: "React" }) &&
    t.isIdentifier(callee.property)
  ) {
    return callee.property.name === "useMemo" || callee.property.name === "useCallback";
  }
  return false;
}

function isStyleSheetCreateCall(initPath, styleSheetLocalNames) {
  return isStyleSheetCreateNode(initPath.node, styleSheetLocalNames);
}

function containsReactRenderOrHook(fnPath) {
  let found = false;
  fnPath.traverse({
    JSXElement(inner) {
      found = true;
      inner.stop();
    },
    JSXFragment(inner) {
      found = true;
      inner.stop();
    },
    CallExpression(inner) {
      const { callee } = inner.node;
      if (t.isIdentifier(callee) && HOOK_CALL_PATTERN.test(callee.name)) {
        found = true;
        inner.stop();
        return;
      }
      if (
        t.isMemberExpression(callee) &&
        t.isIdentifier(callee.object, { name: "React" }) &&
        t.isIdentifier(callee.property) &&
        (callee.property.name === "createElement" || HOOK_CALL_PATTERN.test(callee.property.name))
      ) {
        found = true;
        inner.stop();
      }
    },
  });
  return found;
}

function collectReferencedNames(targetPath, candidateNames, programScope) {
  const used = new Set();
  for (const name of candidateNames) {
    const binding = programScope.getBinding(name);
    if (!binding || targetPath.scope.getBinding(name) !== binding) continue;
    for (const refPath of binding.referencePaths) {
      if (refPath.node === targetPath.node || refPath.isDescendant(targetPath)) {
        used.add(name);
        break;
      }
    }
  }
  return used;
}

function resolveAppSourceContext(state) {
  const rootOpt = state.opts?.root;
  if (!rootOpt || !state.filename) return null;
  const appRoot = path.isAbsolute(rootOpt)
    ? path.resolve(rootOpt)
    : path.resolve(state.file.opts.root, rootOpt);
  const resolvedFile = path.resolve(state.filename);
  if (
    resolvedFile.includes(`${path.sep}node_modules${path.sep}`) ||
    !resolvedFile.startsWith(`${appRoot}${path.sep}`)
  ) {
    return null;
  }
  return { appRoot, resolvedFile };
}

function addValueImportSpecifiers(specifiers, filterFn, targetSet) {
  for (const spec of specifiers) {
    if (!t.isImportSpecifier(spec) || spec.importKind === "type") continue;
    if (t.isIdentifier(spec.imported) && filterFn(spec.imported.name)) {
      targetSet.add(spec.local.name);
    }
  }
}

function recordResolvedImportKinds(specifiers, exportedKinds, styleBindings, derivedStyleBindings) {
  for (const spec of specifiers) {
    if (spec.importKind === "type") continue;
    let kind = null;
    if (t.isImportDefaultSpecifier(spec)) {
      kind = exportedKinds.get("default") ?? null;
    } else if (t.isImportSpecifier(spec) && t.isIdentifier(spec.imported)) {
      kind = exportedKinds.get(spec.imported.name) ?? null;
    }
    if (!kind) continue;
    styleBindings.add(spec.local.name);
    if (kind !== "sheet") derivedStyleBindings.add(spec.local.name);
  }
}

function collectProgramImports(programPath, currentFile, appRoot) {
  const styleSheetLocalNames = new Set();
  const styleBindings = new Set();
  const derivedStyleBindings = new Set();
  let existingUnistylesImport = null;

  for (const stmtPath of programPath.get("body")) {
    if (!stmtPath.isImportDeclaration() || stmtPath.node.importKind === "type") continue;
    const source = stmtPath.node.source.value;
    if (source === "react-native-unistyles") {
      existingUnistylesImport = stmtPath;
      addValueImportSpecifiers(
        stmtPath.node.specifiers,
        (name) => name === "StyleSheet",
        styleSheetLocalNames,
      );
    } else if (isLocalImport(source)) {
      const resolvedTarget = resolveLocalModulePath(source, currentFile, appRoot);
      if (resolvedTarget) {
        const exportedKinds = collectFileUnistylesExports(resolvedTarget, appRoot);
        recordResolvedImportKinds(
          stmtPath.node.specifiers,
          exportedKinds,
          styleBindings,
          derivedStyleBindings,
        );
      } else {
        addValueImportSpecifiers(
          stmtPath.node.specifiers,
          (name) => IMPORTED_STYLE_PATTERN.test(name),
          styleBindings,
        );
      }
    }
  }

  return { existingUnistylesImport, styleSheetLocalNames, styleBindings, derivedStyleBindings };
}

function classifyNamedFunction(name, fnPath, localHelpers, candidateTargets) {
  if (!name) return;
  if (!COMPONENT_OR_HOOK_NAME.test(name)) {
    localHelpers.set(name, fnPath);
    return;
  }
  if (HOOK_CALL_PATTERN.test(name) || containsReactRenderOrHook(fnPath)) {
    candidateTargets.push({ fnPath, name });
  }
}

function inspectVariableDeclaration(
  varDeclPath,
  styleSheetLocalNames,
  styleBindings,
  derivedStyleBindings,
  localHelpers,
  candidateTargets,
) {
  for (const declPath of varDeclPath.get("declarations")) {
    const id = declPath.node.id;
    const initPath = declPath.get("init");
    if (!t.isIdentifier(id) || !initPath || !initPath.node) continue;

    if (isStyleSheetCreateCall(initPath, styleSheetLocalNames)) {
      styleBindings.add(id.name);
      continue;
    }

    const unwrapped = unwrapReactComponentCall(initPath);
    if (!unwrapped) {
      if (
        isLowercaseHelperName(id.name) &&
        !nodeContainsJsxOrHook(initPath.node) &&
        nodeReferencesAny(initPath.node, styleBindings)
      ) {
        styleBindings.add(id.name);
        derivedStyleBindings.add(id.name);
      }
      continue;
    }

    if (COMPONENT_OR_HOOK_NAME.test(id.name)) {
      const isHook = HOOK_CALL_PATTERN.test(id.name);
      if (unwrapped.wrapped || isHook || containsReactRenderOrHook(unwrapped.fnPath)) {
        candidateTargets.push({ fnPath: unwrapped.fnPath, name: id.name });
      }
    } else if (!unwrapped.wrapped) {
      localHelpers.set(id.name, unwrapped.fnPath);
    }
  }
}

function collectProgramTargets(
  programPath,
  styleSheetLocalNames,
  styleBindings,
  derivedStyleBindings,
) {
  const localHelpers = new Map();
  const candidateTargets = [];

  for (const stmtPath of programPath.get("body")) {
    if (stmtPath.isFunctionDeclaration()) {
      classifyNamedFunction(stmtPath.node.id?.name, stmtPath, localHelpers, candidateTargets);
    } else if (stmtPath.isVariableDeclaration()) {
      inspectVariableDeclaration(
        stmtPath,
        styleSheetLocalNames,
        styleBindings,
        derivedStyleBindings,
        localHelpers,
        candidateTargets,
      );
    } else if (stmtPath.isExportNamedDeclaration()) {
      const decl = stmtPath.get("declaration");
      if (decl.isFunctionDeclaration()) {
        classifyNamedFunction(decl.node.id?.name, decl, localHelpers, candidateTargets);
      } else if (decl.isVariableDeclaration()) {
        inspectVariableDeclaration(
          decl,
          styleSheetLocalNames,
          styleBindings,
          derivedStyleBindings,
          localHelpers,
          candidateTargets,
        );
      }
    } else if (stmtPath.isExportDefaultDeclaration()) {
      const decl = stmtPath.get("declaration");
      if (decl.isFunctionDeclaration()) {
        const name = decl.node.id?.name ?? null;
        const isHook = Boolean(name && HOOK_CALL_PATTERN.test(name));
        if (isHook || containsReactRenderOrHook(decl)) {
          candidateTargets.push({ fnPath: decl, name });
        }
      } else {
        const unwrapped = unwrapReactComponentCall(decl);
        if (unwrapped && (unwrapped.wrapped || containsReactRenderOrHook(unwrapped.fnPath))) {
          candidateTargets.push({ fnPath: unwrapped.fnPath, name: null });
        }
      }
    }
  }

  return { localHelpers, candidateTargets };
}

function addMissingItems(targetSet, sourceSet) {
  let added = false;
  for (const item of sourceSet) {
    if (!targetSet.has(item)) {
      targetSet.add(item);
      added = true;
    }
  }
  return added;
}

function buildHelperStyleDeps(localHelpers, styleBindings, programScope) {
  const helperStyleDeps = new Map();
  const helperNames = new Set(localHelpers.keys());
  const helperCallEdges = new Map();

  for (const [helperName, helperPath] of localHelpers) {
    helperStyleDeps.set(
      helperName,
      collectReferencedNames(helperPath, styleBindings, programScope),
    );
    helperCallEdges.set(helperName, collectReferencedNames(helperPath, helperNames, programScope));
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [helperName, callees] of helperCallEdges) {
      const deps = helperStyleDeps.get(helperName);
      for (const callee of callees) {
        const calleeDeps = helperStyleDeps.get(callee);
        if (calleeDeps && addMissingItems(deps, calleeDeps)) {
          changed = true;
        }
      }
    }
  }

  return { helperNames, helperStyleDeps };
}

function resolveDerivedReferencesInFn(fnPath, derivedStyleBindings, programPath) {
  const referenced = collectReferencedNames(fnPath, derivedStyleBindings, programPath.scope);
  if (referenced.size === 0) return null;

  const tracked = new Set(referenced);
  fnPath.traverse({
    VariableDeclarator(varPath) {
      if (t.isIdentifier(varPath.node.id) && varPath.node.init) {
        if (nodeReferencesAny(varPath.node.init, tracked)) {
          tracked.add(varPath.node.id.name);
        }
      }
    },
  });
  return tracked;
}

function wrapDerivedStyleAttributes(fnPath, trackedNames, ensureResolveImport) {
  fnPath.traverse({
    JSXAttribute(attrPath) {
      if (!t.isJSXIdentifier(attrPath.node.name)) return;
      const attrName = attrPath.node.name.name;
      if (attrName !== "style" && attrName !== "contentContainerStyle") return;
      const valPath = attrPath.get("value");
      if (!valPath.isJSXExpressionContainer()) return;
      const exprPath = valPath.get("expression");
      if (!exprPath || exprPath.isJSXEmptyExpression()) return;
      if (!nodeReferencesAny(exprPath.node, trackedNames)) return;

      const resolveId = ensureResolveImport();
      if (
        exprPath.isCallExpression() &&
        t.isIdentifier(exprPath.node.callee, { name: resolveId.name })
      ) {
        return;
      }
      exprPath.replaceWith(t.callExpression(t.cloneNode(resolveId), [exprPath.node]));
    },
  });
}

function injectStyleSubscription(
  fnPath,
  useSubId,
  usedStyles,
  resolveStyleDepsForPath,
  derivedTracked,
  ensureResolveImport,
) {
  const revId = fnPath.scope.generateUidIdentifier("gpuiStyleRev");

  if (!fnPath.get("body").isBlockStatement()) {
    fnPath.get("body").replaceWith(t.blockStatement([t.returnStatement(fnPath.node.body)]));
  }

  const sortedArgs = Array.from(usedStyles)
    .sort()
    .map((name) => t.identifier(name));
  const subDecl = t.variableDeclaration("const", [
    t.variableDeclarator(revId, t.callExpression(t.cloneNode(useSubId), sortedArgs)),
  ]);
  fnPath.get("body").unshiftContainer("body", subDecl);

  fnPath.traverse({
    CallExpression(callPath) {
      if (!isMemoOrCallbackCall(callPath.node.callee)) return;
      const args = callPath.get("arguments");
      if (args.length < 2) return;
      const depsArg = unwrapExpressionPath(args[1]);
      if (!depsArg || !depsArg.isArrayExpression()) return;
      const cbArg = unwrapExpressionPath(args[0]);
      if (!cbArg || resolveStyleDepsForPath(cbArg).size === 0) return;
      const alreadyHasRev = depsArg.node.elements.some(
        (el) => t.isIdentifier(el) && el.name === revId.name,
      );
      if (!alreadyHasRev) {
        depsArg.pushContainer("elements", t.cloneNode(revId));
      }
    },
  });

  if (derivedTracked) {
    wrapDerivedStyleAttributes(fnPath, derivedTracked, ensureResolveImport);
  }
}

module.exports = function paseoGpuiUnistylesPlugin() {
  return {
    name: "paseo-gpui-unistyles",
    visitor: {
      Program: {
        enter(programPath, state) {
          const ctx = resolveAppSourceContext(state);
          if (!ctx) return;

          const {
            existingUnistylesImport,
            styleSheetLocalNames,
            styleBindings,
            derivedStyleBindings,
          } = collectProgramImports(programPath, ctx.resolvedFile, ctx.appRoot);
          const { localHelpers, candidateTargets } = collectProgramTargets(
            programPath,
            styleSheetLocalNames,
            styleBindings,
            derivedStyleBindings,
          );
          if (styleBindings.size === 0 || candidateTargets.length === 0) return;

          const { helperNames, helperStyleDeps } = buildHelperStyleDeps(
            localHelpers,
            styleBindings,
            programPath.scope,
          );

          const resolveStyleDepsForPath = (fnPath) => {
            const direct = collectReferencedNames(fnPath, styleBindings, programPath.scope);
            for (const helper of collectReferencedNames(fnPath, helperNames, programPath.scope)) {
              const deps = helperStyleDeps.get(helper);
              if (deps) addMissingItems(direct, deps);
            }
            return direct;
          };

          let unistylesImportDecl = existingUnistylesImport;
          const importIds = Object.create(null);
          const ensureUnistylesHelper = (exportName, hint) => {
            if (importIds[exportName]) return importIds[exportName];
            const id = programPath.scope.generateUidIdentifier(hint);
            const specifier = t.importSpecifier(id, t.identifier(exportName));
            if (unistylesImportDecl) {
              unistylesImportDecl.node.specifiers.push(specifier);
            } else {
              const [inserted] = programPath.unshiftContainer(
                "body",
                t.importDeclaration([specifier], t.stringLiteral("react-native-unistyles")),
              );
              unistylesImportDecl = inserted;
            }
            importIds[exportName] = id;
            return id;
          };

          const ensureSubscriptionImport = () =>
            ensureUnistylesHelper("__useStyleSubscription", "gpuiUseStyleSub");
          const ensureResolveImport = () =>
            ensureUnistylesHelper("__resolveStyle", "gpuiResolveStyle");

          for (const target of candidateTargets) {
            const usedStyles = resolveStyleDepsForPath(target.fnPath);
            if (usedStyles.size === 0) continue;
            const derivedTracked = resolveDerivedReferencesInFn(
              target.fnPath,
              derivedStyleBindings,
              programPath,
            );
            injectStyleSubscription(
              target.fnPath,
              ensureSubscriptionImport(),
              usedStyles,
              resolveStyleDepsForPath,
              derivedTracked,
              ensureResolveImport,
            );
          }
        },
      },
    },
  };
};
