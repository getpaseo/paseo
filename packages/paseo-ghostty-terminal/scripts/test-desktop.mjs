// Runs `cargo test` for the bridge crate against the React Native GPUI that the
// app installed and the versions the app locks. Needs `npm run gpui:install`.
//
// The view's generated props accessors are C++ that only an autolinked build
// compiles, so this autolinks a throwaway app whose one dependency is this
// package (and the JS engine that autolinking requires) and tests against that.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const bridge = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(bridge, "../app/gpui");
const crate = path.join(bridge, "desktop");
const scoped = path.join(app, "node_modules/@react-native-gpui");
const { autolink, managedPatchEntries } = await import(
  pathToFileURL(path.join(scoped, "cli/src/autolink.js")).href
);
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
autolink({ projectRoot: testApp, configFile: autolinkConfig });
const autolinked = path.join(testApp, "desktop/autolink");

// Cargo honours patches only from the workspace root or a config file. It reads
// relative paths in a config file from the parent of the file's directory, which
// here is the crate.
const patches = managedPatchEntries(path.join(scoped, "core"), crate).map(
  ([name, spec]) => `${name} = ${spec}`,
);
const config = path.join(crate, "target/patches.toml");
writeFileSync(config, ["[patch.crates-io]", ...patches, ""].join("\n"));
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
