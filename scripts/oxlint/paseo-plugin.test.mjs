import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const oxlintBin = path.join(repoRoot, "node_modules/.bin/oxlint");
const pluginPath = path.join(repoRoot, "scripts/oxlint/paseo-plugin.mjs");

function lint(source, rule = "paseo/no-raw-pressable", options, filename = "probe.tsx") {
  const config = JSON.stringify({
    jsPlugins: [pluginPath],
    rules: { [rule]: options ? ["error", options] : "error" },
  });
  return lintWithConfig(source, config, filename);
}

function lintWithConfig(source, config, filename) {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-oxlint-"));
  try {
    writeFileSync(path.join(dir, ".oxlintrc.json"), config);
    mkdirSync(path.dirname(path.join(dir, filename)), { recursive: true });
    writeFileSync(path.join(dir, filename), source);
    const result = spawnSync(oxlintBin, ["-c", ".oxlintrc.json", filename], {
      cwd: dir,
      encoding: "utf8",
    });
    return { failed: result.status !== 0, output: result.stdout + result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a raw Pressable from react-native is reported", () => {
  const result = lint(
    'import { Pressable, View } from "react-native";\nexport { Pressable, View };\n',
  );
  assert.equal(result.failed, true);
  assert.match(result.output, /no-raw-pressable/);
});

test("an aliased gesture-handler touchable is reported", () => {
  const result = lint(
    'import { TouchableOpacity as Tap } from "react-native-gesture-handler";\nexport { Tap };\n',
  );
  assert.equal(result.failed, true);
  assert.match(result.output, /no-raw-pressable/);
});

test("press primitives and pressable types are allowed", () => {
  const result = lint(
    'import { View, type PressableProps } from "react-native";\n' +
      'import { ToolbarButton } from "@/components/ui/pane-content-toolbar";\n' +
      "export type Props = PressableProps;\nexport { View, ToolbarButton };\n",
  );
  assert.equal(result.failed, false, result.output);
});

test("raw EditingTextInput value imports are reported", () => {
  const result = lint(
    'import { EditingTextInput } from "@/components/ui/text-input";\nexport { EditingTextInput };\n',
    "paseo/no-raw-text-input",
  );
  assert.equal(result.failed, true);
  assert.match(result.output, /no-raw-text-input/);
  assert.match(result.output, /FormTextInput/);
});

test("aliased, namespace, and SheetAwareTextInput imports are reported", () => {
  const aliased = lint(
    'import { EditingTextInput as TextInput } from "@/components/ui/text-input";\nexport { TextInput };\n',
    "paseo/no-raw-text-input",
  );
  assert.equal(aliased.failed, true);
  assert.match(aliased.output, /no-raw-text-input/);

  const namespace = lint(
    'import * as Inputs from "@/components/ui/text-input";\nexport { Inputs };\n',
    "paseo/no-raw-text-input",
  );
  assert.equal(namespace.failed, true);
  assert.match(namespace.output, /no-raw-text-input/);

  const sheetAware = lint(
    'import { SheetAwareTextInput } from "@/components/ui/text-input/sheet-aware";\nexport { SheetAwareTextInput };\n',
    "paseo/no-raw-text-input",
  );
  assert.equal(sheetAware.failed, true);
  assert.match(sheetAware.output, /no-raw-text-input/);
});

test("type-only EditingTextInputHandle imports and FormTextInput imports are allowed", () => {
  const result = lint(
    'import type { EditingTextInputHandle } from "@/components/ui/text-input";\n' +
      'import { type EditingTextInputProps } from "@/components/ui/text-input";\n' +
      'import { FormTextInput } from "@/components/ui/form-field";\n' +
      "export type Handle = EditingTextInputHandle;\nexport type Props = EditingTextInputProps;\nexport { FormTextInput };\n",
    "paseo/no-raw-text-input",
  );
  assert.equal(result.failed, false, result.output);
});

test("repository config enforces no-raw-text-input outside components/ui and bespoke allowlist", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const source =
    'import { EditingTextInput } from "@/components/ui/text-input";\nexport { EditingTextInput };\n';
  const rejected = lintWithConfig(source, config, "packages/app/src/screens/probe-form.tsx");
  assert.equal(rejected.failed, true, rejected.output);
  assert.match(rejected.output, /no-raw-text-input/);

  for (const filename of [
    "packages/app/src/components/ui/probe-field.tsx",
    "packages/app/src/composer/input/input.tsx",
    "packages/app/src/screens/probe-form.test.tsx",
  ]) {
    const allowed = lintWithConfig(source, config, filename);
    assert.equal(allowed.failed, false, allowed.output);
  }
});

