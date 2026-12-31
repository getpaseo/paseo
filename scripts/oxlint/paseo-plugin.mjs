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
  "(@/components/ui/search-field) for search inputs. See docs/design.md §2.";

const SETTINGS_STYLES_SOURCE_RE = /(?:^|\/)styles\/settings(?:\.ts)?$/;
const RAW_SETTINGS_ROW_PROPS = new Set(["row", "rowContent", "rowTitle", "rowHint"]);
const SETTINGS_SCREEN_RE = /\/packages\/app\/src\/screens\/(?:settings\/|settings-screen\.tsx$)/;
const CONTROL_GEOMETRY_SOURCE_RE = /(?:^|\/)components\/ui\/control-geometry(?:\.ts)?$/;

export const NO_RAW_SETTINGS_ROW_MESSAGE =
  "Raw settings row styles bypass adaptive wrapping and alignment rails. Use SettingsRow, " +
  "SettingsSwitch, SettingsSelect, SettingsInput, SettingsAction, or SettingsDetailRow from " +
  "@/components/settings instead.";

const RAW_SETTINGS_SECTION_PROPS = new Set(["section", "sectionHeader", "sectionHeaderTitle"]);

export const NO_RAW_SETTINGS_SECTION_MESSAGE =
  "Raw settings section styles bypass the spacing and text rail that SettingsSection owns. Use " +
  "SettingsSection, without a title for a search field or an alert, or SettingsHeadingText for a " +
  "card's title, from @/components/settings.";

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

/** The entries a `settingsStyles` initializer defines, bare or inside `StyleSheet.create`. */
function stylesheetEntries(node) {
  if (node?.type === "CallExpression") return stylesheetEntries(node.arguments[0]);
  if (node?.type === "ArrowFunctionExpression") return stylesheetEntries(node.body);
  if (node?.type !== "ObjectExpression") return [];
  return node.properties.filter((property) => property.type === "Property");
}

/**
 * Reports `settingsStyles.<key>` for the keys a component owns, and reports
 * `styles/settings.ts` defining one of them again.
 */
function ownedSettingsStyleVisitors(context, ownedKeys, message) {
  const filename = context.filename.replaceAll("\\", "/");
  const isSettingsStylesFile = filename.endsWith("/packages/app/src/styles/settings.ts");
  return {
    MemberExpression(node) {
      if (node.computed && node.property.type !== "Literal") return;
      const name = propertyName(node.property);
      if (typeof name !== "string" || !ownedKeys.has(name)) return;
      if (isSettingsStylesBinding(node.object, context.sourceCode)) {
        context.report({ node: node.property, message });
      }
    },
    VariableDeclarator(node) {
      if (isSettingsStylesFile && node.id.name === "settingsStyles") {
        for (const entry of stylesheetEntries(node.init)) {
          if (entry.computed && entry.key.type !== "Literal") continue;
          if (ownedKeys.has(propertyName(entry.key))) {
            context.report({ node: entry.key, message });
          }
        }
        return;
      }
      if (
        node.id.type !== "ObjectPattern" ||
        !isSettingsStylesBinding(node.init, context.sourceCode)
      ) {
        return;
      }
      for (const property of node.id.properties) {
        if (property.type === "Property" && ownedKeys.has(propertyName(property.key))) {
          context.report({ node: property, message });
        }
      }
    },
  };
}

const noRawSettingsSection = {
  create(context) {
    return ownedSettingsStyleVisitors(
      context,
      RAW_SETTINGS_SECTION_PROPS,
      NO_RAW_SETTINGS_SECTION_MESSAGE,
    );
  },
};

