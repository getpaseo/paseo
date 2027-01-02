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
  for (const filename of [
    "packages/app/src/screens/probe-form.tsx",
    "packages/app/src/composer/input/input.tsx",
  ]) {
    const rejected = lintWithConfig(source, config, filename);
    assert.equal(rejected.failed, true, rejected.output);
    assert.match(rejected.output, /no-raw-text-input/);
  }

  for (const filename of [
    "packages/app/src/components/ui/probe-field.tsx",
    "packages/app/src/rich-text/prompt/prompt-editor.tsx",
    "packages/app/src/rich-text/prompt/prompt-editor.web.tsx",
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
    "packages/server/src/server/compile-cache.ts",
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
  'import { settingsStyles } from "@/styles/settings"; export const s = settingsStyles.section;',
  'import { settingsStyles } from "@/styles/settings"; export const s = settingsStyles.sectionHeader;',
  'import { settingsStyles as s } from "@/styles/settings"; export const r = s["sectionHeaderTitle"];',
  'import { settingsStyles } from "@/styles/settings"; const alias = settingsStyles; export const { section } = alias;',
]) {
  test(`raw settings section style usage is reported: ${source}`, () => {
    const result = lint(source, "paseo/no-raw-settings-section");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-raw-settings-section/);
    assert.match(result.output, /SettingsSection/);
  });
}

test("re-adding section keys in packages/app/src/styles/settings.ts is reported", () => {
  const result = lint(
    "export const settingsStyles = { card: {}, section: {} };\n",
    "paseo/no-raw-settings-section",
    undefined,
    "packages/app/src/styles/settings.ts",
  );
  assert.equal(result.failed, true, result.output);
  assert.match(result.output, /no-raw-settings-section/);
});

test("a section key defined as a quoted entry of the stylesheet is reported", () => {
  const result = lint(
    'export const settingsStyles = StyleSheet.create((theme) => ({ ["section"]: {} }));\n',
    "paseo/no-raw-settings-section",
    undefined,
    "packages/app/src/styles/settings.ts",
  );
  assert.equal(result.failed, true, result.output);
  assert.match(result.output, /no-raw-settings-section/);
});

test("a section key outside the stylesheet's entries is allowed in styles/settings.ts", () => {
  const result = lint(
    'export const settingsStyles = StyleSheet.create(() => ({ card: { section: 1 } }));\nexport const metadata = { section: "general" };\n',
    "paseo/no-raw-settings-section",
    undefined,
    "packages/app/src/styles/settings.ts",
  );
  assert.equal(result.failed, false, result.output);
});

test("repository config enforces no-raw-settings-section across packages/app/src", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const rejected = lintWithConfig(
    'import { settingsStyles } from "@/styles/settings";\nexport const s = settingsStyles.section;\n',
    config,
    "packages/app/src/plugins/gallery/probe.tsx",
  );
  assert.equal(rejected.failed, true, rejected.output);
  assert.match(rejected.output, /no-raw-settings-section/);

  const card = lintWithConfig(
    'import { settingsStyles } from "@/styles/settings";\nexport const s = settingsStyles.card;\n',
    config,
    "packages/app/src/plugins/gallery/probe.tsx",
  );
  assert.equal(card.failed, false, card.output);
});

for (const source of [
  'import { mkdtemp } from "node:fs/promises"; await mkdtemp("/tmp/a-");',
  'import { mkdtempSync } from "node:fs"; mkdtempSync("/tmp/a-");',
  'import { mkdtempSync as makeTmp } from "fs"; makeTmp("/tmp/a-");',
  'import fs from "node:fs"; fs.mkdtempSync("/tmp/a-");',
  'import fs from "node:fs"; await fs.promises.mkdtemp("/tmp/a-");',
  'import { promises as fs } from "node:fs"; await fs.mkdtemp("/tmp/a-");',
  'import * as fsPromises from "node:fs/promises"; await fsPromises.mkdtemp("/tmp/a-");',
  'import { rmdir, rm } from "node:fs/promises"; await rmdir("/tmp/a");',
  'import { rmdirSync } from "node:fs"; rmdirSync("/tmp/a");',
  'import { rm } from "node:fs/promises"; await rm("/tmp/a", { recursive: true, force: true });',
  'import { rmSync } from "node:fs"; rmSync("/tmp/a", { force: true, recursive: true });',
  'import fs from "node:fs"; fs.rmSync("/tmp/a", { recursive: true });',
  'import * as fsPromises from "fs/promises"; const retry = { recursive: true, force: true }; await fsPromises.rm("/tmp/a", retry);',
  'import { rm } from "node:fs/promises"; await rm("/tmp/a", { recursive: true } as const);',
  'import { rmSync } from "node:fs"; const retry = { recursive: true, force: true } as const; rmSync("/tmp/a", retry);',
  'const fs = require("node:fs"); fs.mkdtempSync("/tmp/a-");',
  'await (await import("node:fs/promises")).mkdtemp("/tmp/a-");',
]) {
  test(`raw temp fs is reported: ${source}`, () => {
    const result = lint(source, "paseo/no-raw-temp-fs", undefined, "probe.test.ts");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-raw-temp-fs/);
    assert.match(result.output, /createTempDir/);
    assert.match(result.output, /test-utils\/temp-dir\.ts/);
  });
}

