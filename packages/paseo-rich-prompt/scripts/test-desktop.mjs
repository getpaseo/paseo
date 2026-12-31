// Runs `cargo test` for the rich prompt bridge crate against the React Native
// GPUI that the app installed and the versions + `[patch.crates-io]` the app locks
// (including the patched `gpui-base` undo API).
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bridge = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(bridge, "../app/gpui");
const crate = path.join(bridge, "desktop");
const scoped = path.join(app, "node_modules/@react-native-gpui");
const require = createRequire(import.meta.url);

const testApp = path.join(crate, "target/test-app");
mkdirSync(path.join(testApp, "desktop"), { recursive: true });
writeFileSync(path.join(testApp, "package.json"), "{}\n");
writeFileSync(path.join(testApp, "desktop/Cargo.toml"), "[dependencies]\n");
linkDirectory(path.join(app, "node_modules"), path.join(testApp, "node_modules"));
const dependencyOn = (root) => ({
  root,
  platforms: require(path.join(root, "react-native.config.js")).dependency.platforms,
});
const autolinkConfig = path.join(testApp, "react-native-config.json");
writeFileSync(
  autolinkConfig,
  JSON.stringify({
    project: { desktop: {} },
    dependencies: {
      "@paseo/gpui-rich-prompt": dependencyOn(bridge),
      "@react-native-gpui/v8": dependencyOn(path.join(scoped, "v8")),
    },
  }),
);
const cli = path.join(app, "node_modules/.bin/react-native-gpui");
const autolinkArgs = ["autolink", "--project-root", testApp, "--config-json", autolinkConfig];
const linked = spawnSync(cli, autolinkArgs, { stdio: "inherit" });
if (linked.status !== 0) process.exit(linked.status ?? 1);
const autolinked = path.join(testApp, "desktop/autolink");

// Combine autolink's `[patch.crates-io]` table with the app's unmanaged patches
// (specifically the pinned `getpaseo/gpui-kit` `gpui-base` undo-API patch).
const testManifest = readFileSync(path.join(testApp, "desktop/Cargo.toml"), "utf8");
const appManifest = readFileSync(path.join(app, "desktop/Cargo.toml"), "utf8");
const [patchTable] = testManifest.match(/^\[patch\.crates-io\]$(\n(?!\[).*)*/mu);
const [appPatchTable] = appManifest.match(/^\[patch\.crates-io\]$(\n(?!\[).*)*/mu);
const gpuiBasePatch = appPatchTable
  .split("\n")
  .find((line) => line.trimStart().startsWith("gpui-base ="));
if (!gpuiBasePatch) {
  throw new Error("Expected gpui-base patch in packages/app/gpui/desktop/Cargo.toml");
}
const config = path.join(testApp, "desktop/.cargo/config.toml");
mkdirSync(path.dirname(config), { recursive: true });
writeFileSync(config, `${patchTable.trimEnd()}\n${gpuiBasePatch}\n`);

const appLock = path.join(app, "desktop/Cargo.lock");
if (existsSync(appLock)) {
  copyFileSync(appLock, path.join(crate, "Cargo.lock"));
}

const extraArgs = process.argv.slice(2);
const manifest = path.join(crate, "Cargo.toml");
const args = ["test", "--manifest-path", manifest, "--config", config, ...extraArgs];
const result = spawnSync("cargo", args, {
  cwd: app,
  stdio: "inherit",
  env: {
    ...process.env,
    RN_GPUI_AUTOLINK_MANIFEST: path.join(autolinked, "autolink.json"),
    RN_GPUI_AUTOLINK_CMAKE: path.join(autolinked, "autolink.cmake"),
    PASEO_AUTOLINK_LIB: path.join(autolinked, "src/lib.rs"),
  },
});
process.exit(result.status ?? 1);

function linkDirectory(target, at) {
  try {
    if (readlinkSync(at) === target) return;
  } catch {
    // Not linked yet.
  }
  rmSync(at, { force: true });
  symlinkSync(target, at, "junction");
}
