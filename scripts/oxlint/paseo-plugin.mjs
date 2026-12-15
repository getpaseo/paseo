// Repo-specific oxlint rules. Each rule is its own name, so its burn-down list in .oxlintrc.json
// is one override that cannot interact with the `no-restricted-imports` burn-downs.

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

const FORBIDDEN_ACTIVE_WORKSPACE_IMPORTS = new Set([
  "useActiveWorkspaceSelection",
  "useActiveWorkspaceRef",
  "useActiveWorkspaceArchive",
  "getFocusedWorkspaceSelection",
  "useLocalSearchParams",
  "usePathname",
]);

export const NO_ACTIVE_WORKSPACE_BELOW_DECK_MESSAGE =
  "Code below the workspace deck must use its enclosing WorkspaceRef (from props or " +
  "useWorkspaceRef()), not route or global active-workspace readers.";

export const NO_INLINE_WORKSPACE_KEY_MESSAGE =
  "Do not build a workspace key with a template literal. Use WorkspaceRef.key (from props, " +
  "useWorkspaceRef(), or workspaceRef()/parseWorkspaceRef() in @/workspace/ref).";

function extractNamedExpression(node) {
  if (!node) return null;
  if (node.type === "ChainExpression") return extractNamedExpression(node.expression);
  if (node.type === "TSNonNullExpression" || node.type === "TSAsExpression") {
    return extractNamedExpression(node.expression);
  }
  if (node.type === "LogicalExpression") {
    return extractNamedExpression(node.left) ?? extractNamedExpression(node.right);
  }
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && (!node.computed || node.property.type === "Literal")) {
    const name = propertyName(node.property);
    return typeof name === "string" ? name : null;
  }
  return null;
}

function isNamespaceImport(definition) {
  return (
    definition?.type === "ImportBinding" && definition.node.type === "ImportNamespaceSpecifier"
  );
}

function isForbiddenWorkspaceNamespace(node, sourceCode, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type === "AwaitExpression") {
    return isForbiddenWorkspaceNamespace(node.argument, sourceCode, seen);
  }
  if (node.type !== "Identifier") return false;
  const definition = findDefinition(node, sourceCode);
  if (isNamespaceImport(definition)) return true;
  return (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier" &&
    isForbiddenWorkspaceNamespace(definition.node.init, sourceCode, seen)
  );
}

const noActiveWorkspaceBelowDeck = {
  create(context) {
    return {
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        for (const specifier of node.specifiers) {
          if (
            specifier.type === "ImportSpecifier" &&
            specifier.importKind !== "type" &&
            FORBIDDEN_ACTIVE_WORKSPACE_IMPORTS.has(propertyName(specifier.imported))
          ) {
            context.report({ node: specifier, message: NO_ACTIVE_WORKSPACE_BELOW_DECK_MESSAGE });
          }
        }
      },
      ExportNamedDeclaration(node) {
        if (node.exportKind === "type" || !node.source) return;
        for (const specifier of node.specifiers) {
          if (
            specifier.exportKind !== "type" &&
            FORBIDDEN_ACTIVE_WORKSPACE_IMPORTS.has(propertyName(specifier.local))
          ) {
            context.report({ node: specifier, message: NO_ACTIVE_WORKSPACE_BELOW_DECK_MESSAGE });
          }
        }
      },
      MemberExpression(node) {
        if (node.computed && node.property.type !== "Literal") return;
        const name = propertyName(node.property);
        if (typeof name !== "string" || !FORBIDDEN_ACTIVE_WORKSPACE_IMPORTS.has(name)) return;
        if (isForbiddenWorkspaceNamespace(node.object, context.sourceCode)) {
          context.report({ node: node.property, message: NO_ACTIVE_WORKSPACE_BELOW_DECK_MESSAGE });
        }
      },
      VariableDeclarator(node) {
        if (
          node.id.type !== "ObjectPattern" ||
          !isForbiddenWorkspaceNamespace(node.init, context.sourceCode)
        ) {
          return;
        }
        for (const property of node.id.properties) {
          if (
            property.type === "Property" &&
            FORBIDDEN_ACTIVE_WORKSPACE_IMPORTS.has(propertyName(property.key))
          ) {
            context.report({ node: property, message: NO_ACTIVE_WORKSPACE_BELOW_DECK_MESSAGE });
          }
        }
      },
      TemplateLiteral(node) {
        for (let index = 0; index + 1 < node.expressions.length; index += 1) {
          if (node.quasis[index + 1]?.value.raw !== ":") continue;
          const leftName = extractNamedExpression(node.expressions[index]);
          const rightName = extractNamedExpression(node.expressions[index + 1]);
          if (
            leftName &&
            rightName &&
            /serverid$/i.test(leftName) &&
            /workspaceid$/i.test(rightName)
          ) {
            context.report({ node, message: NO_INLINE_WORKSPACE_KEY_MESSAGE });
            return;
          }
        }
      },
    };
  },
};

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