test("temp-dir helpers, single-file rm/unlink, and shadowed identifiers are allowed by no-raw-temp-fs", () => {
  const result = lint(
    'import { rm, unlink } from "node:fs/promises";\n' +
      'import { rmSync, unlinkSync } from "node:fs";\n' +
      'import { createTempDir, removeTempDir } from "./test-utils/temp-dir.js";\n' +
      'const dir = await createTempDir("paseo-");\n' +
      'await unlink("/tmp/file.txt");\n' +
      'unlinkSync("/tmp/file2.txt");\n' +
      'await rm("/tmp/file3.txt");\n' +
      'await rm("/tmp/file4.txt", { force: true });\n' +
      'rmSync("/tmp/file5.txt", { recursive: false, force: true });\n' +
      'export async function forwardRm(options: { recursive?: boolean }) { await rm("/tmp/f", options); }\n' +
      "export function unrelated(fs: { mkdtempSync(p: string): string }) { return fs.mkdtempSync(dir); }\n" +
      "export async function cleanup() { await removeTempDir(dir); }\n",
    "paseo/no-raw-temp-fs",
    undefined,
    "probe.test.ts",
  );
  assert.equal(result.failed, false, result.output);
});

test("no-raw-temp-fs allowlist grants only named APIs in named files and detects unused entries", () => {
  const options = { allow: { "server/legacy.test.ts": ["mkdtempSync"] } };
  const source = 'import { mkdtempSync } from "node:fs"; mkdtempSync("/tmp/a-");';
  const allowed = lint(
    source,
    "paseo/no-raw-temp-fs",
    options,
    "packages/server/src/server/legacy.test.ts",
  );
  assert.equal(allowed.failed, false, allowed.output);

  const otherApi = lint(
    'import { mkdtempSync, rmSync } from "node:fs"; const d = mkdtempSync("/tmp/a-"); rmSync(d, { recursive: true });',
    "paseo/no-raw-temp-fs",
    options,
    "packages/server/src/server/legacy.test.ts",
  );
  assert.equal(otherApi.failed, true, otherApi.output);
  assert.match(otherApi.output, /no-raw-temp-fs/);

  const otherFile = lint(
    source,
    "paseo/no-raw-temp-fs",
    options,
    "packages/server/src/server/new.test.ts",
  );
  assert.equal(otherFile.failed, true, otherFile.output);

  const unused = lint(
    'import { unlinkSync } from "node:fs"; unlinkSync("/tmp/a");',
    "paseo/no-raw-temp-fs",
    options,
    "packages/server/src/server/legacy.test.ts",
  );
  assert.equal(unused.failed, true, unused.output);
  assert.match(unused.output, /Remove the unused raw temp fs exception for mkdtempSync/);
});

for (const source of [
  "expect(isAlive(pid)).toBe(false);",
  "expect(isAlive(pid)).toBeFalsy();",
  "expect(isAlive(pid)).not.toBe(true);",
  "expect(isAlive(pid)).not.toBeTruthy();",
  "expect(isProcessAlive(pid)).toBe(false);",
  "expect(isProcessAlive(pid)).toBeFalsy();",
  "expect(isProcessAlive(pid)).not.toBe(true);",
  "expect(isProcessAlive(pid)).not.toBeTruthy();",
  "expect(!isAlive(pid)).toBe(true);",
  "expect(!isProcessAlive(pid)).toBeTruthy();",
  "await expect.poll(() => isAlive(pid), { timeout: 5_000 }).toBe(false);",
  "await expect.poll(() => isProcessAlive(pid), { timeout: 5_000 }).toBe(false);",
  "await expect.poll(async () => await isProcessAlive(pid), { timeout: 5_000 }).toBe(false);",
  "await expect.poll(() => !isAlive(pid), { timeout: 5_000 }).toBe(true);",
  "await expect.poll(() => { return isProcessAlive(pid); }, { timeout: 5_000 }).toBe(false);",
  "expect(() => process.kill(pid, 0)).toThrow();",
  "await expect((async () => process.kill(pid, 0))()).rejects.toThrow();",
  "await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }, { timeout: 3_000 }).toBe(false);",
]) {
  test(`raw PID liveness exit assertion/poll is reported: ${source}`, () => {
    const result = lint(source, "paseo/no-raw-pid-liveness-assert", undefined, "probe.test.ts");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-raw-pid-liveness-assert/);
    assert.match(result.output, /waitForProcessExit/);
    assert.match(result.output, /test-utils\/process-probe\.ts/);
  });
}

test("waitForProcessExit, positive liveness checks, and non-zero signals are allowed by no-raw-pid-liveness-assert", () => {
  const result = lint(
    'import { waitForProcessExit } from "./test-utils/process-probe.js";\n' +
      "function isAlive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }\n" +
      "expect(isAlive(123)).toBe(true);\n" +
      "expect(isProcessAlive(123)).toBe(true);\n" +
      "expect(() => process.kill(123, 0)).not.toThrow();\n" +
      "await expect.poll(() => isAlive(123), { timeout: 5_000 }).toBe(true);\n" +
      "await expect.poll(() => !isAlive(123), { timeout: 5_000 }).toBe(false);\n" +
      'expect(() => process.kill(123, "SIGKILL")).not.toThrow();\n' +
      'await expect.poll(() => "ready", { timeout: 5_000 }).toBe("ready");\n' +
      'await waitForProcessExit({ kind: "process-identity", pid: 123, startedAt: "now" });\n',
    "paseo/no-raw-pid-liveness-assert",
    undefined,
    "probe.test.ts",
  );
  assert.equal(result.failed, false, result.output);
});

