// Repo-specific oxlint rules. Each rule is its own name, so its burn-down list in .oxlintrc.json
// is one override that cannot interact with the `no-restricted-imports` burn-downs.

import path from "node:path";

const PRESS_PRIMITIVE_SOURCES = new Set(["react-native", "react-native-gesture-handler"]);
const PRESS_PRIMITIVE_NAMES = new Set([
  "Pressable",
  "TouchableHighlight",
  "TouchableNativeFeedback",
  "TouchableOpacity",
  "TouchableWithoutFeedback",
]);

export const NO_RAW_PRESSABLE_MESSAGE =
  "A raw pressable has no standard press or hover feedback. Icon actions use ToolbarButton " +
  "(@/components/ui/pane-content-toolbar); rows on a menu surface use MenuItem or " +
  "ComposerTrackRow; other rows use PressHighlight (@/components/ui/press-highlight); labelled " +
  "buttons use Button. See docs/design.md §2.";

const RAW_TEXT_INPUT_NAMES = new Set(["EditingTextInput", "SheetAwareTextInput"]);
const RAW_TEXT_INPUT_SOURCE_RE = /(?:^|\/)components\/ui\/text-input(?:\/|$)/;

export const NO_RAW_TEXT_INPUT_MESSAGE =
  "A raw EditingTextInput has no form chrome, focus ring, or inner outline suppression. Use " +
  "FormTextInput (@/components/ui/form-field) for forms and textareas, or SearchField " +
  "(@/components/ui/search-field) for search inputs. See docs/forms.md and docs/design.md §2.";

const SETTINGS_STYLES_SOURCE_RE = /(?:^|\/)styles\/settings(?:\.ts)?$/;
const RAW_SETTINGS_ROW_PROPS = new Set(["row", "rowContent", "rowTitle", "rowHint"]);
const SETTINGS_SCREEN_RE = /\/packages\/app\/src\/screens\/(?:settings\/|settings-screen\.tsx$)/;
const CONTROL_GEOMETRY_SOURCE_RE = /(?:^|\/)components\/ui\/control-geometry(?:\.ts)?$/;

export const NO_RAW_SETTINGS_ROW_MESSAGE =
  "Raw settings row styles bypass adaptive wrapping and alignment rails. Use SettingsRow, " +
  "SettingsSwitch, SettingsSelect, SettingsInput, SettingsAction, or SettingsDetailRow from " +
  "@/components/settings instead.";

const noRawTextInput = {
  create(context) {
    return {
      ImportDeclaration(node) {
        if (node.importKind === "type" || !RAW_TEXT_INPUT_SOURCE_RE.test(node.source.value)) {
          return;
        }
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            context.report({ node: specifier, message: NO_RAW_TEXT_INPUT_MESSAGE });
          } else if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            RAW_TEXT_INPUT_NAMES.has(specifier.imported.name)
          ) {
            context.report({ node: specifier, message: NO_RAW_TEXT_INPUT_MESSAGE });
          }
        }
      },
    };
  },
};

const noRawPressable = {
  create(context) {
    return {
      ImportDeclaration(node) {
        if (!PRESS_PRIMITIVE_SOURCES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            PRESS_PRIMITIVE_NAMES.has(specifier.imported.name)
          ) {
            context.report({ node: specifier, message: NO_RAW_PRESSABLE_MESSAGE });
          }
        }
      },
    };
  },
};

const SYNC_IO_MODULES = new Set(["fs", "node:fs", "child_process", "node:child_process"]);
const FS_MODULES = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"]);
const ALWAYS_BANNED_TEMP_FS = new Set(["mkdtemp", "mkdtempSync", "rmdir", "rmdirSync"]);
const RECURSIVE_BANNED_TEMP_FS = new Set(["rm", "rmSync"]);
const PID_LIVENESS_FNS = new Set(["isAlive", "isProcessAlive"]);
const FALSE_EQUALITY_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual"]);

export const NO_RAW_TEMP_FS_MESSAGE =
  "Raw temp filesystem call ({{name}}) is banned in server tests because Windows cleanup requires " +
  "realpath normalization and EBUSY/ENOTEMPTY retries. Use createTempDir, createTempDirSync, " +
  "removeTempDir, or removeTempDirSync from packages/server/src/test-utils/temp-dir.ts.";

export const NO_RAW_PID_LIVENESS_ASSERT_MESSAGE =
  "Raw PID liveness exit assertions and polls fail under immediate Windows PID reuse. Use " +
  "waitForProcessExit from packages/server/src/test-utils/process-probe.ts instead.";

export const REQUIRE_POLL_TIMEOUT_MESSAGE =
  "Vitest's default expect.poll timeout is 1,000ms, which is too short for loaded Windows CI. " +
  "Pass an explicit second argument specifying { timeout } (for example, { timeout: 10_000 }).";

const API_ALLOWLIST_SCHEMA = [
  {
    type: "object",
    properties: {
      allow: {
        type: "object",
        additionalProperties: { type: "array", items: { type: "string" } },
      },
    },
    additionalProperties: false,
  },
];

const FILE_ALLOWLIST_SCHEMA = [
  {
    type: "object",
    properties: {
      allow: {
        type: "array",
        items: { type: "string" },
      },
    },
    additionalProperties: false,
  },
];

function propertyName(node) {
  return node.type === "Identifier" ? node.name : node.value;
}

function staticMemberName(memberNode) {
  if (memberNode.computed && memberNode.property.type !== "Literal") return null;
  return propertyName(memberNode.property);
}

function getServerRelativePath(context) {
  const filename = context.filename.replaceAll("\\", "/");
  return filename.split("/packages/server/src/")[1];
}

function createApiAllowlistTracker(context, label) {
  const relativeFile = getServerRelativePath(context);
  const allowed = new Set(context.options[0]?.allow?.[relativeFile] ?? []);
  const unused = new Set(allowed);
  return {
    consume(name) {
      if (!allowed.has(name)) return false;
      unused.delete(name);
      return true;
    },
    reportUnused(node) {
      for (const name of unused) {
        context.report({ node, message: `Remove the unused ${label} exception for ${name}.` });
      }
    },
  };
}