const noRawSettingsRow = {
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const isSettingsScreen =
      SETTINGS_SCREEN_RE.test(filename) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filename);
    return {
      ...ownedSettingsStyleVisitors(context, RAW_SETTINGS_ROW_PROPS, NO_RAW_SETTINGS_ROW_MESSAGE),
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
      ObjectExpression(node) {
        if (isSettingsScreen && isHandRolledSettingsRowStyle(node)) {
          context.report({ node, message: NO_RAW_SETTINGS_ROW_MESSAGE });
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

/** Calls `check` with the source node of every way a module can name another module. */
function visitModuleSources(check) {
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

    return visitModuleSources(check);
  },
};

// The icon module decides per platform whether an icon is an SF Symbol. Anywhere else, `SymbolView`
// would draw nothing off iOS, or for a symbol the iOS version lacks.
const ICON_DIR = "components/ui/icon";
const SYMBOLS_PACKAGE_RE = /^expo-symbols(?:\/|$)/;

export const SF_SYMBOL_MESSAGE =
  "expo-symbols loads only inside packages/app/src/components/ui/icon/. Add the symbol to its " +
  'registry and render `<Icon name="…" />` from "@/components/ui/icon".';

const sfSymbolBoundary = {
  create(context) {
    const appPath = appSourcePath(context.filename);
    if (appPath !== null && isWithin(appPath, ICON_DIR)) return {};
    return visitModuleSources((sourceNode) => {
      const specifier = staticSpecifier(sourceNode);
      if (specifier !== null && SYMBOLS_PACKAGE_RE.test(specifier)) {
        context.report({ node: sourceNode, message: SF_SYMBOL_MESSAGE });
      }
    });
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
  ["NativeWindowGeometryEvent", "shell-layout"],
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

/**
 * The import that `identifier` (or `identifier.member` on a namespace) refers to where it is
 * written, or null when it names anything else, such as a local binding that shadows an import.
 */
function resolveImport(identifier, member, file) {
  const def = findDefinition(identifier, file.sourceCode);
  if (def?.type !== "ImportBinding") return null;
  const { importerAppPath } = file;
  const source = def.parent.source.value;
  if (member === null) {
    if (def.node.type !== "ImportSpecifier") return null;
    return { source, imported: propertyName(def.node.imported), importerAppPath };
  }
  if (def.node.type !== "ImportNamespaceSpecifier") return null;
  return { source, imported: member, importerAppPath };
}

function resolveImportedValueBinding(node, file, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return null;
  seen.add(expr);

  if (expr.type === "MemberExpression") {
    const member = staticMemberName(expr);
    const object = unwrapExpression(expr.object);
    if (typeof member !== "string" || object?.type !== "Identifier") return null;
    return resolveImport(object, member, file);
  }

  if (expr.type !== "Identifier") return null;
  const def = findDefinition(expr, file.sourceCode);
  if (
    def?.type === "Variable" &&
    def.parent.kind === "const" &&
    def.node.id.type === "Identifier"
  ) {
    return resolveImportedValueBinding(def.node.init, file, seen);
  }
  return resolveImport(expr, null, file);
}

function resolveImportedTypeReference({ typeName }, file) {
  if (typeName.type === "Identifier") return resolveImport(typeName, null, file);
  if (typeName.type === "TSQualifiedName" && typeName.left.type === "Identifier") {
    return resolveImport(typeName.left, typeName.right.name, file);
  }
  return null;
}

function typeMatchesImported(typeNode, file, matcher) {
  if (!typeNode) return false;
  if (typeNode.type === "TSTypeAnnotation") {
    return typeMatchesImported(typeNode.typeAnnotation, file, matcher);
  }
  if (typeNode.type === "TSParenthesizedType" || typeNode.type === "TSTypeOperator") {
    return typeMatchesImported(typeNode.typeAnnotation, file, matcher);
  }
  if (typeNode.type === "TSUnionType" || typeNode.type === "TSIntersectionType") {
    return typeNode.types.some((member) => typeMatchesImported(member, file, matcher));
  }
  if (typeNode.type === "TSTypeReference") {
    const ref = resolveImportedTypeReference(typeNode, file);
    return ref !== null && matcher(ref);
  }
  return false;
}

const CONNECTION_STATE_NAMES = new Set([
  "clientGeneration",
  "connectionEpoch",
  "connectionStatus",
  "connectionStatusKey",
  "isConnected",
]);
const QUERY_KEY_BINDING_RE = /queryKey$/i;
const QUERY_KEY_BUILDER_RE = /(?:QueryKey|QueryRoot)$/;
// Expressions that only pass a value on, so `const epoch = host?.connectionEpoch ?? 0` still names
// the connection. A call or a literal object is something else made from it.
const ALIASING_EXPRESSIONS = new Set([
  "BinaryExpression",
  "ChainExpression",
  "ConditionalExpression",
  "LogicalExpression",
  "MemberExpression",
  "TemplateLiteral",
  "TSAsExpression",
  "TSNonNullExpression",
]);

export const NO_CONNECTION_IN_QUERY_KEY_MESSAGE =
  "Connection state in a query key starts an empty query every time the host goes away or comes " +
  "back. Key the read by the host and what it reads, and read it with useHostQuery " +
  "(@/data/host-query), which asks only while the host is online.";

function isPropertyName(node) {
  return (
    node.parent.type === "MemberExpression" &&
    node.parent.property === node &&
    !node.parent.computed
  );
}

function calledName(callee) {
  if (callee.type === "Identifier") return callee.name;
  return callee.type === "MemberExpression" ? (staticMemberName(callee) ?? "") : "";
}

function functionName(node) {
  if (node.type === "FunctionDeclaration") return node.id?.name ?? "";
  if (node.type !== "FunctionExpression" && node.type !== "ArrowFunctionExpression") return "";
  return node.parent.type === "VariableDeclarator" ? (node.parent.id.name ?? "") : "";
}

function isQueryKeyPart(child, parent) {
  if (parent.type === "Property") {
    return parent.value === child && propertyName(parent.key) === "queryKey";
  }
  if (parent.type === "VariableDeclarator") {
    return parent.init === child && QUERY_KEY_BINDING_RE.test(parent.id.name ?? "");
  }
  if (parent.type === "CallExpression") {
    return parent.callee !== child && QUERY_KEY_BUILDER_RE.test(calledName(parent.callee));
  }
  return QUERY_KEY_BUILDER_RE.test(functionName(parent));
}

function isInQueryKey(node) {
  for (let child = node; child.parent; child = child.parent) {
    if (isQueryKeyPart(child, child.parent)) return true;
  }
  return false;
}

function typeHasMatchingProperty(typeNode, propName, file, matcher) {
  if (!typeNode) return false;
  if (typeNode.type === "TSTypeAnnotation") {
    return typeHasMatchingProperty(typeNode.typeAnnotation, propName, file, matcher);
  }
  if (typeNode.type === "TSParenthesizedType" || typeNode.type === "TSTypeOperator") {
    return typeHasMatchingProperty(typeNode.typeAnnotation, propName, file, matcher);
  }
  if (typeNode.type === "TSUnionType" || typeNode.type === "TSIntersectionType") {
    return typeNode.types.some((member) =>
      typeHasMatchingProperty(member, propName, file, matcher),
    );
  }
  if (typeNode.type === "TSTypeLiteral") {
    for (const member of typeNode.members) {
      if (member.type !== "TSPropertySignature" || member.computed) continue;
      if (propertyName(member.key) !== propName) continue;
      if (typeMatchesImported(member.typeAnnotation, file, matcher)) return true;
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

function isShellLayoutExpression(node, file, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);
  if (expr.type === "CallExpression") {
    const binding = resolveImportedValueBinding(expr.callee, file);
    return (
      binding !== null &&
      SHELL_LAYOUT_CALLS.has(binding.imported) &&
      matchesExpectedModule(binding.source, "shell-layout", file.importerAppPath)
    );
  }
  if (expr.type !== "Identifier") return false;
  const def = findDefinition(expr, file.sourceCode);
  if (
    def?.type === "Parameter" &&
    typeMatchesImported(def.name.typeAnnotation, file, matchesShellLayoutType)
  ) {
    return true;
  }
  if (def?.type === "Variable" && def.parent.kind === "const") {
    if (typeMatchesImported(def.name.typeAnnotation, file, matchesShellLayoutType)) return true;
    if (def.node.id.type === "Identifier") {
      return isShellLayoutExpression(def.node.init, file, seen);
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

function isSafeAreaInsetType(ref) {
  return matchesTypeMap(ref, SAFE_AREA_INSET_TYPES);
}

function annotationCarriesRawWindowGeometry(annotation, propName, file) {
  return (
    typeMatchesImported(annotation, file, isWindowGeometryType) ||
    typeHasMatchingProperty(annotation, propName, file, isWindowGeometryPropType)
  );
}

function isRawWindowGeometryCall(expr, file) {
  const binding = resolveImportedValueBinding(expr.callee, file);
  if (!binding) return false;
  const expectedModule = WINDOW_GEOMETRY_CALLS.get(binding.imported);
  return (
    expectedModule !== undefined &&
    matchesExpectedModule(binding.source, expectedModule, file.importerAppPath)
  );
}

/**
 * True when reading `key` hands on raw geometry: a shell layout's `viewport` or a snapshot's
 * `windowLayout`. `object` is what is read from, known by its value, its annotation, or both.
 */
function handsOnRawGeometry(key, object, file, seen = new Set()) {
  if (key === "viewport") {
    return (
      isShellLayoutExpression(object.init, file, seen) ||
      typeMatchesImported(object.annotation, file, matchesShellLayoutType)
    );
  }
  return (
    key === "windowLayout" &&
    (isRawWindowGeometryCarrier(object.init, file, key, seen) ||
      annotationCarriesRawWindowGeometry(object.annotation, key, file))
  );
}

function isRawWindowGeometryCarrier(node, file, propName, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);

  if (expr.type === "CallExpression") return isRawWindowGeometryCall(expr, file);
  if (expr.type === "MemberExpression") {
    return handsOnRawGeometry(staticMemberName(expr), { init: expr.object }, file, seen);
  }
  if (expr.type !== "Identifier") return false;
  const def = findDefinition(expr, file.sourceCode);
  if (!def) return false;

  if (def.type === "Parameter") {
    return annotationCarriesRawWindowGeometry(def.name.typeAnnotation, propName, file);
  }
  if (def.type !== "Variable" || def.parent.kind !== "const") return false;
  if (annotationCarriesRawWindowGeometry(def.name.typeAnnotation, propName, file)) return true;
  if (def.node.id.type === "Identifier") {
    return isRawWindowGeometryCarrier(def.node.init, file, propName, seen);
  }
  if (def.node.id.type !== "ObjectPattern") return false;
  const key = patternPropertyKeyForBinding(def.node.id, expr.name);
  const object = { init: def.node.init, annotation: def.node.id.typeAnnotation };
  return handsOnRawGeometry(key, object, file, seen);
}

function staticPropertyKey(property) {
  if (property.computed && property.key.type !== "Literal") return null;
  return propertyName(property.key);
}

/** The properties an object pattern reads, with a null name for dynamic computed keys. */
function patternReads(pattern) {
  return pattern.properties
    .filter((property) => property.type === "Property")
    .map((property) => ({ property, name: staticPropertyKey(property) }));
}

/**
 * What an object pattern takes apart: a declarator's value and the pattern's annotation. A
 * nested pattern also names the `key` it sits under; `key` is undefined for a top-level one.
 */
function describePatternSource(pattern) {
  const target = pattern.parent?.type === "AssignmentPattern" ? pattern.parent : pattern;
  const property = target.parent;
  const isNested = property?.type === "Property" && property.value === target;
  const outer = isNested ? property.parent : pattern;
  const declarator = outer.parent;
  const isDeclared = declarator?.type === "VariableDeclarator" && declarator.id === outer;
  return {
    key: isNested ? staticPropertyKey(property) : undefined,
    init: isDeclared ? declarator.init : null,
    annotation: outer.typeAnnotation,
  };
}

const noRawWindowGeometry = {
  meta: { schema: FILE_ALLOWLIST_SCHEMA },
  create(context) {
    const importerAppPath = appSourcePath(context.filename);
    if (isWindowGeometryOwner(importerAppPath)) return {};
    const allowlist = createFileAllowlistTracker(context, "raw window geometry", importerAppPath);
    const file = { sourceCode: context.sourceCode, importerAppPath };

    function report(node, name) {
      if (allowlist.consume()) return;
      context.report({
        node,
        message: NO_RAW_WINDOW_GEOMETRY_MESSAGE.replace("{{name}}", name),
      });
    }

    return {
      "Program:exit"(node) {
        allowlist.reportUnused(node);
      },
      MemberExpression(node) {
        const name = staticMemberName(node);
        if (
          RAW_WINDOW_GEOMETRY_PROPS.has(name) &&
          isRawWindowGeometryCarrier(node.object, file, name)
        ) {
          report(node.property, name);
        }
      },
      ObjectPattern(pattern) {
        const source = describePatternSource(pattern);
        const readsRawGeometry = (name) =>
          source.key === undefined
            ? isRawWindowGeometryCarrier(source.init, file, name) ||
              annotationCarriesRawWindowGeometry(source.annotation, name, file)
            : handsOnRawGeometry(source.key, source, file);
        for (const { property, name } of patternReads(pattern)) {
          if (RAW_WINDOW_GEOMETRY_PROPS.has(name) && readsRawGeometry(name)) report(property, name);
        }
      },
    };
  },
};

function isSafeAreaHookCall(expr, file) {
  if (expr.type !== "CallExpression") return false;
  const binding = resolveImportedValueBinding(expr.callee, file);
  if (!binding) return false;
  return (
    (binding.imported === "useSafeAreaInsets" &&
      matchesExpectedModule(binding.source, SAFE_AREA_CONTEXT_MODULE, file.importerAppPath)) ||
    (binding.imported === "useWindowSafeAreaInsets" &&
      matchesExpectedModule(binding.source, "window-layout", file.importerAppPath))
  );
}

/** True when reading `key` hands on safe-area insets: the `safeArea` of raw window geometry. */
function handsOnSafeAreaInsets(key, object, file, seen = new Set()) {
  return (
    key === "safeArea" &&
    (isRawWindowGeometryCarrier(object.init, file, key, seen) ||
      annotationCarriesRawWindowGeometry(object.annotation, key, file))
  );
}

function isSafeAreaInsetsExpression(node, file, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);
  if (isSafeAreaHookCall(expr, file)) return true;
  if (expr.type === "MemberExpression") {
    return handsOnSafeAreaInsets(staticMemberName(expr), { init: expr.object }, file, seen);
  }
  if (expr.type !== "Identifier") return false;
  const def = findDefinition(expr, file.sourceCode);
  if (!def) return false;
  if (def.type === "Parameter") {
    return typeMatchesImported(def.name.typeAnnotation, file, isSafeAreaInsetType);
  }
  if (def.type !== "Variable" || def.parent.kind !== "const") return false;
  if (typeMatchesImported(def.name.typeAnnotation, file, isSafeAreaInsetType)) return true;
  if (def.node.id.type === "Identifier") {
    return isSafeAreaInsetsExpression(def.node.init, file, seen);
  }
  if (def.node.id.type !== "ObjectPattern") return false;
  const key = patternPropertyKeyForBinding(def.node.id, expr.name);
  const object = { init: def.node.init, annotation: def.node.id.typeAnnotation };
  return handsOnSafeAreaInsets(key, object, file, seen);
}

const noSideSafeAreaInsets = {
  meta: { schema: FILE_ALLOWLIST_SCHEMA },
  create(context) {
    const importerAppPath = appSourcePath(context.filename);
    if (isWindowGeometryOwner(importerAppPath)) return {};
    const allowlist = createFileAllowlistTracker(context, "side safe-area inset", importerAppPath);
    const file = { sourceCode: context.sourceCode, importerAppPath };

    function report(node, name) {
      if (allowlist.consume()) return;
      context.report({
        node,
        message: NO_SIDE_SAFE_AREA_INSETS_MESSAGE.replace("{{name}}", name),
      });
    }

    return {
      "Program:exit"(node) {
        allowlist.reportUnused(node);
      },
      MemberExpression(node) {
        const name = staticMemberName(node);
        if (SIDE_INSET_PROPS.has(name) && isSafeAreaInsetsExpression(node.object, file)) {
          report(node.property, name);
        }
      },
      ObjectPattern(pattern) {
        const source = describePatternSource(pattern);
        const readsInsets =
          source.key === undefined
            ? isSafeAreaInsetsExpression(source.init, file) ||
              typeMatchesImported(source.annotation, file, isSafeAreaInsetType)
            : handsOnSafeAreaInsets(source.key, source, file);
        if (!readsInsets) return;
        for (const { property, name } of patternReads(pattern)) {
          if (SIDE_INSET_PROPS.has(name)) report(property, name);
        }
      },
    };
  },
};

/** The new name `node`'s value goes on under, through a `const` or a destructuring, if any. */
function aliasBinding(node) {
  const { parent } = node;
  if (parent.type === "Property" && parent.key === node && parent.parent.type === "ObjectPattern") {
    return parent.value.type === "AssignmentPattern" ? parent.value.left : parent.value;
  }
  let child = node;
  while (ALIASING_EXPRESSIONS.has(child.parent.type)) child = child.parent;
  const declarator = child.parent;
  return declarator.type === "VariableDeclarator" && declarator.init === child
    ? declarator.id
    : null;
}

const noConnectionInQueryKey = {
  create(context) {
    const aliases = new Set();
    function namesConnection(node) {
      if (CONNECTION_STATE_NAMES.has(node.name)) return true;
      if (isPropertyName(node)) return false;
      const definition = findDefinition(node, context.sourceCode);
      return Boolean(definition) && aliases.has(definition.name);
    }
    return {
      Identifier(node) {
        if (!namesConnection(node)) return;
        const alias = aliasBinding(node);
        if (alias) aliases.add(alias);
        if (isInQueryKey(node)) {
          context.report({ node, message: NO_CONNECTION_IN_QUERY_KEY_MESSAGE });
        }
      },
    };
  },
};

const POSITIVE_ONLINE_NAMES = new Set([
  "isConnected",
  "connected",
  "isOnline",
  "online",
  "isHostConnected",
  "hostConnected",
  "hostIsConnected",
  "hostIsOnline",
]);

const NEGATIVE_OFFLINE_NAMES = new Set([
  "isOffline",
  "offline",
  "isDisconnected",
  "disconnected",
  "isHostOffline",
  "isHostDisconnected",
  "hostOffline",
  "hostDisconnected",
  "isHostUnavailable",
]);

const CONNECTION_HOOK_NAMES = new Set(["useHostRuntimeIsConnected", "isHostRuntimeConnected"]);
const CONNECTION_STATUS_HOOK_NAMES = new Set(["useHostRuntimeConnectionStatus"]);
const HOST_CLIENT_HOOK_NAMES = new Set(["useHostRuntimeClient"]);
const HOST_SNAPSHOT_HOOK_NAMES = new Set(["useHostRuntimeSnapshot"]);
const CONNECTION_STATUS_NAMES = new Set([
  "connectionStatus",
  "hostConnectionStatus",
  "hostStatus",
  "hostState",
  "connection",
]);
const REMOUNT_KEY_NAMES = new Set(["connectionEpoch", "clientGeneration"]);

const DOM_OBJECT_RE = /^(?:webview|el|element|node|iframe|ref|container|target|document|window)$/i;
const DEVICE_OBJECT_RE = /^device$/i;
const STATUS_HOST_OBJECT_RE = /(?:labelHost|targetHost|^connection$)/;
const STATE_HOST_OBJECT_RE = /(?:^host$|Host$)/;
const FAULT_NAME_RE =
  /(?:error|err|fail|unsupported|unavailable|loading|pending|fetching|refreshing)/i;
const SUPPORT_NAME_RE = /(?:^supported$|^isSupported$|^supports[A-Z])/;
const STATUS_INDICATOR_COMPONENTS = new Set(["StatusBadge", "HostStatusDot", "HostStatusIcon"]);
const ALERT_COMPONENT_RE = /(?:^Alert$|^InlineAlert$|Alert$)/;

export const NO_CONNECTION_GATED_RENDER_MESSAGE =
  "Do not hide or replace cached UI when the host disconnects. Keep cached data visible, " +
  "disable host actions, and show an offline banner instead (only render an offline fallback " +
  "when cached data is absent).";

export const NO_CONNECTION_KEY_REMOUNT_MESSAGE =
  "Do not key a component on connectionEpoch or clientGeneration — reconnects and client swaps " +
  "unmount the subtree and discard local UI state.";

const UNKNOWN_OFFLINE = { value: "unknown", mentionsConnection: false };

function negateTri(value) {
  if (value === "true") return "false";
  if (value === "false") return "true";
  return "unknown";
}

function isCallTo(node, nameSet) {
  if (node?.type !== "CallExpression") return false;
  if (node.callee.type === "Identifier") return nameSet.has(node.callee.name);
  if (node.callee.type === "MemberExpression") {
    const member = staticMemberName(node.callee);
    return typeof member === "string" && nameSet.has(member);
  }
  return false;
}

function isHostSnapshotExpr(node, sourceCode, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);
  if (isCallTo(expr, HOST_SNAPSHOT_HOOK_NAMES)) return true;
  if (expr.type !== "Identifier") return false;
  const def = findDefinition(expr, sourceCode);
  return (
    def?.type === "Variable" &&
    def.parent.kind === "const" &&
    def.node.id.type === "Identifier" &&
    isHostSnapshotExpr(def.node.init, sourceCode, seen)
  );
}

function isHostClientExpr(node, sourceCode, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);
  if (isCallTo(expr, HOST_CLIENT_HOOK_NAMES)) return true;
  if (expr.type === "MemberExpression") {
    return staticMemberName(expr) === "client" && isHostSnapshotExpr(expr.object, sourceCode, seen);
  }
  if (expr.type !== "Identifier") return false;
  const def = findDefinition(expr, sourceCode);
  if (def?.type !== "Variable" || def.parent.kind !== "const") return false;
  if (def.node.id.type === "Identifier") {
    return isHostClientExpr(def.node.init, sourceCode, seen);
  }
  return (
    def.node.id.type === "ObjectPattern" &&
    patternPropertyKeyForBinding(def.node.id, expr.name) === "client" &&
    isHostSnapshotExpr(def.node.init, sourceCode, seen)
  );
}

function isMemberConnectionStatus(expr) {
  const prop = staticMemberName(expr);
  if (prop === "connectionStatus") return true;
  const obj = unwrapExpression(expr.object);
  if (prop === "host") {
    return obj?.type === "Identifier" && /(?:^state$|State$)/.test(obj.name);
  }
  if (prop === "state") {
    return obj?.type === "Identifier" && STATE_HOST_OBJECT_RE.test(obj.name);
  }
  if (prop !== "status") return false;
  if (obj?.type === "Identifier") return STATUS_HOST_OBJECT_RE.test(obj.name);
  if (obj?.type === "MemberExpression") {
    const objProp = staticMemberName(obj);
    return (
      typeof objProp === "string" && (STATUS_HOST_OBJECT_RE.test(objProp) || objProp === "host")
    );
  }
  return false;
}

function isConnectionStatusExpr(node, sourceCode, seen = new Set()) {
  const expr = unwrapExpression(node);
  if (!expr || seen.has(expr)) return false;
  seen.add(expr);
  if (isCallTo(expr, CONNECTION_STATUS_HOOK_NAMES)) return true;
  if (expr.type === "LogicalExpression" && expr.operator === "??") {
    return isConnectionStatusExpr(expr.left, sourceCode, seen);
  }
  if (expr.type === "MemberExpression") return isMemberConnectionStatus(expr);
  if (expr.type !== "Identifier") return false;
  const def = findDefinition(expr, sourceCode);
  if (def?.type === "Variable" && def.parent.kind === "const") {
    if (
      def.node.id.type === "Identifier" &&
      def.node.init &&
      isConnectionStatusExpr(def.node.init, sourceCode, seen)
    ) {
      return true;
    }
    if (
      def.node.id.type === "ObjectPattern" &&
      patternPropertyKeyForBinding(def.node.id, expr.name) === "connectionStatus"
    ) {
      return true;
    }
  }
  return CONNECTION_STATUS_NAMES.has(expr.name);
}

function matchesObjectPattern(node, pattern, matchCurrent = false) {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (expr.type === "Identifier") return pattern.test(expr.name);
  if (expr.type === "MemberExpression") {
    const prop = staticMemberName(expr);
    return (matchCurrent && prop === "current") || (typeof prop === "string" && pattern.test(prop));
  }
  return false;
}

function isEmptyRender(node) {
  const expr = unwrapExpression(node);
  if (!expr) return true;
  if (expr.type === "Literal") {
    return expr.value === null || expr.value === false || expr.value === "";
  }
  if (expr.type === "Identifier" && expr.name === "undefined") return true;
  return expr.type === "UnaryExpression" && expr.operator === "void";
}

function isFunctionNode(node) {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

function getEnclosingFunction(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (isFunctionNode(current)) return current;
  }
  return null;
}

function unwrapUseMemoBody(callNode) {
  if (
    callNode?.type !== "CallExpression" ||
    callNode.callee.type !== "Identifier" ||
    callNode.callee.name !== "useMemo"
  ) {
    return null;
  }
  const fn = callNode.arguments[0];
  if (!fn || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) {
    return null;
  }
  if (fn.body.type !== "BlockStatement") return fn.body;
  if (fn.body.body.length === 1 && fn.body.body[0].type === "ReturnStatement") {
    return fn.body.body[0].argument;
  }
  return null;
}

function evalLogicalOffline(operator, left, right, rightNode) {
  const mentionsConnection = left.mentionsConnection || right.mentionsConnection;
  if (operator === "&&") {
    if (left.value === "false" || right.value === "false") {
      return { value: "false", mentionsConnection };
    }
    if (left.value === "true" && right.value === "true") {
      return { value: "true", mentionsConnection };
    }
    return { value: "unknown", mentionsConnection };
  }
  if (operator === "||") {
    if (left.value === "true" || right.value === "true") {
      return { value: "true", mentionsConnection };
    }
    if (left.value === "false" && right.value === "false") {
      return { value: "false", mentionsConnection };
    }
    return { value: "unknown", mentionsConnection };
  }
  if (operator === "??") {
    const rightLit = unwrapExpression(rightNode);
    if (rightLit?.type === "Literal" && typeof rightLit.value === "boolean") {
      const litTri = rightLit.value ? "true" : "false";
      if (left.value === litTri) return { value: litTri, mentionsConnection: true };
    }
    return { value: "unknown", mentionsConnection };
  }
  return UNKNOWN_OFFLINE;
}

function isNullishNode(node) {
  return (
    (node?.type === "Literal" && node.value === null) ||
    (node?.type === "Identifier" && node.name === "undefined")
  );
}

function nameOfflineInfo(name) {
  if (POSITIVE_ONLINE_NAMES.has(name)) return { value: "false", mentionsConnection: true };
  if (NEGATIVE_OFFLINE_NAMES.has(name)) return { value: "true", mentionsConnection: true };
  return UNKNOWN_OFFLINE;
}

function createOfflineEvaluator(sourceCode, localPropValues) {
  function lookupLocalParamProp(def) {
    const fn = getEnclosingFunction(def.name);
    const fnProps = fn ? localPropValues.get(fn) : null;
    const param = fn?.params[0];
    if (!fnProps || param?.type !== "ObjectPattern") return null;
    const key = patternPropertyKeyForBinding(param, def.name.name);
    return typeof key === "string" && fnProps.has(key) ? fnProps.get(key) : null;
  }

  function evalBinaryOffline(expr, seen) {
    const isEq = expr.operator === "===" || expr.operator === "==";
    const isNeq = expr.operator === "!==" || expr.operator === "!=";
    if (!isEq && !isNeq) return UNKNOWN_OFFLINE;

    const pairs = [
      [unwrapExpression(expr.left), unwrapExpression(expr.right)],
      [unwrapExpression(expr.right), unwrapExpression(expr.left)],
    ];
    for (const [other, lit] of pairs) {
      if (lit?.type === "Literal" && typeof lit.value === "boolean") {
        const inner = evalOfflineInfo(other, seen);
        if (inner.value === "unknown") {
          return { value: "unknown", mentionsConnection: inner.mentionsConnection };
        }
        const matches = (inner.value === "true") === lit.value;
        return { value: isEq === matches ? "true" : "false", mentionsConnection: true };
      }
      if (
        lit?.type === "Literal" &&
        (lit.value === "online" || lit.value === "offline") &&
        isConnectionStatusExpr(other, sourceCode)
      ) {
        const matchesOffline = lit.value === "offline";
        return { value: isEq === matchesOffline ? "true" : "false", mentionsConnection: true };
      }
      if (isNullishNode(lit) && isHostClientExpr(other, sourceCode)) {
        return { value: isEq ? "true" : "false", mentionsConnection: true };
      }
    }
    return UNKNOWN_OFFLINE;
  }

  function evalMemberOffline(expr) {
    const prop = staticMemberName(expr);
    if (typeof prop !== "string") return UNKNOWN_OFFLINE;
    if (prop === "isConnected" && matchesObjectPattern(expr.object, DOM_OBJECT_RE, true)) {
      return UNKNOWN_OFFLINE;
    }
    if (
      (prop === "isOnline" || prop === "online") &&
      matchesObjectPattern(expr.object, DEVICE_OBJECT_RE)
    ) {
      return UNKNOWN_OFFLINE;
    }
    if (expr.object.type === "Identifier") {
      const def = findDefinition(expr.object, sourceCode);
      const fn = def?.type === "Parameter" ? getEnclosingFunction(def.name) : null;
      const fnProps = fn && fn.params[0] === def.name ? localPropValues.get(fn) : null;
      if (fnProps?.has(prop)) return { value: fnProps.get(prop), mentionsConnection: true };
    }
    if (prop === "client" && isHostSnapshotExpr(expr.object, sourceCode)) {
      return { value: "false", mentionsConnection: true };
    }
    return nameOfflineInfo(prop);
  }

  function evalIdentifierOffline(expr, seen) {
    const def = findDefinition(expr, sourceCode);
    if (def?.type === "Parameter") {
      const propagated = lookupLocalParamProp(def);
      if (propagated) return { value: propagated, mentionsConnection: true };
    }
    if (def?.type === "Variable" && def.parent.kind === "const") {
      if (def.node.id.type === "Identifier" && def.node.init) {
        const initInfo = evalOfflineInfo(def.node.init, seen);
        if (initInfo.mentionsConnection) return initInfo;
      } else if (def.node.id.type === "ObjectPattern") {
        const key = patternPropertyKeyForBinding(def.node.id, expr.name);
        if (typeof key === "string") {
          const keyInfo = nameOfflineInfo(key);
          if (keyInfo.mentionsConnection) return keyInfo;
        }
      }
    }
    return nameOfflineInfo(expr.name);
  }

  function evalCallOffline(expr, seen) {
    if (expr.callee.type === "Identifier" && expr.callee.name === "Boolean" && expr.arguments[0]) {
      return evalOfflineInfo(expr.arguments[0], seen);
    }
    const memoBody = unwrapUseMemoBody(expr);
    if (memoBody) return evalOfflineInfo(memoBody, seen);
    if (isCallTo(expr, CONNECTION_HOOK_NAMES) || isCallTo(expr, HOST_CLIENT_HOOK_NAMES)) {
      return { value: "false", mentionsConnection: true };
    }
    return UNKNOWN_OFFLINE;
  }

  function evalOfflineInfo(node, seen = new Set()) {
    const expr = unwrapExpression(node);
    if (!expr || seen.has(expr)) return UNKNOWN_OFFLINE;
    seen.add(expr);

    if (expr.type === "UnaryExpression" && expr.operator === "!") {
      const inner = evalOfflineInfo(expr.argument, seen);
      return { value: negateTri(inner.value), mentionsConnection: inner.mentionsConnection };
    }
    if (expr.type === "LogicalExpression") {
      return evalLogicalOffline(
        expr.operator,
        evalOfflineInfo(expr.left, seen),
        evalOfflineInfo(expr.right, seen),
        expr.right,
      );
    }
    if (expr.type === "ConditionalExpression") {
      const test = evalOfflineInfo(expr.test, seen);
      if (
        (test.value === "false" && isEmptyRender(expr.alternate)) ||
        (test.value === "true" && isEmptyRender(expr.consequent))
      ) {
        return { value: "false", mentionsConnection: true };
      }
      return { value: "unknown", mentionsConnection: test.mentionsConnection };
    }
    if (expr.type === "BinaryExpression") return evalBinaryOffline(expr, seen);
    if (expr.type === "CallExpression") return evalCallOffline(expr, seen);
    if (expr.type === "MemberExpression") return evalMemberOffline(expr);
    if (expr.type === "Identifier") return evalIdentifierOffline(expr, seen);
    return UNKNOWN_OFFLINE;
  }

  return (node) => evalOfflineInfo(node).value;
}

function visitDirectSubtree(node, visitor) {
  if (!node || typeof node !== "object" || isFunctionNode(node)) return false;
  if (visitor(node)) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || !value) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (visitDirectSubtree(item, visitor)) return true;
      }
    } else if (typeof value === "object" && visitDirectSubtree(value, visitor)) {
      return true;
    }
  }
  return false;
}

function containsDirectJsx(node) {
  return visitDirectSubtree(
    node,
    (current) => current.type === "JSXElement" || current.type === "JSXFragment",
  );
}

function collectDirectReturns(node) {
  const returns = [];
  visitDirectSubtree(node, (current) => {
    if (current.type === "ReturnStatement") returns.push(current);
    return false;
  });
  return returns;
}

function isRenderFunction(fnNode) {
  if (fnNode.body.type !== "BlockStatement") return containsDirectJsx(fnNode.body);
  if (!containsDirectJsx(fnNode.body)) return false;
  return collectDirectReturns(fnNode.body).some(
    (ret) => ret.argument && !isEmptyRender(ret.argument),
  );
}

function isAbsenceLiteral(node) {
  return (
    (node?.type === "Literal" &&
      (node.value === null || node.value === false || node.value === 0)) ||
    (node?.type === "Identifier" && node.name === "undefined")
  );
}

function isAbsenceCondition(node) {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (expr.type === "UnaryExpression" && expr.operator === "!") return true;
  if (expr.type === "BinaryExpression") {
    if (expr.operator !== "===" && expr.operator !== "==") return false;
    return (
      isAbsenceLiteral(unwrapExpression(expr.left)) ||
      isAbsenceLiteral(unwrapExpression(expr.right))
    );
  }
  if (expr.type === "LogicalExpression" && (expr.operator === "||" || expr.operator === "&&")) {
    return isAbsenceCondition(expr.left) || isAbsenceCondition(expr.right);
  }
  return false;
}

function hasDataAbsenceEnclosingIf(node, fnNode, evalOffline) {
  let child = node;
  for (let current = node.parent; current && current !== fnNode; current = current.parent) {
    if (
      current.type === "IfStatement" &&
      current.consequent === child &&
      evalOffline(current.test) === "unknown" &&
      isAbsenceCondition(current.test)
    ) {
      return true;
    }
    child = current;
  }
  return false;
}

function identifierOrMemberName(node) {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "MemberExpression") return staticMemberName(node);
  return null;
}