test("no-raw-pid-liveness-assert allowlist permits only named files and detects unused entries", () => {
  const options = { allow: ["server/legacy.test.ts"] };
  const source = "expect(isProcessAlive(pid)).toBe(false);";
  const allowed = lint(
    source,
    "paseo/no-raw-pid-liveness-assert",
    options,
    "packages/server/src/server/legacy.test.ts",
  );
  assert.equal(allowed.failed, false, allowed.output);

  const otherFile = lint(
    source,
    "paseo/no-raw-pid-liveness-assert",
    options,
    "packages/server/src/server/new.test.ts",
  );
  assert.equal(otherFile.failed, true, otherFile.output);

  const unused = lint(
    'await waitForProcessExit({ kind: "tcp", port: 1234 });',
    "paseo/no-raw-pid-liveness-assert",
    options,
    "packages/server/src/server/legacy.test.ts",
  );
  assert.equal(unused.failed, true, unused.output);
  assert.match(unused.output, /Remove the unused raw PID liveness exception/);
});

for (const source of [
  "await expect.poll(() => ready).toBe(true);",
  "await expect.poll(checkReady, undefined).toBe(true);",
  "await expect.poll(() => ready, {}).toBe(true);",
  "await expect.poll(() => ready, { interval: 50 }).toBe(true);",
  "await expect.poll(() => ready, { interval: 50 } as const).toBe(true);",
  "const opts = { interval: 50 };\nawait expect.poll(() => ready, opts).toBe(true);",
  "const opts = { interval: 50 };\nawait expect.poll(() => ready, { ...opts }).toBe(true);",
]) {
  test(`expect.poll without explicit timeout is reported: ${source}`, () => {
    const result = lint(source, "paseo/require-poll-timeout", undefined, "probe.test.ts");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /require-poll-timeout/);
    assert.match(result.output, /1,000ms/);
    assert.match(result.output, /timeout/);
  });
}

test("expect.poll with explicit timeout or shared options identifier is allowed by require-poll-timeout", () => {
  const result = lint(
    "const timeout = 10_000;\n" +
      "const POLL_OPTIONS = { timeout: 10_000 };\n" +
      "await expect.poll(() => true, { timeout: 10_000 }).toBe(true);\n" +
      "await expect.poll(() => true, { timeout }).toBe(true);\n" +
      "await expect.poll(() => true, { interval: 50, timeout: 5_000 }).toBe(true);\n" +
      "await expect.poll(() => true, { timeout: 5_000 } as const).toBe(true);\n" +
      "await expect.poll(() => true, { ...POLL_OPTIONS }).toBe(true);\n" +
      "await expect.poll(() => true, POLL_OPTIONS).toBe(true);\n" +
      "expect(true).toBe(true);\n",
    "paseo/require-poll-timeout",
    undefined,
    "probe.test.ts",
  );
  assert.equal(result.failed, false, result.output);
});

test("require-poll-timeout allowlist permits only named files and detects unused entries", () => {
  const options = { allow: ["server/legacy.test.ts"] };
  const source = "await expect.poll(() => ready).toBe(true);";
  const allowed = lint(
    source,
    "paseo/require-poll-timeout",
    options,
    "packages/server/src/server/legacy.test.ts",
  );
  assert.equal(allowed.failed, false, allowed.output);

  const otherFile = lint(
    source,
    "paseo/require-poll-timeout",
    options,
    "packages/server/src/server/new.test.ts",
  );
  assert.equal(otherFile.failed, true, otherFile.output);

  const unused = lint(
    "await expect.poll(() => ready, { timeout: 10_000 }).toBe(true);",
    "paseo/require-poll-timeout",
    options,
    "packages/server/src/server/legacy.test.ts",
  );
  assert.equal(unused.failed, true, unused.output);
  assert.match(unused.output, /Remove the unused expect\.poll timeout exception/);
});

test("repository config enforces server test flake guardrails on server tests only", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const badTempFs = 'import { mkdtemp } from "node:fs/promises";\nawait mkdtemp("/tmp/a-");\n';
  const badPidAssert = "expect(isProcessAlive(123)).toBe(false);\n";
  const badPoll = "await expect.poll(() => true).toBe(true);\n";

  const rejectedTemp = lintWithConfig(
    badTempFs,
    config,
    "packages/server/src/server/new-probe.test.ts",
  );
  assert.equal(rejectedTemp.failed, true, rejectedTemp.output);
  assert.match(rejectedTemp.output, /no-raw-temp-fs/);

  const rejectedPid = lintWithConfig(
    badPidAssert,
    config,
    "packages/server/src/server/new-probe.test.ts",
  );
  assert.equal(rejectedPid.failed, true, rejectedPid.output);
  assert.match(rejectedPid.output, /no-raw-pid-liveness-assert/);

  const rejectedPoll = lintWithConfig(
    badPoll,
    config,
    "packages/server/src/server/new-probe.test.ts",
  );
  assert.equal(rejectedPoll.failed, true, rejectedPoll.output);
  assert.match(rejectedPoll.output, /require-poll-timeout/);

  for (const [source, filename] of [
    [badTempFs, "packages/server/src/test-utils/temp-helper.ts"],
    [badPoll, "packages/app/src/probe.test.ts"],
  ]) {
    const allowed = lintWithConfig(source, config, filename);
    assert.equal(allowed.failed, false, allowed.output);
  }
});

const RICH_TEXT_RULE = "paseo/rich-text-boundary";

// Every way a module can name another module.
function importForms(specifier) {
  const quoted = JSON.stringify(specifier);
  return {
    import: `import { a } from ${quoted};\nexport { a };\n`,
    "import type": `import type { A } from ${quoted};\nexport type { A };\n`,
    "export from": `export { a } from ${quoted};\n`,
    "export * from": `export * from ${quoted};\n`,
    "dynamic import": `export const load = () => import(${quoted});\n`,
    require: `export const a = require(${quoted});\n`,
    "type import()": `export type A = typeof import(${quoted});\n`,
  };
}