function createFileAllowlistTracker(context, label, relativeFile = getServerRelativePath(context)) {
  const isAllowed =
    relativeFile !== null &&
    relativeFile !== undefined &&
    new Set(context.options[0]?.allow ?? []).has(relativeFile);
  let used = false;
  return {
    consume() {
      if (!isAllowed) return false;
      used = true;
      return true;
    },
    reportUnused(node) {
      if (isAllowed && !used) {
        context.report({
          node,
          message: `Remove the unused ${label} exception for ${relativeFile}.`,
        });
      }
    },
  };
}

function findDefinition(node, sourceCode) {
  let scope = sourceCode.getScope(node);
  while (scope && !scope.set.has(node.name)) scope = scope.upper;
  return scope?.set.get(node.name)?.defs[0];
}

function isModuleNamespaceImport({ definition, modules, allowPromisesMember = false }) {
  if (definition?.node.type === "TSImportEqualsDeclaration") {
    return modules.has(definition.node.moduleReference.expression?.value);
  }
  if (definition?.type !== "ImportBinding") return false;
  if (!modules.has(definition.parent.source.value)) return false;
  if (definition.node.type !== "ImportSpecifier") return true;
  const imported = propertyName(definition.node.imported);
  return imported === "default" || (allowPromisesMember && imported === "promises");
}

function isVariableNamespaceAlias({
  node,
  definition,
  sourceCode,
  modules,
  seen,
  allowPromisesMember,
}) {
  if (definition?.type !== "Variable" || definition.parent.kind !== "const") return false;
  if (definition.node.id.type === "Identifier") {
    return isModuleNamespace({
      node: definition.node.init,
      sourceCode,
      modules,
      seen,
      allowPromisesMember,
    });
  }
  return (
    allowPromisesMember &&
    definition.node.id.type === "ObjectPattern" &&
    patternPropertyKeyForBinding(definition.node.id, node.name) === "promises" &&
    isModuleNamespace({
      node: definition.node.init,
      sourceCode,
      modules,
      seen,
      allowPromisesMember: false,
    })
  );
}

// Follow only immutable namespace aliases. Resolve bindings rather than spelling so a parameter
// named `fs` is not mistaken for the imported namespace.
function isModuleNamespace({
  node,
  sourceCode,
  modules,
  seen = new Set(),
  allowPromisesMember = false,
}) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type === "AwaitExpression") {
    return isModuleNamespace({
      node: node.argument,
      sourceCode,
      modules,
      seen,
      allowPromisesMember,
    });
  }
  if (node.type === "ImportExpression") return modules.has(node.source.value);
  if (node.type === "CallExpression") {
    return (
      node.callee.type === "Identifier" &&
      node.callee.name === "require" &&
      modules.has(node.arguments[0]?.value)
    );
  }
  if (
    allowPromisesMember &&
    node.type === "MemberExpression" &&
    staticMemberName(node) === "promises"
  ) {
    return isModuleNamespace({
      node: node.object,
      sourceCode,
      modules,
      seen,
      allowPromisesMember: false,
    });
  }
  if (node.type !== "Identifier") return false;
  const definition = findDefinition(node, sourceCode);
  return (
    isModuleNamespaceImport({ definition, modules, allowPromisesMember }) ||
    isVariableNamespaceAlias({
      node,
      definition,
      sourceCode,
      modules,
      seen,
      allowPromisesMember,
    })
  );
}

