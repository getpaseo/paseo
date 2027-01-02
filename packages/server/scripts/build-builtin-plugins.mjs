// Copies the built-in plugins into dist/server/builtin-plugins and compiles each listed one, so a
// daemon running from dist/ loads them without starting the plugin compiler.
//
// Runs after tsc: the compiler is the daemon's own, taken from dist/.

import { cp, rm } from "node:fs/promises";
import path from "node:path";

import {
  BuiltinPluginLoader,
  prebuildBuiltinPlugin,
} from "../dist/server/server/plugins/builtin/index.js";
import { resolveDaemonVersion } from "../dist/server/server/daemon-version.js";
import { getServerRuntimeAsset, SERVER_PACKAGE_ROOT } from "./runtime-assets.mjs";

const builtinPluginsAsset = getServerRuntimeAsset("builtin-plugins");
const source = path.resolve(SERVER_PACKAGE_ROOT, builtinPluginsAsset.source);
const target = path.resolve(SERVER_PACKAGE_ROOT, builtinPluginsAsset.destination);

function isShipped(file) {
  const segments = path.relative(source, file).split(path.sep);
  if (segments.includes("node_modules") || segments.includes("test")) return false;
  return !/\.(test|spec)\.[cm]?[jt]sx?$/.test(file) && !file.endsWith(".tsbuildinfo");
}

await rm(target, { recursive: true, force: true });
await cp(source, target, { recursive: true, filter: isShipped });

const version = resolveDaemonVersion();
await new BuiltinPluginLoader(target).load((plugin) => prebuildBuiltinPlugin(plugin, version));