function expectRichTextRejected(specifier, filename, message) {
  for (const [form, source] of Object.entries(importForms(specifier))) {
    const result = lint(source, RICH_TEXT_RULE, undefined, filename);
    assert.equal(result.failed, true, `${form} of ${specifier} in ${filename}\n${result.output}`);
    assert.match(result.output, /rich-text-boundary/, form);
    assert.match(result.output, message, form);
  }
}

function expectRichTextAllowed(specifier, filename) {
  for (const [form, source] of Object.entries(importForms(specifier))) {
    const result = lint(source, RICH_TEXT_RULE, undefined, filename);
    assert.equal(result.failed, false, `${form} of ${specifier} in ${filename}\n${result.output}`);
  }
}

test("editor engine packages load only inside rich-text/engine", () => {
  for (const specifier of ["@tiptap/core", "@tiptap/react", "prosemirror-state"]) {
    expectRichTextRejected(specifier, "packages/app/src/composer/probe.tsx", /rich-text\/engine/);
    expectRichTextRejected(
      specifier,
      "packages/app/src/rich-text/prompt/probe.tsx",
      /rich-text\/engine/,
    );
    expectRichTextAllowed(specifier, "packages/app/src/rich-text/engine/probe.tsx");
  }
});

test("rich-text/engine is internal to the rich text module", () => {
  expectRichTextRejected(
    "@/rich-text/engine/editor",
    "packages/app/src/composer/probe.tsx",
    /internal to the rich text module/,
  );
  expectRichTextRejected(
    "../rich-text/engine",
    "packages/app/src/composer/probe.tsx",
    /internal to the rich text module/,
  );
  expectRichTextAllowed("../engine/editor", "packages/app/src/rich-text/prompt/probe.tsx");
  expectRichTextAllowed("@/rich-text/engine/editor", "packages/app/src/rich-text/probe.tsx");
});

test("code outside rich-text imports only its entry point", () => {
  expectRichTextRejected(
    "@/rich-text/prompt/types",
    "packages/app/src/composer/input/probe.tsx",
    /entry point/,
  );
  expectRichTextRejected(
    "../../rich-text/prompt/prompt-editor",
    "packages/app/src/composer/input/probe.tsx",
    /entry point/,
  );
  expectRichTextAllowed("@/rich-text", "packages/app/src/composer/input/probe.tsx");
  expectRichTextAllowed("../../rich-text", "packages/app/src/composer/input/probe.tsx");
  expectRichTextAllowed("./prompt/types", "packages/app/src/rich-text/probe.tsx");
  expectRichTextAllowed("@/rich-texture/thing", "packages/app/src/composer/probe.tsx");
});

test("repository config enforces rich-text-boundary across packages/app/src", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const rejected = lintWithConfig(
    'import { Editor } from "@tiptap/core";\nexport { Editor };\n',
    config,
    "packages/app/src/composer/probe.tsx",
  );
  assert.equal(rejected.failed, true, rejected.output);
  assert.match(rejected.output, /rich-text-boundary/);
});

const SF_SYMBOL_RULE = "paseo/sf-symbol-boundary";

test("expo-symbols loads only inside the icon module", () => {
  for (const [form, source] of Object.entries(importForms("expo-symbols"))) {
    for (const filename of [
      "packages/app/src/components/left-sidebar.tsx",
      "packages/app/src/components/ui/icon-button.tsx",
    ]) {
      const rejected = lint(source, SF_SYMBOL_RULE, undefined, filename);
      assert.equal(rejected.failed, true, `${form} in ${filename}\n${rejected.output}`);
      assert.match(rejected.output, /components\/ui\/icon\//, form);
    }
    const allowed = lint(
      source,
      SF_SYMBOL_RULE,
      undefined,
      "packages/app/src/components/ui/icon/internal/icon-glyph.ios.tsx",
    );
    assert.equal(allowed.failed, false, `${form}\n${allowed.output}`);
  }
});

test("repository config enforces sf-symbol-boundary across packages/app/src", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const rejected = lintWithConfig(
    'import { SymbolView } from "expo-symbols";\nexport { SymbolView };\n',
    config,
    "packages/app/src/composer/probe.tsx",
  );
  assert.equal(rejected.failed, true, rejected.output);
  assert.match(rejected.output, /sf-symbol-boundary/);
});

const WINDOW_GEOMETRY_RULE = "paseo/no-raw-window-geometry";
const SIDE_SAFE_AREA_RULE = "paseo/no-side-safe-area-insets";