for (const source of [
  'import { readFileSync as read } from "node:fs"; export { read };',
  'import { execSync } from "child_process"; export { execSync };',
  'import fs from "node:fs"; export const read = fs.readFileSync;',
  'import { default as fs } from "node:fs"; export const read = fs.readFileSync;',
  'import fs = require("node:fs"); export const read = fs.readFileSync;',
  'import * as fs from "fs"; export const read = fs["readFileSync"];',
  'import cp from "node:child_process"; export const run = cp.spawnSync;',
  'const { readFileSync: read } = require("node:fs"); export { read };',
  'const fs = require("fs"); export const read = fs.readFileSync;',
  'export const run = require("node:child_process").execFileSync;',
  'import fs from "node:fs"; const other = fs; export const read = other.statSync;',
  'export { readFileSync as read } from "node:fs";',
  'export const read = (await import("node:fs")).readFileSync;',
]) {
  test(`sync IO is reported: ${source}`, () => {
    const result = lint(source, "paseo/no-sync-io");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /Synchronous Node IO/);
  });
}

test("async IO, types, unrelated methods and shadowed namespaces are allowed", () => {
  const result = lint(
    'import fs from "node:fs"; import { readFile } from "node:fs/promises";\n' +
      'import type { readFileSync } from "node:fs";\n' +
      "export const read = readFile; export const asyncRead = fs.promises.readFile;\n" +
      "export function unrelated(fs: { readFileSync(): void }) { fs.readFileSync(); }\n" +
      "export type Reader = typeof readFileSync;\n",
    "paseo/no-sync-io",
  );
  assert.equal(result.failed, false, result.output);
});

test("sync IO exceptions allow only named APIs in the named server module", () => {
  const options = { allow: { "server/startup.ts": ["readFileSync"] } };
  const source = 'import { readFileSync } from "node:fs"; export { readFileSync };';
  const allowed = lint(
    source,
    "paseo/no-sync-io",
    options,
    "packages/server/src/server/startup.ts",
  );
  assert.equal(allowed.failed, false, allowed.output);
  const otherFile = lint(
    source,
    "paseo/no-sync-io",
    options,
    "packages/server/src/server/session.ts",
  );
  assert.equal(otherFile.failed, true, otherFile.output);
  assert.match(otherFile.output, /Synchronous Node IO/);
  const otherApi = lint(
    'import fs from "node:fs"; export const read = fs.statSync;',
    "paseo/no-sync-io",
    options,
    "packages/server/src/server/startup.ts",
  );
  assert.equal(otherApi.failed, true, otherApi.output);
  assert.match(otherApi.output, /Synchronous Node IO/);
});

test("repository config guards request paths while allowing startup APIs and test fixtures", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const source = 'import { existsSync } from "node:fs"; export const probe = existsSync;';
  const request = lintWithConfig(source, config, "packages/server/src/server/probe.ts");
  assert.equal(request.failed, true, request.output);
  assert.match(request.output, /Synchronous Node IO/);
  for (const filename of [
    "packages/server/src/server/config.ts",
    "packages/server/src/server/probe.test.ts",
    "packages/app/src/probe.ts",
  ]) {
    const result = lintWithConfig(source, config, filename);
    assert.equal(result.failed, false, result.output);
  }
});