const noSyncIo = {
  meta: { schema: API_ALLOWLIST_SCHEMA },
  create(context) {
    const allowlist = createApiAllowlistTracker(context, "sync IO");
    function check(node, name) {
      if (typeof name !== "string" || !name.endsWith("Sync")) return;
      if (allowlist.consume(name)) return;
      context.report({
        node,
        message: `Synchronous Node IO (${name}) blocks the daemon event loop. Use an asynchronous capability at the owning module boundary.`,
      });
    }
    return {
      "Program:exit"(node) {
        allowlist.reportUnused(node);
      },
      ImportDeclaration(node) {
        if (node.importKind === "type" || !SYNC_IO_MODULES.has(node.source.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier" && specifier.importKind !== "type") {
            check(specifier, propertyName(specifier.imported));
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (node.exportKind === "type" || !SYNC_IO_MODULES.has(node.source?.value)) return;
        for (const specifier of node.specifiers) {
          if (specifier.exportKind !== "type") check(specifier, propertyName(specifier.local));
        }
      },
      MemberExpression(node) {
        if (node.computed && node.property.type !== "Literal") return;
        const name = propertyName(node.property);
        if (typeof name !== "string" || !name.endsWith("Sync")) return;
        if (
          isModuleNamespace({
            node: node.object,
            sourceCode: context.sourceCode,
            modules: SYNC_IO_MODULES,
          })
        ) {
          check(node.property, name);
        }
      },
      VariableDeclarator(node) {
        if (
          node.id.type !== "ObjectPattern" ||
          !isModuleNamespace({
            node: node.init,
            sourceCode: context.sourceCode,
            modules: SYNC_IO_MODULES,
          })
        ) {
          return;
        }
        for (const property of node.id.properties) {
          if (property.type === "Property") check(property, propertyName(property.key));
        }
      },
    };
  },
};

function patternPropertyKeyForBinding(pattern, localName) {
  for (const property of pattern.properties) {
    if (property.type !== "Property") continue;
    const target =
      property.value.type === "AssignmentPattern" ? property.value.left : property.value;
    if (target.type === "Identifier" && target.name === localName) {
      return propertyName(property.key);
    }
  }
  return null;
}

function resolveIdentifierFsCallName(callee, sourceCode, seen) {
  const definition = findDefinition(callee, sourceCode);
  if (
    definition?.type === "ImportBinding" &&
    definition.node.type === "ImportSpecifier" &&
    definition.node.importKind !== "type" &&
    FS_MODULES.has(definition.parent.source.value)
  ) {
    return propertyName(definition.node.imported);
  }
  if (definition?.type !== "Variable" || definition.parent.kind !== "const") return null;
  if (definition.node.id.type === "Identifier") {
    return resolveFsCallName(definition.node.init, sourceCode, seen);
  }
  if (
    definition.node.id.type === "ObjectPattern" &&
    isModuleNamespace({
      node: definition.node.init,
      sourceCode,
      modules: FS_MODULES,
      allowPromisesMember: true,
    })
  ) {
    return patternPropertyKeyForBinding(definition.node.id, callee.name);
  }
  return null;
}

function resolveFsCallName(callee, sourceCode, seen = new Set()) {
  if (!callee || seen.has(callee)) return null;
  seen.add(callee);
  if (callee.type === "ChainExpression") {
    return resolveFsCallName(callee.expression, sourceCode, seen);
  }
  if (callee.type === "MemberExpression") {
    const memberName = staticMemberName(callee);
    if (!memberName) return null;
    return isModuleNamespace({
      node: callee.object,
      sourceCode,
      modules: FS_MODULES,
      allowPromisesMember: true,
    })
      ? memberName
      : null;
  }
  return callee.type === "Identifier"
    ? resolveIdentifierFsCallName(callee, sourceCode, seen)
    : null;
}

function hasRecursiveTrueOption(arg, sourceCode, seen = new Set()) {
  const expr = unwrapExpression(arg);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);
  if (expr.type === "Identifier") {
    const definition = findDefinition(expr, sourceCode);
    if (
      definition?.type === "Variable" &&
      definition.parent.kind === "const" &&
      definition.node.id.type === "Identifier"
    ) {
      return hasRecursiveTrueOption(definition.node.init, sourceCode, seen);
    }
    return false;
  }
  if (expr.type !== "ObjectExpression") return false;
  let recursive = false;
  for (const property of expr.properties) {
    if (property.type === "SpreadElement") {
      if (hasRecursiveTrueOption(property.argument, sourceCode, seen)) recursive = true;
    } else if (
      property.type === "Property" &&
      !property.computed &&
      propertyName(property.key) === "recursive"
    ) {
      const value = unwrapExpression(property.value);
      recursive = value?.type === "Literal" && value.value === true;
    }
  }
  return recursive;
}

const noRawTempFs = {
  meta: { schema: API_ALLOWLIST_SCHEMA },
  create(context) {
    const allowlist = createApiAllowlistTracker(context, "raw temp fs");
    return {
      "Program:exit"(node) {
        allowlist.reportUnused(node);
      },
      CallExpression(node) {
        const name = resolveFsCallName(node.callee, context.sourceCode);
        if (typeof name !== "string") return;
        const isBanned =
          ALWAYS_BANNED_TEMP_FS.has(name) ||
          (RECURSIVE_BANNED_TEMP_FS.has(name) &&
            hasRecursiveTrueOption(node.arguments[1], context.sourceCode));
        if (!isBanned) return;
        if (allowlist.consume(name)) return;
        context.report({
          node,
          message: NO_RAW_TEMP_FS_MESSAGE.replace("{{name}}", name),
        });
      },
    };
  },
};

function unwrapExpression(node) {
  let current = node;
  while (
    current &&
    (current.type === "AwaitExpression" ||
      current.type === "ChainExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "ParenthesizedExpression")
  ) {
    current = current.type === "AwaitExpression" ? current.argument : current.expression;
  }
  return current;
}

function isPidLivenessCall(node) {
  const expr = unwrapExpression(node);
  return (
    expr?.type === "CallExpression" &&
    expr.callee.type === "Identifier" &&
    PID_LIVENESS_FNS.has(expr.callee.name)
  );
}

function extractPidLivenessTarget(node) {
  const expr = unwrapExpression(node);
  if (!expr) return null;
  if (expr.type === "UnaryExpression" && expr.operator === "!") {
    return isPidLivenessCall(expr.argument) ? { negated: true } : null;
  }
  return isPidLivenessCall(expr) ? { negated: false } : null;
}

function isExpectCall(node) {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.callee.name === "expect"
  );
}

function isExpectPollCall(node) {
  return (
    node?.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    (!node.callee.computed || node.callee.property.type === "Literal") &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "expect" &&
    propertyName(node.callee.property) === "poll"
  );
}

function unwrapExpectModifiers(expectCall) {
  let current = expectCall;
  let hasNot = false;
  while (current.parent?.type === "MemberExpression" && current.parent.object === current) {
    const property = staticMemberName(current.parent);
    if (property === "not") {
      hasNot = !hasNot;
      current = current.parent;
    } else if (property === "resolves" || property === "rejects") {
      current = current.parent;
    } else {
      break;
    }
  }
  return { chainEnd: current, hasNot };
}

function getExpectMatcher(expectCall) {
  const { chainEnd, hasNot } = unwrapExpectModifiers(expectCall);
  const member = chainEnd.parent;
  if (member?.type !== "MemberExpression" || member.object !== chainEnd) return null;
  const matcherCall = member.parent;
  if (matcherCall?.type !== "CallExpression" || matcherCall.callee !== member) return null;
  const matcher = staticMemberName(member);
  return matcher ? { matcher, matcherCall, hasNot } : null;
}

function isPidExitAssertionMatcher(expectCall, targetNegated) {
  const info = getExpectMatcher(expectCall);
  if (!info) return false;
  const { matcher, matcherCall, hasNot } = info;
  const expectTruthy = targetNegated ? !hasNot : hasNot;
  if (matcher === (expectTruthy ? "toBeTruthy" : "toBeFalsy")) return true;
  return (
    FALSE_EQUALITY_MATCHERS.has(matcher) &&
    matcherCall.arguments[0]?.type === "Literal" &&
    matcherCall.arguments[0].value === expectTruthy
  );
}

function findReturnedPidLivenessTarget(node) {
  if (!node || typeof node !== "object") return null;
  if (
    node.type === "ArrowFunctionExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "FunctionDeclaration"
  ) {
    return null;
  }
  if (node.type === "ReturnStatement") {
    return node.argument ? extractPidLivenessTarget(node.argument) : null;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || !value) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = findReturnedPidLivenessTarget(item);
        if (hit) return hit;
      }
    } else if (typeof value === "object") {
      const hit = findReturnedPidLivenessTarget(value);
      if (hit) return hit;
    }
  }
  return null;
}