for (const source of [
  'import { useViewportSnapshot } from "@/shell-layout";\nexport function C() { return useViewportSnapshot().verticalBarEdge; }\n',
  'import { useViewportSnapshot as useVp } from "@/shell-layout";\nexport function C() { const vp = useVp(); return vp.topBand; }\n',
  'import { useWindowLayout } from "@/window-layout";\nexport function C() { return useWindowLayout()?.verticalBar; }\n',
  'import { useWindowLayout as useWL } from "@/window-layout";\nexport function C() { const layout = useWL(); return layout?.["topBar"]; }\n',
  'import { useViewportSnapshot } from "@/shell-layout/viewport-context";\nexport function C() { const { verticalBarEdge } = useViewportSnapshot(); return verticalBarEdge; }\n',
  'import { useWindowLayout } from "@/window-layout";\nexport function C() { const { topBar } = useWindowLayout()!; return topBar; }\n',
  'import { useShellLayout } from "@/shell-layout";\nexport function C() { const { viewport } = useShellLayout(); return viewport.verticalBar; }\n',
  'import { useShellLayout } from "@/shell-layout";\nexport function C() { const { viewport: { topBand } } = useShellLayout(); return topBand; }\n',
  'import type { WindowLayout } from "@/window-layout";\nexport function f(layout: WindowLayout | null) { return layout?.verticalBar; }\n',
  'import type { TopBand } from "@/window-layout";\nexport function f(input: { topBand: TopBand | null }) { return input.topBand; }\n',
  'import type { TopBand } from "@/window-layout";\nexport function f(input: { topBand: TopBand | null }) { const { topBand } = input; return topBand; }\n',
  'import type * as Layout from "@/window-layout";\nexport function f({ topBar }: Layout.WindowLayout) { return topBar; }\n',
  'import type { NativeWindowGeometryEvent } from "@/shell-layout";\nexport function f(event: NativeWindowGeometryEvent) { return event.verticalBarEdge; }\n',
  'import { useViewportSnapshot } from "@/shell-layout";\nexport function C() { return useViewportSnapshot().windowLayout?.topBar; }\n',
  'import { useViewportSnapshot } from "@/shell-layout";\nexport function C() { const { windowLayout } = useViewportSnapshot(); return windowLayout?.topBar; }\n',
  'import { useViewportSnapshot } from "@/shell-layout";\nexport function C() { const { windowLayout: { topBar } } = useViewportSnapshot(); return topBar; }\n',
  'import type { ShellLayout } from "@/shell-layout";\nexport function f({ viewport: { topBand } }: ShellLayout) { return topBand; }\n',
]) {
  test(`raw window geometry read is reported outside shell-layout and window-layout: ${source.trim()}`, () => {
    const result = lint(
      source,
      WINDOW_GEOMETRY_RULE,
      undefined,
      "packages/app/src/screens/probe.tsx",
    );
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-raw-window-geometry/);
  });
}

test("unrelated styles/objects, shell/window owners, and explicit allowlist are allowed by no-raw-window-geometry", () => {
  const unrelatedStyles =
    "const styles = { topBar: { height: 44 }, verticalBar: { width: 1 } };\n" +
    "export const a = styles.topBar;\n" +
    "export const b = styles.verticalBar;\n" +
    "export function C({ topBar }: { topBar: boolean }) { return topBar; }\n";
  const unrelatedResult = lint(
    unrelatedStyles,
    WINDOW_GEOMETRY_RULE,
    undefined,
    "packages/app/src/screens/probe.tsx",
  );
  assert.equal(unrelatedResult.failed, false, unrelatedResult.output);

  const ownerSource =
    'import { useViewportSnapshot } from "@/shell-layout";\n' +
    'import { useWindowLayout } from "@/window-layout";\n' +
    "export function C() {\n" +
    "  const { verticalBarEdge, verticalBar, topBand } = useViewportSnapshot();\n" +
    "  return { verticalBarEdge, verticalBar, topBand, topBar: useWindowLayout()?.topBar };\n" +
    "}\n";
  for (const filename of [
    "packages/app/src/shell-layout/probe.ts",
    "packages/app/src/window-layout/probe.ts",
  ]) {
    const result = lint(ownerSource, WINDOW_GEOMETRY_RULE, undefined, filename);
    assert.equal(result.failed, false, result.output);
  }

  const allowed = lint(
    'import type { TopBand } from "@/window-layout";\nexport function f(input: { topBand: TopBand | null }) { return input.topBand; }\n',
    WINDOW_GEOMETRY_RULE,
    { allow: ["utils/desktop-window.tsx"] },
    "packages/app/src/utils/desktop-window.tsx",
  );
  assert.equal(allowed.failed, false, allowed.output);

  const unused = lint(
    "export const width = contentArea.width;",
    WINDOW_GEOMETRY_RULE,
    { allow: ["utils/desktop-window.tsx"] },
    "packages/app/src/utils/desktop-window.tsx",
  );
  assert.equal(unused.failed, true, unused.output);
  assert.match(unused.output, /Remove the unused raw window geometry exception/);
});

for (const source of [
  'import { useSafeAreaInsets } from "react-native-safe-area-context";\nexport function C() { const insets = useSafeAreaInsets(); return insets.left; }\n',
  'import { useSafeAreaInsets } from "react-native-safe-area-context";\nexport function C() { const insets = useSafeAreaInsets(); return insets.right; }\n',
  'import type { EdgeInsets } from "react-native-safe-area-context";\nexport function f({ left }: EdgeInsets) { return left; }\n',
  'import type * as SafeArea from "react-native-safe-area-context";\nexport function f(input: unknown) { const { right }: SafeArea.EdgeInsets = input; return right; }\n',
  'import type { ViewportSnapshot } from "@/shell-layout";\nexport function f({ safeArea: { left } }: ViewportSnapshot) { return left; }\n',
  'import { useSafeAreaInsets as useInsets } from "react-native-safe-area-context";\nexport function C() { return useInsets().left; }\n',
  'import { useSafeAreaInsets as useInsets } from "react-native-safe-area-context";\nexport function C() { const { right } = useInsets(); return right; }\n',
  'import { useSafeAreaInsets } from "react-native-safe-area-context";\nexport function C() { const { left } = useSafeAreaInsets(); return left; }\n',
  'import { useSafeAreaInsets } from "react-native-safe-area-context";\nexport function C() { const { right: r } = useSafeAreaInsets(); return r; }\n',
  'import { useSafeAreaInsets } from "react-native-safe-area-context";\nexport function C() { return useSafeAreaInsets().left; }\n',
  'import { useWindowSafeAreaInsets } from "@/window-layout";\nexport function C() { const insets = useWindowSafeAreaInsets(); return insets.right; }\n',
  'import { useWindowSafeAreaInsets as useWinInsets } from "@/window-layout";\nexport function C() { return useWinInsets().left; }\n',
  'import { useViewportSnapshot } from "@/shell-layout/viewport-context";\nexport function C() { const { safeArea } = useViewportSnapshot(); return safeArea.right; }\n',
  'import { useViewportSnapshot as useVp } from "@/shell-layout";\nexport function C() { const viewport = useVp(); return viewport.safeArea.left; }\n',
  'import { useViewportSnapshot } from "@/shell-layout/viewport-context";\nexport function C() { const { safeArea: { left } } = useViewportSnapshot(); return left; }\n',
]) {
  test(`side safe-area inset read is reported outside shell-layout and window-layout: ${source.trim()}`, () => {
    const result = lint(
      source,
      SIDE_SAFE_AREA_RULE,
      undefined,
      "packages/app/src/components/probe.tsx",
    );
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-side-safe-area-insets/);
  });
}