function binaryHasFaultLiteral(expr) {
  const left = unwrapExpression(expr.left);
  const right = unwrapExpression(expr.right);
  return (
    (left?.type === "Literal" &&
      typeof left.value === "string" &&
      FAULT_NAME_RE.test(left.value)) ||
    (right?.type === "Literal" &&
      typeof right.value === "string" &&
      FAULT_NAME_RE.test(right.value))
  );
}

function isFaultOrUnsupportedPredicate(node) {
  const expr = unwrapExpression(node);
  if (!expr) return false;
  if (expr.type === "UnaryExpression" && expr.operator === "!") {
    const name = identifierOrMemberName(unwrapExpression(expr.argument));
    return typeof name === "string" && SUPPORT_NAME_RE.test(name);
  }
  const directName = identifierOrMemberName(expr);
  if (typeof directName === "string") return FAULT_NAME_RE.test(directName);
  if (expr.type === "BinaryExpression") {
    return (
      binaryHasFaultLiteral(expr) ||
      isFaultOrUnsupportedPredicate(expr.left) ||
      isFaultOrUnsupportedPredicate(expr.right)
    );
  }
  if (expr.type === "LogicalExpression") {
    return isFaultOrUnsupportedPredicate(expr.left) || isFaultOrUnsupportedPredicate(expr.right);
  }
  return false;
}