function extractPollPidLivenessTarget(fnNode) {
  if (
    !fnNode ||
    (fnNode.type !== "ArrowFunctionExpression" && fnNode.type !== "FunctionExpression")
  ) {
    return null;
  }
  if (fnNode.body.type !== "BlockStatement") {
    return extractPidLivenessTarget(fnNode.body);
  }
  for (const statement of fnNode.body.body) {
    const hit = findReturnedPidLivenessTarget(statement);
    if (hit) return hit;
  }
  return null;
}

function isProcessKillZero(node) {
  return (
    node.callee.type === "MemberExpression" &&
    (!node.callee.computed || node.callee.property.type === "Literal") &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "process" &&
    propertyName(node.callee.property) === "kill" &&
    node.arguments.length >= 2 &&
    node.arguments[1].type === "Literal" &&
    node.arguments[1].value === 0
  );
}

function getEnclosingExpectCall(node, sourceCode) {
  const ancestors = sourceCode.getAncestors(node);
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const ancestor = ancestors[i];
    if (!isExpectCall(ancestor) && !isExpectPollCall(ancestor)) continue;
    const child = i === ancestors.length - 1 ? node : ancestors[i + 1];
    if (child === ancestor.arguments[0]) return ancestor;
  }
  return null;
}

function isProcessKillZeroExitAssertion(expectCall) {
  const info = getExpectMatcher(expectCall);
  if (!info) return false;
  if (info.matcher === "toThrow" || info.matcher === "toThrowError") {
    return !info.hasNot;
  }
  return isExpectPollCall(expectCall) && isPidExitAssertionMatcher(expectCall, false);
}

const noRawPidLivenessAssert = {
  meta: { schema: FILE_ALLOWLIST_SCHEMA },
  create(context) {
    const allowlist = createFileAllowlistTracker(context, "raw PID liveness");
    function report(node) {
      if (allowlist.consume()) return;
      context.report({ node, message: NO_RAW_PID_LIVENESS_ASSERT_MESSAGE });
    }
    return {
      "Program:exit"(node) {
        allowlist.reportUnused(node);
      },
      CallExpression(node) {
        if (isExpectCall(node)) {
          const target = extractPidLivenessTarget(node.arguments[0]);
          if (target && isPidExitAssertionMatcher(node, target.negated)) {
            report(node);
          }
          return;
        }
        if (isExpectPollCall(node)) {
          const target = extractPollPidLivenessTarget(node.arguments[0]);
          if (target && isPidExitAssertionMatcher(node, target.negated)) {
            report(node);
          }
          return;
        }
        if (isProcessKillZero(node)) {
          const expectCall = getEnclosingExpectCall(node, context.sourceCode);
          if (expectCall && isProcessKillZeroExitAssertion(expectCall)) {
            report(node);
          }
        }
      },
    };
  },
};

function objectExpressionHasTimeout(node, sourceCode, seen) {
  return node.properties.some((property) => {
    if (property.type === "SpreadElement") {
      return expressionHasTimeout(property.argument, sourceCode, seen);
    }
    return (
      property.type === "Property" && !property.computed && propertyName(property.key) === "timeout"
    );
  });
}

function expressionHasTimeout(node, sourceCode, seen = new Set()) {
  const options = unwrapExpression(node);
  if (!options) return false;
  if (options.type === "Identifier") {
    if (options.name === "undefined") return false;
    if (seen.has(options)) return true;
    seen.add(options);
    const definition = findDefinition(options, sourceCode);
    if (
      definition?.type === "Variable" &&
      definition.parent.kind === "const" &&
      definition.node.id.type === "Identifier" &&
      definition.node.init
    ) {
      return expressionHasTimeout(definition.node.init, sourceCode, seen);
    }
    // Non-local / imported / function-parameter bindings keep pass-through compatibility.
    return true;
  }
  if (options.type === "UnaryExpression" && options.operator === "void") return false;
  if (options.type === "Literal" && options.value === null) return false;
  if (options.type === "ObjectExpression") {
    return objectExpressionHasTimeout(options, sourceCode, seen);
  }
  return true;
}

function hasExplicitPollTimeout(args, sourceCode) {
  if (args.length < 2) return false;
  return expressionHasTimeout(args[1], sourceCode);
}

const requirePollTimeout = {
  meta: { schema: FILE_ALLOWLIST_SCHEMA },
  create(context) {
    const allowlist = createFileAllowlistTracker(context, "expect.poll timeout");
    return {
      "Program:exit"(node) {
        allowlist.reportUnused(node);
      },
      CallExpression(node) {
        if (!isExpectPollCall(node) || hasExplicitPollTimeout(node.arguments, context.sourceCode))
          return;
        if (allowlist.consume()) return;
        context.report({ node, message: REQUIRE_POLL_TIMEOUT_MESSAGE });
      },
    };
  },
};

function isSettingsStylesBinding(node, sourceCode, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type !== "Identifier") return false;
  const definition = findDefinition(node, sourceCode);
  if (
    definition?.type === "ImportBinding" &&
    definition.node.type === "ImportSpecifier" &&
    propertyName(definition.node.imported) === "settingsStyles" &&
    SETTINGS_STYLES_SOURCE_RE.test(definition.parent.source.value)
  ) {
    return true;
  }
  return (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier" &&
    isSettingsStylesBinding(definition.node.init, sourceCode, seen)
  );
}

function isHandRolledSettingsRowStyle(node) {
  let hasRowDirection = false;
  let hasSpaceBetween = false;
  for (const property of node.properties) {
    if (property.type !== "Property" || property.computed) continue;
    const key = propertyName(property.key);
    if (
      key === "flexDirection" &&
      property.value.type === "Literal" &&
      property.value.value === "row"
    ) {
      hasRowDirection = true;
    } else if (
      key === "justifyContent" &&
      property.value.type === "Literal" &&
      property.value.value === "space-between"
    ) {
      hasSpaceBetween = true;
    }
  }
  return hasRowDirection && hasSpaceBetween;
}