test("vertical safe-area insets, unrelated/shadowed hooks, owners, and allowlisted modal/pre-shell files are allowed", () => {
  const verticalAndUnrelated =
    'import { useSafeAreaInsets } from "react-native-safe-area-context";\n' +
    'import { useViewportSnapshot } from "@/shell-layout/viewport-context";\n' +
    "export function C(rect: { left: number; right: number }, box: { safeArea: { left: number } }) {\n" +
    "  const insets = useSafeAreaInsets();\n" +
    "  const { top, bottom } = useSafeAreaInsets();\n" +
    "  const { safeArea } = useViewportSnapshot();\n" +
    "  return insets.top + insets.bottom + top + bottom + safeArea.top + safeArea.bottom + rect.left + rect.right + box.safeArea.left;\n" +
    "}\n" +
    "export function shadowed(useSafeAreaInsets: () => { left: number }) { return useSafeAreaInsets().left; }\n";
  const ok = lint(
    verticalAndUnrelated,
    SIDE_SAFE_AREA_RULE,
    undefined,
    "packages/app/src/components/probe.tsx",
  );
  assert.equal(ok.failed, false, ok.output);

  const sideRead =
    'import { useSafeAreaInsets } from "react-native-safe-area-context";\n' +
    "export function C() { const insets = useSafeAreaInsets(); return insets.left + insets.right; }\n";
  for (const filename of [
    "packages/app/src/shell-layout/probe.tsx",
    "packages/app/src/window-layout/probe.tsx",
  ]) {
    const owner = lint(sideRead, SIDE_SAFE_AREA_RULE, undefined, filename);
    assert.equal(owner.failed, false, owner.output);
  }

  const allowed = lint(
    sideRead,
    SIDE_SAFE_AREA_RULE,
    { allow: ["components/root-error-boundary.tsx"] },
    "packages/app/src/components/root-error-boundary.tsx",
  );
  assert.equal(allowed.failed, false, allowed.output);

  const unused = lint(
    verticalAndUnrelated,
    SIDE_SAFE_AREA_RULE,
    { allow: ["components/root-error-boundary.tsx"] },
    "packages/app/src/components/root-error-boundary.tsx",
  );
  assert.equal(unused.failed, true, unused.output);
  assert.match(unused.output, /Remove the unused side safe-area inset exception/);
});

for (const [rule, source] of [
  [
    SIDE_SAFE_AREA_RULE,
    'import type { EdgeInsets } from "react-native-safe-area-context";\nexport type Outer = EdgeInsets;\nexport function f() { type EdgeInsets = { left: number }; return (input: EdgeInsets) => input.left; }\n',
  ],
  [
    SIDE_SAFE_AREA_RULE,
    'import type * as SafeArea from "react-native-safe-area-context";\nexport type Outer = SafeArea.EdgeInsets;\nexport namespace Local { namespace SafeArea { export type EdgeInsets = { left: number }; } export const f = ({ left }: SafeArea.EdgeInsets) => left; }\n',
  ],
  [
    WINDOW_GEOMETRY_RULE,
    'import type { WindowLayout } from "@/window-layout";\nexport type Outer = WindowLayout;\nexport function f() { interface WindowLayout { topBar: number } return (input: WindowLayout) => input.topBar; }\n',
  ],
  [
    WINDOW_GEOMETRY_RULE,
    'import type { TopBand } from "@/window-layout";\nexport type Outer = TopBand;\nexport function f<TopBand>({ topBand }: { topBand: TopBand }) { return topBand; }\n',
  ],
]) {
  test(`a local type shadowing a geometry import is allowed: ${source.trim()}`, () => {
    const result = lint(source, rule, undefined, "packages/app/src/components/probe.tsx");
    assert.equal(result.failed, false, result.output);
  });
}