test("sync IO exceptions must be removed when a module stops using the API", () => {
  const result = lint(
    'import { readFile } from "node:fs/promises"; export const read = readFile;',
    "paseo/no-sync-io",
    { allow: { "server/startup.ts": ["readFileSync"] } },
    "packages/server/src/server/startup.ts",
  );
  assert.equal(result.failed, true, result.output);
  assert.match(result.output, /Remove the unused sync IO exception for readFileSync/);
});

for (const source of [
  'import { settingsStyles } from "@/styles/settings"; export const s = settingsStyles.row;',
  'import { settingsStyles } from "@/styles/settings"; export const s = settingsStyles.rowContent;',
  'import { settingsStyles } from "@/styles/settings"; export const s = settingsStyles.rowTitle;',
  'import { settingsStyles } from "@/styles/settings"; export const s = settingsStyles.rowHint;',
  'import { settingsStyles as s } from "@/styles/settings"; export const r = s["row"];',
  'import { settingsStyles } from "@/styles/settings"; const alias = settingsStyles; export const { rowTitle } = alias;',
]) {
  test(`raw settings row style usage is reported: ${source}`, () => {
    const result = lint(source, "paseo/no-raw-settings-row");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-raw-settings-row/);
    assert.match(result.output, /SettingsRow/);
  });
}

test("non-row settingsStyles tokens and shadowed identifiers are allowed", () => {
  const result = lint(
    'import { settingsStyles } from "@/styles/settings";\n' +
      "export const card = settingsStyles.card;\n" +
      "export const border = settingsStyles.rowBorder;\n" +
      "export const err = settingsStyles.rowError;\n" +
      "export function unrelated(settingsStyles: { row: number }) { return settingsStyles.row; }\n",
    "paseo/no-raw-settings-row",
  );
  assert.equal(result.failed, false, result.output);
});

test("re-adding raw row keys in packages/app/src/styles/settings.ts is reported", () => {
  const result = lint(
    "export const settingsStyles = { card: {}, row: {} };\n",
    "paseo/no-raw-settings-row",
    undefined,
    "packages/app/src/styles/settings.ts",
  );
  assert.equal(result.failed, true, result.output);
  assert.match(result.output, /no-raw-settings-row/);
});

test("hand-rolled horizontal space-between row styles and createCardRowGeometry are reported in settings screens", () => {
  const handRolled = lint(
    'export const styles = { customRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" } };\n',
    "paseo/no-raw-settings-row",
    undefined,
    "packages/app/src/screens/settings/appearance/custom-section.tsx",
  );
  assert.equal(handRolled.failed, true, handRolled.output);
  assert.match(handRolled.output, /no-raw-settings-row/);

  const cardRowHelper = lint(
    'import { createCardRowGeometry } from "@/components/ui/control-geometry";\nexport { createCardRowGeometry };\n',
    "paseo/no-raw-settings-row",
    undefined,
    "packages/app/src/screens/settings/custom-section.tsx",
  );
  assert.equal(cardRowHelper.failed, true, cardRowHelper.output);
  assert.match(cardRowHelper.output, /no-raw-settings-row/);

  const nonSettings = lint(
    'import { createCardRowGeometry } from "@/components/ui/control-geometry";\n' +
      'export const styles = { row: { flexDirection: "row", justifyContent: "space-between" }, createCardRowGeometry };\n',
    "paseo/no-raw-settings-row",
    undefined,
    "packages/app/src/plugins/gallery/custom-row.tsx",
  );
  assert.equal(nonSettings.failed, false, nonSettings.output);
});

test("repository config enforces no-raw-settings-row across packages/app/src with zero burn-down", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const source =
    'import { settingsStyles } from "@/styles/settings";\nexport const s = settingsStyles.row;\n';
  for (const filename of [
    "packages/app/src/screens/settings/probe.tsx",
    "packages/app/src/components/settings/probe.tsx",
  ]) {
    const rejected = lintWithConfig(source, config, filename);
    assert.equal(rejected.failed, true, rejected.output);
    assert.match(rejected.output, /no-raw-settings-row/);
  }
});