const noRawSettingsRow = {
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const isSettingsStylesFile = filename.endsWith("/packages/app/src/styles/settings.ts");
    const isSettingsScreen =
      SETTINGS_SCREEN_RE.test(filename) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filename);
    return {
      ImportDeclaration(node) {
        if (
          !isSettingsScreen ||
          node.importKind === "type" ||
          !CONTROL_GEOMETRY_SOURCE_RE.test(node.source.value)
        ) {
          return;
        }
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            propertyName(specifier.imported) === "createCardRowGeometry"
          ) {
            context.report({ node: specifier, message: NO_RAW_SETTINGS_ROW_MESSAGE });
          }
        }
      },
      MemberExpression(node) {
        if (node.computed && node.property.type !== "Literal") return;
        const name = propertyName(node.property);
        if (typeof name !== "string" || !RAW_SETTINGS_ROW_PROPS.has(name)) return;
        if (isSettingsStylesBinding(node.object, context.sourceCode)) {
          context.report({ node: node.property, message: NO_RAW_SETTINGS_ROW_MESSAGE });
        }
      },
      VariableDeclarator(node) {
        if (
          node.id.type !== "ObjectPattern" ||
          !isSettingsStylesBinding(node.init, context.sourceCode)
        ) {
          return;
        }
        for (const property of node.id.properties) {
          if (
            property.type === "Property" &&
            RAW_SETTINGS_ROW_PROPS.has(propertyName(property.key))
          ) {
            context.report({ node: property, message: NO_RAW_SETTINGS_ROW_MESSAGE });
          }
        }
      },
      ObjectExpression(node) {
        if (isSettingsScreen && isHandRolledSettingsRowStyle(node)) {
          context.report({ node, message: NO_RAW_SETTINGS_ROW_MESSAGE });
        }
      },
      Property(node) {
        if (!isSettingsStylesFile || node.computed) return;
        const name = propertyName(node.key);
        if (typeof name === "string" && RAW_SETTINGS_ROW_PROPS.has(name)) {
          context.report({ node: node.key, message: NO_RAW_SETTINGS_ROW_MESSAGE });
        }
      },
    };
  },
};

// The rich text module hides its editor engine. Engine packages load only inside
// `rich-text/engine/`, and code outside `rich-text/` imports the module's single entry point.
const APP_SOURCE_MARKER = "/packages/app/src/";
const RICH_TEXT_DIR = "rich-text";
const RICH_TEXT_ENGINE_DIR = "rich-text/engine";
const ENGINE_PACKAGE_RE = /^(?:@tiptap\/|prosemirror-)/;

export const RICH_TEXT_ENGINE_PACKAGE_MESSAGE =
  "Editor engine packages load only inside packages/app/src/rich-text/engine/. Use the editor " +
  'through "@/rich-text".';
export const RICH_TEXT_ENGINE_IMPORT_MESSAGE =
  'rich-text/engine/ is internal to the rich text module. Import from "@/rich-text".';
export const RICH_TEXT_ENTRY_MESSAGE =
  'Import the rich text module from its entry point, "@/rich-text", not its internal files.';

function isWithin(appPath, dir) {
  return appPath === dir || appPath.startsWith(`${dir}/`);
}

/** The file's path relative to packages/app/src, or null outside it. */
function appSourcePath(filename) {
  const normalized = filename.replaceAll("\\", "/");
  const index = normalized.lastIndexOf(APP_SOURCE_MARKER);
  return index === -1 ? null : normalized.slice(index + APP_SOURCE_MARKER.length);
}

/** The module a specifier names, relative to packages/app/src, or null for other modules. */
function resolveAppModule(specifier, importerAppPath) {
  if (specifier.startsWith("@/")) {
    return path.posix.normalize(specifier.slice(2));
  }
  if (
    importerAppPath !== null &&
    (specifier === "." ||
      specifier.startsWith("./") ||
      specifier === ".." ||
      specifier.startsWith("../"))
  ) {
    return path.posix.join(path.posix.dirname(importerAppPath), specifier);
  }
  return null;
}

function staticSpecifier(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  return null;
}

const richTextBoundary = {
  create(context) {
    const importerAppPath = appSourcePath(context.filename);
    const isInsideRichText = importerAppPath !== null && isWithin(importerAppPath, RICH_TEXT_DIR);
    const isInsideEngine =
      importerAppPath !== null && isWithin(importerAppPath, RICH_TEXT_ENGINE_DIR);

    function check(sourceNode) {
      const specifier = staticSpecifier(sourceNode);
      if (specifier === null) return;
      if (ENGINE_PACKAGE_RE.test(specifier)) {
        if (!isInsideEngine) {
          context.report({ node: sourceNode, message: RICH_TEXT_ENGINE_PACKAGE_MESSAGE });
        }
        return;
      }
      if (isInsideRichText) return;
      const target = resolveAppModule(specifier, importerAppPath);
      if (target === null) return;
      if (isWithin(target, RICH_TEXT_ENGINE_DIR)) {
        context.report({ node: sourceNode, message: RICH_TEXT_ENGINE_IMPORT_MESSAGE });
      } else if (target.startsWith(`${RICH_TEXT_DIR}/`)) {
        context.report({ node: sourceNode, message: RICH_TEXT_ENTRY_MESSAGE });
      }
    }

    return {
      ImportDeclaration(node) {
        check(node.source);
      },
      ExportNamedDeclaration(node) {
        check(node.source);
      },
      ExportAllDeclaration(node) {
        check(node.source);
      },
      ImportExpression(node) {
        check(node.source);
      },
      TSImportType(node) {
        check(node.source);
      },
      TSExternalModuleReference(node) {
        check(node.expression);
      },
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          check(node.arguments[0]);
        }
      },
    };
  },
};