test("repository config enforces window-geometry and side-safe-area guards outside owners and allowlists", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const badGeometry =
    'import { useViewportSnapshot } from "@/shell-layout";\nexport function C() { return useViewportSnapshot().verticalBarEdge; }\n';
  const rejectedGeometry = lintWithConfig(
    badGeometry,
    config,
    "packages/app/src/screens/probe.tsx",
  );
  assert.equal(rejectedGeometry.failed, true, rejectedGeometry.output);
  assert.match(rejectedGeometry.output, /no-raw-window-geometry/);

  const badSideInset =
    'import { useSafeAreaInsets } from "react-native-safe-area-context";\n' +
    "export function C() { return useSafeAreaInsets().right; }\n";
  const rejectedSideInset = lintWithConfig(
    badSideInset,
    config,
    "packages/app/src/components/probe.tsx",
  );
  assert.equal(rejectedSideInset.failed, true, rejectedSideInset.output);
  assert.match(rejectedSideInset.output, /no-side-safe-area-insets/);

  for (const filename of [
    "packages/app/src/components/root-error-boundary.tsx",
    "packages/app/src/components/welcome-screen/index.tsx",
    "packages/app/src/components/attachment-lightbox.tsx",
    "packages/app/src/shell-layout/probe.tsx",
    "packages/app/src/window-layout/probe.tsx",
    "packages/app/src/screens/probe.test.tsx",
  ]) {
    const allowed = lintWithConfig(badSideInset, config, filename);
    assert.equal(allowed.failed, false, allowed.output);
  }
});

const QUERY_KEY_RULE = "paseo/no-connection-in-query-key";

for (const [name, source] of [
  [
    "a key listing the connection epoch",
    "export const q = (connectionEpoch) => ({ queryKey: ['status', connectionEpoch] });\n",
  ],
  [
    "a member read inside a key",
    "export const q = (host) => ({ queryKey: ['route', host?.clientGeneration ?? 0] });\n",
  ],
  [
    "a key bound to a variable",
    "export function q(isConnected) {\n  const statusQueryKey = ['status', isConnected];\n  return statusQueryKey;\n}\n",
  ],
  [
    "a key builder's argument",
    "import { statusQueryKey } from './keys';\nexport const q = (s) => statusQueryKey(s.connectionStatus);\n",
  ],
  [
    "a key builder's own parameter",
    "export function statusQueryRoot(connectionEpoch) {\n  return ['status', connectionEpoch];\n}\n",
  ],
  [
    "a value renamed through a const",
    "export function q(host) {\n  const epoch = host?.connectionEpoch ?? 0;\n  return { queryKey: ['status', epoch] };\n}\n",
  ],
  [
    "a value renamed by destructuring",
    "export function q(host) {\n  const { connectionEpoch: epoch = 0 } = host;\n  return { queryKey: ['status', epoch] };\n}\n",
  ],
  [
    "a parameter renamed by destructuring",
    "export function q({ connectionEpoch: epoch }) {\n  return { queryKey: ['status', epoch] };\n}\n",
  ],
]) {
  test(`${name} is reported`, () => {
    const result = lint(source, QUERY_KEY_RULE, undefined, "probe.ts");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-connection-in-query-key/);
  });
}

test("connection state outside a query key is allowed", () => {
  const source =
    "export function q(serverId, isConnected, read, host) {\n" +
    "  const { connectionEpoch: epoch, label } = host;\n" +
    "  const online = isConnected && epoch > 0;\n" +
    "  const answer = read(serverId, online);\n" +
    "  return { queryKey: ['status', serverId, label, answer.id], enabled: online };\n" +
    "}\n";
  const result = lint(source, QUERY_KEY_RULE, undefined, "probe.ts");
  assert.equal(result.failed, false, result.output);
});

const CONNECTION_RENDER_RULE = "paseo/no-connection-gated-render";

for (const [name, source] of [
  [
    "early return null on !isConnected",
    "export function Card({ isConnected }) { if (!isConnected) return null; return <View />; }\n",
  ],
  [
    "early return null on !isConnected || !config (OR short-circuit)",
    "export function Card({ isConnected, config }) { if (!isConnected || !config) return null; return <View />; }\n",
  ],
  [
    "early return placeholder on !connected || !supported",
    "export function Section({ connected, supported }) { if (!connected || !supported) return <View><Text>Offline</Text></View>; return <SettingsCard />; }\n",
  ],
  [
    "early return placeholder on state.host === 'offline' || state.host === 'unsupported'",
    'export function Page({ state }) { if (state.host === "offline" || state.host === "unsupported") return <SettingsCard />; return <View><ServerSection /></View>; }\n',
  ],
  [
    "early return on !client bound to useHostRuntimeClient",
    'export function Auth({ serverId }) { const client = useHostRuntimeClient(serverId); if (!client) return <Alert description="Offline" />; return <Account client={client} />; }\n',
  ],
  [
    "De Morgan negated conjunction !(isConnected && config)",
    "export function Card({ isConnected, config }) { if (!(isConnected && config)) return null; return <View />; }\n",
  ],
  [
    "positive online guard falling through to offline placeholder",
    'export function Tailscale({ serverId, serverInfo }) { const client = useHostRuntimeClient(serverId); const connection = useHostRuntimeConnectionStatus(serverId); if (client && connection === "online" && serverInfo) return <TailscaleControl />; return <SettingsSwitch value={null} />; }\n',
  ],
  [
    "JSX ternary hiding content on isConnected",
    "export function Page({ isConnected }) { return <View>{isConnected ? <SettingsSection /> : <Text>Offline</Text>}</View>; }\n",
  ],
  [
    "JSX ternary returning null when offline",
    "export function Page({ isConnected }) { return <View>{!isConnected ? null : <SettingsSection />}</View>; }\n",
  ],
  [
    "JSX logical AND hiding content on isConnected",
    "export function Page({ isConnected }) { return <View>{isConnected && <SettingsSection />}</View>; }\n",
  ],
  [
    "JSX conditional inside a positive non-absence if block",
    "export function Sheet({ visible, isConnected }) { if (visible) { return isConnected ? <Body /> : null; } return null; }\n",
  ],
  [
    "same-file local helper component prop derived from isConnected",
    "function RosterBody({ isAvailable, children }) { if (!isAvailable) return <Notice />; return <View>{children}</View>; }\n" +
      "export function Roster({ serverId, isSupported }) { const isConnected = useHostRuntimeIsConnected(serverId); const isAvailable = isConnected && isSupported; return <RosterBody isAvailable={isAvailable}><Row /></RosterBody>; }\n",
  ],
  [
    "top-level local helper component not diluted by a shadowed inner component with the same name",
    "function Body({ available }) { if (!available) return <Notice />; return <View />; }\n" +
      "export function Outer({ serverId }) { const isConnected = useHostRuntimeIsConnected(serverId); return <Body available={isConnected} />; }\n" +
      "export function Unrelated({ hasData }) { function Body({ available }) { return available ? <View /> : null; } return <Body available={hasData} />; }\n",
  ],
  [
    "JSX key referencing clientGeneration",
    "export function Auth({ serverId, runtime }) { return <Account key={`${serverId}:${runtime?.clientGeneration}`} />; }\n",
  ],
  [
    "JSX key referencing aliased connectionEpoch",
    "export function Panel({ runtime }) { const { connectionEpoch: epoch } = runtime; return <Body key={epoch} />; }\n",
  ],
]) {
  test(`connection-gated render is reported: ${name}`, () => {
    const result = lint(source, CONNECTION_RENDER_RULE, undefined, "probe.tsx");
    assert.equal(result.failed, true, result.output);
    assert.match(result.output, /no-connection-gated-render/);
  });
}

