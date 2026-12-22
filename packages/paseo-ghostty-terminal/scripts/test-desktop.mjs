// Runs `cargo test` for the bridge crate against the React Native GPUI that the
// app installed and the versions the app locks. Needs `npm run gpui:install`.
//
// The view's generated props accessors are C++ that only an autolinked build
// compiles, so this autolinks a throwaway app whose one dependency is this
// package (and the JS engine that autolinking requires) and tests against that.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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
      "@paseo/gpui-ghostty-terminal": dependencyOn(bridge),
      "@react-native-gpui/v8": dependencyOn(path.join(scoped, "v8")),
    },
  }),
);
const cli = path.join(app, "node_modules/.bin/react-native-gpui");
const autolinkArgs = ["autolink", "--project-root", testApp, "--config-json", autolinkConfig];
const linked = spawnSync(cli, autolinkArgs, { stdio: "inherit" });
if (linked.status !== 0) process.exit(linked.status ?? 1);
const autolinked = path.join(testApp, "desktop/autolink");

// Autolinking adds to the throwaway app's manifest the patches that point
// crates.io at the installed React Native GPUI. Cargo honours them only from a
// workspace root or a config file, and reads a config file's relative paths from
// the parent of its directory, which here is that manifest's directory.
const manifestText = readFileSync(path.join(testApp, "desktop/Cargo.toml"), "utf8");
const config = path.join(testApp, "desktop/.cargo/config.toml");
mkdirSync(path.dirname(config), { recursive: true });
// The table runs from its header up to the next line that opens another one.
const [patchTable] = manifestText.match(/^\[patch\.crates-io\]$(\n(?!\[).*)*/mu);
writeFileSync(config, `${patchTable.trimEnd()}\n`);
copyFileSync(path.join(app, "desktop/Cargo.lock"), path.join(crate, "Cargo.lock"));

const manifest = path.join(crate, "Cargo.toml");
const args = ["test", "--manifest-path", manifest, "--config", config, ...process.argv.slice(2)];
// Run from the app so that its rust-toolchain.toml applies.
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