for (const source of [
  'import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store"; export { useActiveWorkspaceSelection };',
  'import { useActiveWorkspaceRef } from "@/stores/navigation-active-workspace-store"; export { useActiveWorkspaceRef };',
  'import { useActiveWorkspaceArchive } from "@/hooks/use-active-workspace-archive"; export { useActiveWorkspaceArchive };',
  'import { getFocusedWorkspaceSelection } from "@/navigation/workspace-route-navigation"; export { getFocusedWorkspaceSelection };',
  'import { useLocalSearchParams } from "expo-router"; export { useLocalSearchParams };',
  'import { usePathname } from "expo-router"; export { usePathname };',
  'export { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";',
  'import * as Router from "expo-router"; export function read() { return Router.useLocalSearchParams(); }',
  'import * as Router from "expo-router"; const r = Router; export function read() { return r["usePathname"](); }',
  'import * as Active from "@/stores/navigation-active-workspace-store"; const { useActiveWorkspaceRef } = Active; export { useActiveWorkspaceRef };',
  'import * as Archive from "@/hooks/use-active-workspace-archive"; export const read = Archive.useActiveWorkspaceArchive;',
]) {
  test(`active workspace / route import below deck is reported: ${source}`, () => {
    const result = lint(source, "paseo/no-active-workspace-below-deck");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-active-workspace-below-deck/);
    assert.match(result.output, /WorkspaceRef/);
  });
}

for (const source of [
  "export function key(serverId: string, workspaceId: string) { return `${serverId}:${workspaceId}`; }",
  "export function key(normalizedServerId: string, normalizedWorkspaceId: string) { return `prefix:${normalizedServerId}:${normalizedWorkspaceId}:tab`; }",
  "export function key(ref: { serverId: string; workspaceId: string }) { return `${ref.serverId}:${ref.workspaceId}`; }",
  'export function key(serverId: string, workspaceId: string | null) { return `${serverId}:${workspaceId ?? ""}`; }',
]) {
  test(`inline workspace key template below deck is reported: ${source}`, () => {
    const result = lint(source, "paseo/no-active-workspace-below-deck");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-active-workspace-below-deck/);
    assert.match(result.output, /WorkspaceRef\.key/);
  });
}

test("WorkspaceRef usage, type-only imports, and non-workspace key templates are allowed below deck", () => {
  const result = lint(
    'import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";\n' +
      'import * as Router from "expo-router";\n' +
      'import { useWorkspaceRef } from "@/workspace/context";\n' +
      "export type Selection = ActiveWorkspaceSelection;\n" +
      "export const Link = Router.Link;\n" +
      "export function shadowed(Router: { usePathname(): string }) { return Router.usePathname(); }\n" +
      "export function keys(serverId: string, agentId: string, tabId: string) {\n" +
      "  const ref = useWorkspaceRef();\n" +
      "  return [`${ref.key}:${tabId}`, `${serverId}:${agentId}`];\n" +
      "}\n",
    "paseo/no-active-workspace-below-deck",
  );
  assert.equal(result.failed, false, result.output);
});

test("repository config enforces no-active-workspace-below-deck in workspace subtree only", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const source =
    'import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";\n' +
    "export { useActiveWorkspaceSelection };\n";
  for (const filename of [
    "packages/app/src/screens/workspace/probe.tsx",
    "packages/app/src/panels/probe.tsx",
    "packages/app/src/composer/probe.tsx",
    "packages/app/src/agent-stream/probe.tsx",
  ]) {
    const rejected = lintWithConfig(source, config, filename);
    assert.equal(rejected.failed, true, rejected.output);
    assert.match(rejected.output, /no-active-workspace-below-deck/);
  }
  for (const filename of [
    "packages/app/src/app/_layout.tsx",
    "packages/app/src/command-center/probe.tsx",
    "packages/app/src/shell-layout/probe.ts",
  ]) {
    const allowed = lintWithConfig(source, config, filename);
    assert.equal(allowed.failed, false, allowed.output);
  }
});