test("legitimate offline banners, data-absence guards, action disablement, badges, and non-render logic are allowed", () => {
  const source =
    "export function SafePage({ serverId, config, supported, profiles, state, isActive, readError, model, plugin, webview, device, onSave }) {\n" +
    "  const isConnected = useHostRuntimeIsConnected(serverId);\n" +
    "  const isOffline = !isConnected;\n" +
    "  const hasConfig = Boolean(config);\n" +
    "  useEffect(() => { if (!isConnected) return; void onSave(); }, [isConnected, onSave]);\n" +
    "  const handlePress = useCallback(() => { if (!isConnected) return; onSave(); }, [isConnected, onSave]);\n" +
    "  if (!isConnected && !config) return <OfflineFallback />;\n" +
    "  if ((!isConnected && profiles === null) || (isConnected && !supported)) return <Unavailable />;\n" +
    '  if (state.host === "unsupported" || (state.host === "offline" && !state.retained)) return <Unavailable />;\n' +
    "  if (!isOffline && readError) return <ErrorCallout />;\n" +
    "  if (model === null) { return <View>{isConnected ? <Loading /> : <OfflineNotice />}</View>; }\n" +
    "  if (!plugin) { if (!isConnected) return <Text>Offline</Text>; return <Text>Missing</Text>; }\n" +
    "  if (!webview.isConnected) { console.log('detached'); }\n" +
    "  return (\n" +
    "    <View>\n" +
    "      {!isConnected && <HostConnectionError serverId={serverId} />}\n" +
    '      {isOffline ? <Alert title="Offline" /> : null}\n' +
    '      {isConnected ? null : <Alert title="Offline" />}\n' +
    '      {isConnected && readError ? <Alert variant="error" /> : null}\n' +
    '      {isActive ? <StatusBadge label="Active" /> : null}\n' +
    "      {isConnected ? <HostStatusDot /> : null}\n" +
    "      {device.isOnline ? <OnlineDot /> : <OfflineDot />}\n" +
    "      {isConnected || hasConfig ? <SettingsSection /> : <OfflineFallback />}\n" +
    '      <DropdownMenu key={isOffline ? "offline" : "online"} />\n' +
    '      <Button disabled={!isConnected} hint={isConnected ? "Save" : "Offline"} onPress={handlePress} />\n' +
    "    </View>\n" +
    "  );\n" +
    "}\n" +
    "export function OfflineOnlyBanner({ serverId }) {\n" +
    "  const isConnected = useHostRuntimeIsConnected(serverId);\n" +
    "  if (isConnected) return null;\n" +
    '  return <Alert title="Host offline" />;\n' +
    "}\n" +
    "export function AlertSwitcher({ host }) {\n" +
    '  if (host.state === "offline") return <HostOfflineAlert />;\n' +
    '  return <Alert title="Missing" />;\n' +
    "}\n";
  const result = lint(source, CONNECTION_RENDER_RULE, undefined, "probe.tsx");
  assert.equal(result.failed, false, result.output);
});

test("repository config enforces no-connection-gated-render on app source and disables it on tests", () => {
  const config = readFileSync(path.join(repoRoot, ".oxlintrc.json"), "utf8").replace(
    '"./scripts/oxlint/paseo-plugin.mjs"',
    JSON.stringify(pluginPath),
  );
  const bad =
    'import { View } from "react-native";\n' +
    "export function Card({ isConnected }: { isConnected: boolean }) { if (!isConnected) return null; return <View />; }\n";
  const rejected = lintWithConfig(bad, config, "packages/app/src/screens/probe.tsx");
  assert.equal(rejected.failed, true, rejected.output);
  assert.match(rejected.output, /no-connection-gated-render/);

  const testAllowed = lintWithConfig(bad, config, "packages/app/src/screens/probe.test.tsx");
  assert.equal(testAllowed.failed, false, testAllowed.output);
});