const WINDOW_GEOMETRY_OWNERS = ["shell-layout", "window-layout"];
const SAFE_AREA_CONTEXT_MODULE = "react-native-safe-area-context";
const RAW_WINDOW_GEOMETRY_PROPS = new Set(["verticalBar", "verticalBarEdge", "topBar", "topBand"]);
const SIDE_INSET_PROPS = new Set(["left", "right"]);
const WINDOW_GEOMETRY_CALLS = new Map([
  ["useWindowLayout", "window-layout"],
  ["useViewportSnapshot", "shell-layout"],
  ["readCurrentViewportSnapshot", "shell-layout"],
]);
const SHELL_LAYOUT_CALLS = new Set(["useShellLayout"]);
const WINDOW_GEOMETRY_TYPES = new Map([
  ["WindowLayout", "window-layout"],
  ["ViewportSnapshot", "shell-layout"],
  ["NativeWindowGeometryEvent", "window-layout"],
]);
const WINDOW_GEOMETRY_PROP_TYPES = new Map([
  ["TopBand", "window-layout"],
  ["WindowLayoutRect", "window-layout"],
]);
const SHELL_LAYOUT_TYPES = new Set(["ShellLayout", "ShellStructuralLayout"]);
const SAFE_AREA_INSET_TYPES = new Map([["EdgeInsets", SAFE_AREA_CONTEXT_MODULE]]);

export const NO_RAW_WINDOW_GEOMETRY_MESSAGE =
  "Direct reads of raw window geometry ({{name}}) belong inside @/shell-layout or " +
  "@/window-layout. Consume ShellLayout, contentArea, or RegionGeometry instead.";

export const NO_SIDE_SAFE_AREA_INSETS_MESSAGE =
  "Side safe-area insets ({{name}}) are owned by WindowLayoutSurface and " +
  "ShellLayout.contentArea. Use @/shell-layout (useContentArea) instead of reading left/right " +
  "insets directly.";

function isWindowGeometryOwner(appPath) {
  return appPath !== null && WINDOW_GEOMETRY_OWNERS.some((ownerDir) => isWithin(appPath, ownerDir));
}

function matchesExpectedModule(source, expectedModule, importerAppPath) {
  if (expectedModule === SAFE_AREA_CONTEXT_MODULE) return source === SAFE_AREA_CONTEXT_MODULE;
  const resolved = resolveAppModule(source, importerAppPath);
  return resolved !== null && isWithin(resolved, expectedModule);
}

function collectImportedBindings(program, importerAppPath) {
  const named = new Map();
  const namespaces = new Map();
  for (const statement of program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    const source = statement.source.value;
    if (typeof source !== "string") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportSpecifier") {
        named.set(specifier.local.name, {
          source,
          imported: propertyName(specifier.imported),
          importerAppPath,
        });
      } else if (specifier.type === "ImportNamespaceSpecifier") {
        namespaces.set(specifier.local.name, { source, importerAppPath });
      }
    }
  }
  return { named, namespaces };
}

function resolveImportedValueBinding(node, sourceCode, importerAppPath, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return null;
  seen.add(expr);

  if (expr.type === "MemberExpression") {
    const member = staticMemberName(expr);
    if (typeof member !== "string") return null;
    const obj = unwrapExpression(expr.object);
    if (obj?.type !== "Identifier") return null;
    const def = findDefinition(obj, sourceCode);
    if (def?.type === "ImportBinding" && def.node.type === "ImportNamespaceSpecifier") {
      return { source: def.parent.source.value, imported: member, importerAppPath };
    }
    return null;
  }

  if (expr.type !== "Identifier") return null;
  const def = findDefinition(expr, sourceCode);
  if (def?.type === "ImportBinding" && def.node.type === "ImportSpecifier") {
    return {
      source: def.parent.source.value,
      imported: propertyName(def.node.imported),
      importerAppPath,
    };
  }
  if (
    def?.type === "Variable" &&
    def.parent.kind === "const" &&
    def.node.id.type === "Identifier"
  ) {
    return resolveImportedValueBinding(def.node.init, sourceCode, importerAppPath, seen);
  }
  return null;
}

function resolveImportedTypeReference(typeNode, imports) {
  if (!typeNode || typeNode.type !== "TSTypeReference") return null;
  const { typeName } = typeNode;
  if (typeName.type === "Identifier") {
    return imports.named.get(typeName.name) ?? null;
  }
  if (
    typeName.type === "TSQualifiedName" &&
    typeName.left.type === "Identifier" &&
    typeName.right.type === "Identifier"
  ) {
    const ns = imports.namespaces.get(typeName.left.name);
    if (!ns) return null;
    return {
      source: ns.source,
      imported: typeName.right.name,
      importerAppPath: ns.importerAppPath,
    };
  }
  return null;
}

function typeMatchesImported(typeNode, imports, matcher) {
  if (!typeNode) return false;
  if (typeNode.type === "TSTypeAnnotation") {
    return typeMatchesImported(typeNode.typeAnnotation, imports, matcher);
  }
  if (typeNode.type === "TSParenthesizedType" || typeNode.type === "TSTypeOperator") {
    return typeMatchesImported(typeNode.typeAnnotation, imports, matcher);
  }
  if (typeNode.type === "TSUnionType" || typeNode.type === "TSIntersectionType") {
    return typeNode.types.some((member) => typeMatchesImported(member, imports, matcher));
  }
  if (typeNode.type === "TSTypeReference") {
    const ref = resolveImportedTypeReference(typeNode, imports);
    return ref !== null && matcher(ref);
  }
  return false;
}

function typeHasMatchingProperty(typeNode, propName, imports, matcher) {
  if (!typeNode) return false;
  if (typeNode.type === "TSTypeAnnotation") {
    return typeHasMatchingProperty(typeNode.typeAnnotation, propName, imports, matcher);
  }
  if (typeNode.type === "TSParenthesizedType" || typeNode.type === "TSTypeOperator") {
    return typeHasMatchingProperty(typeNode.typeAnnotation, propName, imports, matcher);
  }
  if (typeNode.type === "TSUnionType" || typeNode.type === "TSIntersectionType") {
    return typeNode.types.some((member) =>
      typeHasMatchingProperty(member, propName, imports, matcher),
    );
  }
  if (typeNode.type === "TSTypeLiteral") {
    for (const member of typeNode.members) {
      if (member.type !== "TSPropertySignature" || member.computed) continue;
      if (propertyName(member.key) !== propName) continue;
      if (typeMatchesImported(member.typeAnnotation, imports, matcher)) return true;
    }
  }
  return false;
}

function matchesTypeMap(ref, typeMap) {
  const expectedModule = typeMap.get(ref.imported);
  return (
    expectedModule !== undefined &&
    matchesExpectedModule(ref.source, expectedModule, ref.importerAppPath)
  );
}