function propertyName(node) {
  return node.type === "Identifier" ? node.name : node.value;
}

function findDefinition(node, sourceCode) {
  let scope = sourceCode.getScope(node);
  while (scope && !scope.set.has(node.name)) scope = scope.upper;
  return scope?.set.get(node.name)?.defs[0];
}

function isIoNamespaceImport(definition) {
  if (definition?.node.type === "TSImportEqualsDeclaration") {
    return SYNC_IO_MODULES.has(definition.node.moduleReference.expression?.value);
  }
  if (definition?.type !== "ImportBinding") return false;
  return (
    (definition.node.type !== "ImportSpecifier" ||
      propertyName(definition.node.imported) === "default") &&
    SYNC_IO_MODULES.has(definition.parent.source.value)
  );
}

// Follow only immutable namespace aliases. Resolve bindings rather than spelling so a parameter
// named `fs` is not mistaken for the imported namespace.
function isIoNamespace(node, sourceCode, seen = new Set()) {
  if (!node || seen.has(node)) return false;
  seen.add(node);
  if (node.type === "AwaitExpression") return isIoNamespace(node.argument, sourceCode, seen);
  if (node.type === "ImportExpression") return SYNC_IO_MODULES.has(node.source.value);
  if (node.type === "CallExpression") {
    return (
      node.callee.type === "Identifier" &&
      node.callee.name === "require" &&
      SYNC_IO_MODULES.has(node.arguments[0]?.value)
    );
  }
  if (node.type !== "Identifier") return false;
  const definition = findDefinition(node, sourceCode);
  if (isIoNamespaceImport(definition)) return true;
  return (
    definition?.type === "Variable" &&
    definition.parent.kind === "const" &&
    definition.node.id.type === "Identifier" &&
    isIoNamespace(definition.node.init, sourceCode, seen)
  );
}

const noSyncIo = {
  meta: {
    schema: [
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
    ],
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const relativeFile = filename.split("/packages/server/src/")[1];
    const allowed = new Set(context.options[0]?.allow?.[relativeFile] ?? []);
    const unused = new Set(allowed);
    function check(node, name) {
      if (typeof name !== "string" || !name.endsWith("Sync")) return;
      if (allowed.has(name)) {
        unused.delete(name);
        return;
      }
      context.report({
        node,
        message: `Synchronous Node IO (${name}) blocks the daemon event loop. Use an asynchronous capability at the owning module boundary.`,
      });
    }
    return {
      "Program:exit"(node) {
        for (const name of unused) {
          context.report({ node, message: `Remove the unused sync IO exception for ${name}.` });
        }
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
        if (isIoNamespace(node.object, context.sourceCode)) {
          check(node.property, name);
        }
      },
      VariableDeclarator(node) {
        if (node.id.type !== "ObjectPattern" || !isIoNamespace(node.init, context.sourceCode)) {
          return;
        }
        for (const property of node.id.properties) {
          if (property.type === "Property") check(property, propertyName(property.key));
        }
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

export default {
  meta: { name: "paseo" },
  rules: {
    "no-active-workspace-below-deck": noActiveWorkspaceBelowDeck,
    "no-raw-pressable": noRawPressable,
    "no-raw-settings-row": noRawSettingsRow,
    "no-raw-text-input": noRawTextInput,
    "no-sync-io": noSyncIo,
  },
};