function isOnlineFaultGuard(testNode, evalOffline) {
  const expr = unwrapExpression(testNode);
  if (expr?.type !== "LogicalExpression" || expr.operator !== "&&") return false;
  const leftVal = evalOffline(expr.left);
  const rightVal = evalOffline(expr.right);
  return (
    (leftVal === "false" && rightVal === "unknown" && isFaultOrUnsupportedPredicate(expr.right)) ||
    (rightVal === "false" && leftVal === "unknown" && isFaultOrUnsupportedPredicate(expr.left))
  );
}

function statementAlwaysReturns(node) {
  if (!node) return false;
  if (node.type === "ReturnStatement") return true;
  if (node.type === "BlockStatement") return node.body.some(statementAlwaysReturns);
  if (node.type === "IfStatement") {
    return statementAlwaysReturns(node.consequent) && statementAlwaysReturns(node.alternate);
  }
  return false;
}

function jsxElementName(node) {
  const expr = unwrapExpression(node);
  if (expr?.type !== "JSXElement") return null;
  const name = expr.openingElement?.name;
  return name?.type === "JSXIdentifier" ? name.name : null;
}

function isStatusIndicatorJsx(node) {
  const name = jsxElementName(node);
  return name !== null && STATUS_INDICATOR_COMPONENTS.has(name);
}