function matchesShellLayoutType(ref) {
  return (
    SHELL_LAYOUT_TYPES.has(ref.imported) &&
    matchesExpectedModule(ref.source, "shell-layout", ref.importerAppPath)
  );
}

function isShellLayoutExpression(node, sourceCode, importerAppPath, imports, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);
  if (expr.type === "CallExpression") {
    const binding = resolveImportedValueBinding(expr.callee, sourceCode, importerAppPath);
    return (
      binding !== null &&
      SHELL_LAYOUT_CALLS.has(binding.imported) &&
      matchesExpectedModule(binding.source, "shell-layout", importerAppPath)
    );
  }
  if (expr.type !== "Identifier") return false;
  const def = findDefinition(expr, sourceCode);
  if (
    def?.type === "Parameter" &&
    typeMatchesImported(def.name.typeAnnotation, imports, matchesShellLayoutType)
  ) {
    return true;
  }
  if (def?.type === "Variable" && def.parent.kind === "const") {
    if (typeMatchesImported(def.name.typeAnnotation, imports, matchesShellLayoutType)) return true;
    if (def.node.id.type === "Identifier") {
      return isShellLayoutExpression(def.node.init, sourceCode, importerAppPath, imports, seen);
    }
  }
  return false;
}

function isWindowGeometryType(ref) {
  return matchesTypeMap(ref, WINDOW_GEOMETRY_TYPES);
}

function isWindowGeometryPropType(ref) {
  return (
    matchesTypeMap(ref, WINDOW_GEOMETRY_TYPES) || matchesTypeMap(ref, WINDOW_GEOMETRY_PROP_TYPES)
  );
}

function annotationCarriesRawWindowGeometry(annotation, propName, imports) {
  if (!annotation) return false;
  if (typeMatchesImported(annotation, imports, isWindowGeometryType)) return true;
  return Boolean(
    propName && typeHasMatchingProperty(annotation, propName, imports, isWindowGeometryPropType),
  );
}

function isRawWindowGeometryCall(expr, sourceCode, importerAppPath) {
  const binding = resolveImportedValueBinding(expr.callee, sourceCode, importerAppPath);
  if (!binding) return false;
  const expectedModule = WINDOW_GEOMETRY_CALLS.get(binding.imported);
  return (
    expectedModule !== undefined &&
    matchesExpectedModule(binding.source, expectedModule, importerAppPath)
  );
}

function isRawWindowGeometryCarrier(
  node,
  sourceCode,
  importerAppPath,
  imports,
  propName,
  seen = new Set(),
) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);

  if (expr.type === "CallExpression") {
    return isRawWindowGeometryCall(expr, sourceCode, importerAppPath);
  }
  if (
    expr.type === "MemberExpression" &&
    staticMemberName(expr) === "viewport" &&
    isShellLayoutExpression(expr.object, sourceCode, importerAppPath, imports, seen)
  ) {
    return true;
  }
  if (expr.type !== "Identifier") return false;
  const def = findDefinition(expr, sourceCode);
  if (!def) return false;

  if (def.type === "Parameter") {
    return annotationCarriesRawWindowGeometry(def.name.typeAnnotation, propName, imports);
  }
  if (def.type !== "Variable" || def.parent.kind !== "const") return false;
  if (annotationCarriesRawWindowGeometry(def.name.typeAnnotation, propName, imports)) return true;
  if (def.node.id.type === "Identifier") {
    return isRawWindowGeometryCarrier(
      def.node.init,
      sourceCode,
      importerAppPath,
      imports,
      propName,
      seen,
    );
  }
  return (
    def.node.id.type === "ObjectPattern" &&
    patternPropertyKeyForBinding(def.node.id, expr.name) === "viewport" &&
    isShellLayoutExpression(def.node.init, sourceCode, importerAppPath, imports, seen)
  );
}

const noRawWindowGeometry = {
  meta: { schema: FILE_ALLOWLIST_SCHEMA },
  create(context) {
    const importerAppPath = appSourcePath(context.filename);
    if (isWindowGeometryOwner(importerAppPath)) return {};
    const allowlist = createFileAllowlistTracker(context, "raw window geometry", importerAppPath);
    let imports = { named: new Map(), namespaces: new Map() };

    function report(node, name) {
      if (allowlist.consume()) return;
      context.report({
        node,
        message: NO_RAW_WINDOW_GEOMETRY_MESSAGE.replace("{{name}}", name),
      });
    }

    function checkObjectPatternForRawGeometry(pattern) {
      for (const property of pattern.properties) {
        if (property.type !== "Property") continue;
        if (property.computed && property.key.type !== "Literal") continue;
        const name = propertyName(property.key);
        if (typeof name === "string" && RAW_WINDOW_GEOMETRY_PROPS.has(name)) {
          report(property, name);
        }
      }
    }

    function checkTypedObjectPattern(pattern) {
      const annotation = pattern.typeAnnotation;
      if (!annotation) return;
      const isLayoutType = (ref) => matchesTypeMap(ref, WINDOW_GEOMETRY_TYPES);
      if (typeMatchesImported(annotation, imports, isLayoutType)) {
        checkObjectPatternForRawGeometry(pattern);
        return;
      }
      const isPropType = (ref) =>
        matchesTypeMap(ref, WINDOW_GEOMETRY_TYPES) ||
        matchesTypeMap(ref, WINDOW_GEOMETRY_PROP_TYPES);
      for (const property of pattern.properties) {
        if (property.type !== "Property") continue;
        if (property.computed && property.key.type !== "Literal") continue;
        const name = propertyName(property.key);
        if (
          typeof name === "string" &&
          RAW_WINDOW_GEOMETRY_PROPS.has(name) &&
          typeHasMatchingProperty(annotation, name, imports, isPropType)
        ) {
          report(property, name);
        }
      }
    }

    return {
      Program(node) {
        imports = collectImportedBindings(node, importerAppPath);
      },
      "Program:exit"(node) {
        allowlist.reportUnused(node);
      },
      MemberExpression(node) {
        const name = staticMemberName(node);
        if (
          typeof name === "string" &&
          RAW_WINDOW_GEOMETRY_PROPS.has(name) &&
          isRawWindowGeometryCarrier(
            node.object,
            context.sourceCode,
            importerAppPath,
            imports,
            name,
          )
        ) {
          report(node.property, name);
        }
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern") return;
        if (
          isRawWindowGeometryCarrier(node.init, context.sourceCode, importerAppPath, imports, null)
        ) {
          checkObjectPatternForRawGeometry(node.id);
          return;
        }
        if (isShellLayoutExpression(node.init, context.sourceCode, importerAppPath, imports)) {
          for (const property of node.id.properties) {
            if (property.type !== "Property") continue;
            if (property.computed && property.key.type !== "Literal") continue;
            if (propertyName(property.key) !== "viewport") continue;
            const nested = unwrapObjectPattern(property.value);
            if (nested) checkObjectPatternForRawGeometry(nested);
          }
          return;
        }
        checkTypedObjectPattern(node.id);
      },
      ObjectPattern(node) {
        if (node.parent?.type === "VariableDeclarator" && node.parent.id === node) return;
        checkTypedObjectPattern(node);
      },
    };
  },
};

