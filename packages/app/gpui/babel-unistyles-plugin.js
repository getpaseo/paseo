const path = require("node:path");
const t = require("@babel/types");

const IMPORTED_STYLE_PATTERN = /(?:Styles|Stylesheet)$|^syntaxTokenStyle/;
const HOOK_CALL_PATTERN = /^use[A-Z0-9]/;
const COMPONENT_OR_HOOK_NAME = /^[A-Z]|^use[A-Z0-9]/;

function isLocalImport(source) {
  return source.startsWith("./") || source.startsWith("../") || source.startsWith("@/");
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
  let current = exprPath;
  let wrapped = false;
  while (current && current.isCallExpression()) {
    if (!isHookOrComponentCall(current.node.callee)) break;
    const arg0 = current.get("arguments.0");
    if (!arg0 || Array.isArray(arg0)) break;
    wrapped = true;
    current = arg0;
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
  if (!initPath.isCallExpression()) return false;
  const { callee } = initPath.node;
  return (
    t.isMemberExpression(callee) &&
    t.isIdentifier(callee.object) &&
    styleSheetLocalNames.has(callee.object.name) &&
    t.isIdentifier(callee.property, { name: "create" })
  );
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

function isInAppRoot(state) {
  const rootOpt = state.opts?.root;
  if (!rootOpt || !state.filename) return false;
  const appRoot = path.isAbsolute(rootOpt)
    ? path.resolve(rootOpt)
    : path.resolve(state.file.opts.root, rootOpt);
  const resolvedFile = path.resolve(state.filename);
  return (
    !resolvedFile.includes(`${path.sep}node_modules${path.sep}`) &&
    resolvedFile.startsWith(`${appRoot}${path.sep}`)
  );
}

function addValueImportSpecifiers(specifiers, filterFn, targetSet) {
  for (const spec of specifiers) {
    if (!t.isImportSpecifier(spec) || spec.importKind === "type") continue;
    if (t.isIdentifier(spec.imported) && filterFn(spec.imported.name)) {
      targetSet.add(spec.local.name);
    }
  }
}

function collectProgramImports(programPath) {
  const styleSheetLocalNames = new Set();
  const styleBindings = new Set();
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
      addValueImportSpecifiers(
        stmtPath.node.specifiers,
        (name) => IMPORTED_STYLE_PATTERN.test(name),
        styleBindings,
      );
    }
  }

  return { existingUnistylesImport, styleSheetLocalNames, styleBindings };
}

function classifyNamedFunction(name, fnPath, localHelpers, candidateTargets) {
  if (!name) return;
  if (!COMPONENT_OR_HOOK_NAME.test(name)) {
    localHelpers.set(name, fnPath);
    return;
  }
  if (HOOK_CALL_PATTERN.test(name) || containsReactRenderOrHook(fnPath)) {
    candidateTargets.push(fnPath);
  }
}

function inspectVariableDeclaration(
  varDeclPath,
  styleSheetLocalNames,
  styleBindings,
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
    if (!unwrapped) continue;

    if (COMPONENT_OR_HOOK_NAME.test(id.name)) {
      const isHook = HOOK_CALL_PATTERN.test(id.name);
      if (unwrapped.wrapped || isHook || containsReactRenderOrHook(unwrapped.fnPath)) {
        candidateTargets.push(unwrapped.fnPath);
      }
    } else if (!unwrapped.wrapped) {
      localHelpers.set(id.name, unwrapped.fnPath);
    }
  }
}

function collectProgramTargets(programPath, styleSheetLocalNames, styleBindings) {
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
          localHelpers,
          candidateTargets,
        );
      }
    } else if (stmtPath.isExportDefaultDeclaration()) {
      const decl = stmtPath.get("declaration");
      if (decl.isFunctionDeclaration()) {
        const name = decl.node.id?.name;
        const isHook = Boolean(name && HOOK_CALL_PATTERN.test(name));
        if (isHook || containsReactRenderOrHook(decl)) candidateTargets.push(decl);
      } else {
        const unwrapped = unwrapReactComponentCall(decl);
        if (unwrapped && (unwrapped.wrapped || containsReactRenderOrHook(unwrapped.fnPath))) {
          candidateTargets.push(unwrapped.fnPath);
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

function injectStyleSubscription(fnPath, useSubId, usedStyles, resolveStyleDepsForPath) {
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
      if (args.length < 2 || !args[1].isArrayExpression()) return;
      if (resolveStyleDepsForPath(args[0]).size === 0) return;
      const alreadyHasRev = args[1].node.elements.some(
        (el) => t.isIdentifier(el) && el.name === revId.name,
      );
      if (!alreadyHasRev) {
        args[1].pushContainer("elements", t.cloneNode(revId));
      }
    },
  });
}

module.exports = function paseoGpuiUnistylesPlugin() {
  return {
    name: "paseo-gpui-unistyles",
    visitor: {
      Program: {
        enter(programPath, state) {
          if (!isInAppRoot(state)) return;

          const { existingUnistylesImport, styleSheetLocalNames, styleBindings } =
            collectProgramImports(programPath);
          const { localHelpers, candidateTargets } = collectProgramTargets(
            programPath,
            styleSheetLocalNames,
            styleBindings,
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

          let subFnId = null;
          const ensureSubscriptionImport = () => {
            if (subFnId) return subFnId;
            subFnId = programPath.scope.generateUidIdentifier("gpuiUseStyleSub");
            const specifier = t.importSpecifier(subFnId, t.identifier("__useStyleSubscription"));
            if (existingUnistylesImport) {
              existingUnistylesImport.node.specifiers.push(specifier);
            } else {
              programPath.unshiftContainer(
                "body",
                t.importDeclaration([specifier], t.stringLiteral("react-native-unistyles")),
              );
            }
            return subFnId;
          };

          for (const fnPath of candidateTargets) {
            const usedStyles = resolveStyleDepsForPath(fnPath);
            if (usedStyles.size > 0) {
              injectStyleSubscription(
                fnPath,
                ensureSubscriptionImport(),
                usedStyles,
                resolveStyleDepsForPath,
              );
            }
          }
        },
      },
    },
  };
};