function isAlertOnlyJsx(node) {
  const name = jsxElementName(node);
  return name !== null && ALERT_COMPONENT_RE.test(name);
}

function isContentReturn(ret) {
  return ret.argument && !isEmptyRender(ret.argument) && !isAlertOnlyJsx(ret.argument);
}

function hasNonEmptyNonAlertFallthrough(ifNode) {
  if (ifNode.alternate && collectDirectReturns(ifNode.alternate).some(isContentReturn)) {
    return true;
  }
  if (ifNode.parent?.type !== "BlockStatement") return false;
  const siblings = ifNode.parent.body;
  for (let i = siblings.indexOf(ifNode) + 1; i < siblings.length; i += 1) {
    if (collectDirectReturns(siblings[i]).some(isContentReturn)) return true;
  }
  return false;
}

function identifierReferencesRemountKey(node, sourceCode, seen) {
  if (REMOUNT_KEY_NAMES.has(node.name)) return true;
  if (isPropertyName(node)) return false;
  const def = findDefinition(node, sourceCode);
  if (def?.type !== "Variable" || def.parent.kind !== "const") return false;
  if (def.node.id.type === "Identifier" && def.node.init) {
    return referencesRemountKey(def.node.init, sourceCode, seen);
  }
  if (def.node.id.type === "ObjectPattern") {
    const key = patternPropertyKeyForBinding(def.node.id, node.name);
    return typeof key === "string" && REMOUNT_KEY_NAMES.has(key);
  }
  return false;
}