function isSafeAreaHookCall(expr, sourceCode, importerAppPath) {
  if (expr.type !== "CallExpression") return false;
  const binding = resolveImportedValueBinding(expr.callee, sourceCode, importerAppPath);
  if (!binding) return false;
  return (
    (binding.imported === "useSafeAreaInsets" &&
      matchesExpectedModule(binding.source, SAFE_AREA_CONTEXT_MODULE, importerAppPath)) ||
    (binding.imported === "useWindowSafeAreaInsets" &&
      matchesExpectedModule(binding.source, "window-layout", importerAppPath))
  );
}

function isSafeAreaInsetsExpression(node, sourceCode, importerAppPath, imports, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);
  if (isSafeAreaHookCall(expr, sourceCode, importerAppPath)) {
    return true;
  }
  if (
    expr.type === "MemberExpression" &&
    staticMemberName(expr) === "safeArea" &&
    isRawWindowGeometryCarrier(expr.object, sourceCode, importerAppPath, imports, "safeArea", seen)
  ) {
    return true;
  }
  if (expr.type !== "Identifier") return false;
  const def = findDefinition(expr, sourceCode);
  if (!def) return false;
  const isInsetType = (ref) => matchesTypeMap(ref, SAFE_AREA_INSET_TYPES);
  if (def.type === "Parameter") {
    return typeMatchesImported(def.name.typeAnnotation, imports, isInsetType);
  }
  if (def.type !== "Variable" || def.parent.kind !== "const") return false;
  if (typeMatchesImported(def.name.typeAnnotation, imports, isInsetType)) return true;
  if (def.node.id.type === "Identifier") {
    return isSafeAreaInsetsExpression(def.node.init, sourceCode, importerAppPath, imports, seen);
  }
  if (def.node.id.type === "ObjectPattern") {
    return (
      patternPropertyKeyForBinding(def.node.id, expr.name) === "safeArea" &&
      isRawWindowGeometryCarrier(
        def.node.init,
        sourceCode,
        importerAppPath,
        imports,
        "safeArea",
        seen,
      )
    );
  }
  return false;
}

function unwrapObjectPattern(node) {
  if (!node) return null;
  if (node.type === "ObjectPattern") return node;
  if (node.type === "AssignmentPattern" && node.left.type === "ObjectPattern") return node.left;
  return null;
}

const noSideSafeAreaInsets = {
  meta: { schema: FILE_ALLOWLIST_SCHEMA },
  create(context) {
    const importerAppPath = appSourcePath(context.filename);
    if (isWindowGeometryOwner(importerAppPath)) return {};
    const allowlist = createFileAllowlistTracker(context, "side safe-area inset", importerAppPath);
    let imports = { named: new Map(), namespaces: new Map() };

    function report(node, name) {
      if (allowlist.consume()) return;
      context.report({
        node,
        message: NO_SIDE_SAFE_AREA_INSETS_MESSAGE.replace("{{name}}", name),
      });
    }

    function checkObjectPatternForSideInsets(pattern) {
      for (const property of pattern.properties) {
        if (property.type !== "Property") continue;
        if (property.computed && property.key.type !== "Literal") continue;
        const name = propertyName(property.key);
        if (typeof name === "string" && SIDE_INSET_PROPS.has(name)) {
          report(property, name);
        }
      }
    }

    return {
      Program(node) {
        imports = collectImportedBindings(node, importerAppPath);
      },
      "Program:exit"(node) {
        allowlist.reportUnused(node);
      },
      MemberExpression(node) {
        const name = staticMemberName(node);
        if (
          typeof name === "string" &&
          SIDE_INSET_PROPS.has(name) &&
          isSafeAreaInsetsExpression(node.object, context.sourceCode, importerAppPath, imports)
        ) {
          report(node.property, name);
        }
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern") return;
        if (isSafeAreaInsetsExpression(node.init, context.sourceCode, importerAppPath, imports)) {
          checkObjectPatternForSideInsets(node.id);
          return;
        }
        if (
          isRawWindowGeometryCarrier(
            node.init,
            context.sourceCode,
            importerAppPath,
            imports,
            "safeArea",
          )
        ) {
          for (const property of node.id.properties) {
            if (property.type !== "Property") continue;
            if (property.computed && property.key.type !== "Literal") continue;
            if (propertyName(property.key) !== "safeArea") continue;
            const nested = unwrapObjectPattern(property.value);
            if (nested) checkObjectPatternForSideInsets(nested);
          }
        }
      },
    };
  },
};

export default {
  meta: { name: "paseo" },
  rules: {
    "no-raw-pid-liveness-assert": noRawPidLivenessAssert,
    "no-raw-pressable": noRawPressable,
    "no-raw-settings-row": noRawSettingsRow,
    "no-raw-temp-fs": noRawTempFs,
    "no-raw-text-input": noRawTextInput,
    "no-raw-window-geometry": noRawWindowGeometry,
    "no-side-safe-area-insets": noSideSafeAreaInsets,
    "no-sync-io": noSyncIo,
    "require-poll-timeout": requirePollTimeout,
    "rich-text-boundary": richTextBoundary,
  },
};