function referencesRemountKey(node, sourceCode, seen = new Set()) {
  if (!node || typeof node !== "object" || seen.has(node) || isFunctionNode(node)) return false;
  seen.add(node);
  if (node.type === "Identifier") {
    return identifierReferencesRemountKey(node, sourceCode, seen);
  }
  return visitDirectSubtree(node, (child) =>
    child === node
      ? false
      : child.type === "Identifier" && identifierReferencesRemountKey(child, sourceCode, seen),
  );
}

function collectLocalFunctions(programNode) {
  const localFns = new Map();
  for (const stmt of programNode.body) {
    if (stmt.type === "FunctionDeclaration" && stmt.id) {
      localFns.set(stmt.id.name, stmt);
    } else if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations) {
        if (
          decl.id.type === "Identifier" &&
          decl.init &&
          (decl.init.type === "ArrowFunctionExpression" || decl.init.type === "FunctionExpression")
        ) {
          localFns.set(decl.id.name, decl.init);
        }
      }
    }
  }
  return localFns;
}

function extractJsxPropEntries(openingElement) {
  const entries = [];
  for (const attr of openingElement.attributes) {
    if (
      attr.type === "JSXAttribute" &&
      attr.name?.type === "JSXIdentifier" &&
      attr.value?.type === "JSXExpressionContainer"
    ) {
      entries.push([attr.name.name, attr.value.expression]);
    }
  }
  return entries;
}

function extractObjectPropEntries(objectExpr) {
  const entries = [];
  for (const prop of objectExpr.properties) {
    if (prop.type === "Property" && !prop.computed) {
      entries.push([propertyName(prop.key), prop.value]);
    }
  }
  return entries;
}

function resolvesToLocalFunction(identNode, fnNode, sourceCode) {
  const def = findDefinition(identNode, sourceCode);
  return Boolean(def) && (def.node === fnNode || def.node === fnNode.parent);
}

function resolveLocalCallSite(node, localFns, sourceCode) {
  if (node.type === "JSXOpeningElement" && node.name?.type === "JSXIdentifier") {
    const fnNode = localFns.get(node.name.name);
    return fnNode && resolvesToLocalFunction(node.name, fnNode, sourceCode)
      ? { fnNode, entries: extractJsxPropEntries(node) }
      : null;
  }
  if (
    node.type === "CallExpression" &&
    node.callee.type === "Identifier" &&
    node.arguments[0]?.type === "ObjectExpression"
  ) {
    const fnNode = localFns.get(node.callee.name);
    return fnNode && resolvesToLocalFunction(node.callee, fnNode, sourceCode)
      ? { fnNode, entries: extractObjectPropEntries(node.arguments[0]) }
      : null;
  }
  return null;
}

function recordCallSiteProps(node, localFns, sourceCode, callProps, callCounts) {
  const site = resolveLocalCallSite(node, localFns, sourceCode);
  if (!site) return;
  const { fnNode, entries } = site;
  callCounts.set(fnNode, (callCounts.get(fnNode) ?? 0) + 1);
  let propMap = callProps.get(fnNode);
  if (!propMap) {
    propMap = new Map();
    callProps.set(fnNode, propMap);
  }
  for (const [name, expr] of entries) {
    let list = propMap.get(name);
    if (!list) {
      list = [];
      propMap.set(name, list);
    }
    list.push(expr);
  }
}

function walkAst(node, onNode) {
  if (!node || typeof node !== "object") return;
  onNode(node);
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || !value) continue;
    if (Array.isArray(value)) {
      for (const item of value) walkAst(item, onNode);
    } else if (typeof value === "object") {
      walkAst(value, onNode);
    }
  }
}

function consensusOfflineValue(exprs, evalOffline) {
  let consensus = null;
  for (const expr of exprs) {
    const val = evalOffline(expr);
    if (val === "unknown") return null;
    if (consensus === null) consensus = val;
    else if (consensus !== val) return null;
  }
  return consensus;
}

// Propagate connection-state prop values across same-file non-exported helper components.
function collectLocalPropValues(programNode, sourceCode) {
  const localFns = collectLocalFunctions(programNode);
  const callProps = new Map();
  const callCounts = new Map();
  walkAst(programNode, (node) =>
    recordCallSiteProps(node, localFns, sourceCode, callProps, callCounts),
  );

  const localPropValues = new Map();
  const evalOffline = createOfflineEvaluator(sourceCode, localPropValues);

  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const [fnNode, propMap] of callProps) {
      const totalCalls = callCounts.get(fnNode) ?? 0;
      for (const [propName, exprs] of propMap) {
        if (exprs.length !== totalCalls) continue;
        const consensus = consensusOfflineValue(exprs, evalOffline);
        if (!consensus) continue;
        let fnMap = localPropValues.get(fnNode);
        if (!fnMap) {
          fnMap = new Map();
          localPropValues.set(fnNode, fnMap);
        }
        if (fnMap.get(propName) !== consensus) {
          fnMap.set(propName, consensus);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return localPropValues;
}

const noConnectionGatedRender = {
  create(context) {
    const sourceCode = context.sourceCode;
    let evalOffline = () => "unknown";

    return {
      Program(node) {
        evalOffline = createOfflineEvaluator(sourceCode, collectLocalPropValues(node, sourceCode));
      },

      IfStatement(node) {
        const fn = getEnclosingFunction(node);
        if (!fn || !isRenderFunction(fn)) return;
        if (hasDataAbsenceEnclosingIf(node, fn, evalOffline)) return;
        if (!statementAlwaysReturns(node.consequent)) return;

        const offlineVal = evalOffline(node.test);
        if (offlineVal === "unknown") return;

        const consequentReturns = collectDirectReturns(node.consequent);
        const consequentIsEmpty =
          consequentReturns.length > 0 &&
          consequentReturns.every((ret) => !ret.argument || isEmptyRender(ret.argument));

        if (offlineVal === "true") {
          if (consequentIsEmpty || hasNonEmptyNonAlertFallthrough(node)) {
            context.report({ node, message: NO_CONNECTION_GATED_RENDER_MESSAGE });
          }
          return;
        }

        if (!consequentIsEmpty && !isOnlineFaultGuard(node.test, evalOffline)) {
          context.report({ node, message: NO_CONNECTION_GATED_RENDER_MESSAGE });
        }
      },

      ConditionalExpression(node) {
        const fn = getEnclosingFunction(node);
        if (fn && hasDataAbsenceEnclosingIf(node, fn, evalOffline)) return;
        if (!containsDirectJsx(node.consequent) && !containsDirectJsx(node.alternate)) return;

        const offlineVal = evalOffline(node.test);
        if (offlineVal === "unknown") return;

        const onlineBranch = offlineVal === "false" ? node.consequent : node.alternate;
        if (isEmptyRender(onlineBranch) || isStatusIndicatorJsx(onlineBranch)) return;
        if (offlineVal === "false" && isOnlineFaultGuard(node.test, evalOffline)) return;

        context.report({ node, message: NO_CONNECTION_GATED_RENDER_MESSAGE });
      },

      LogicalExpression(node) {
        if (node.operator !== "&&") return;
        const fn = getEnclosingFunction(node);
        if (fn && hasDataAbsenceEnclosingIf(node, fn, evalOffline)) return;
        if (
          !containsDirectJsx(node.right) ||
          isEmptyRender(node.right) ||
          isStatusIndicatorJsx(node.right)
        ) {
          return;
        }

        const offlineVal = evalOffline(node.left);
        if (offlineVal !== "false" || isOnlineFaultGuard(node.left, evalOffline)) return;

        context.report({ node, message: NO_CONNECTION_GATED_RENDER_MESSAGE });
      },

      JSXAttribute(node) {
        if (node.name?.type !== "JSXIdentifier" || node.name.name !== "key") return;
        if (node.value?.type !== "JSXExpressionContainer") return;
        if (referencesRemountKey(node.value.expression, sourceCode)) {
          context.report({ node, message: NO_CONNECTION_KEY_REMOUNT_MESSAGE });
        }
      },
    };
  },
};

export default {
  meta: { name: "paseo" },
  rules: {
    "no-connection-gated-render": noConnectionGatedRender,
    "no-connection-in-query-key": noConnectionInQueryKey,
    "no-raw-pid-liveness-assert": noRawPidLivenessAssert,
    "no-raw-pressable": noRawPressable,
    "no-raw-settings-row": noRawSettingsRow,
    "no-raw-settings-section": noRawSettingsSection,
    "no-raw-temp-fs": noRawTempFs,
    "no-raw-text-input": noRawTextInput,
    "no-raw-window-geometry": noRawWindowGeometry,
    "no-side-safe-area-insets": noSideSafeAreaInsets,
    "no-sync-io": noSyncIo,
    "require-poll-timeout": requirePollTimeout,
    "rich-text-boundary": richTextBoundary,
    "sf-symbol-boundary": sfSymbolBoundary,
  },
};
