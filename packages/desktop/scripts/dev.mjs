#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addRepoBinsToPath,
  configureDevHome,
  DEFAULT_DEV_LISTEN,
  printBanner,
  resolveDevDaemonEndpoint,
  resolveDevRoot,
} from "../../../scripts/dev-home.mjs";
import { runCommand } from "../../../scripts/run-command.mjs";
import { resolveDevRuntime } from "./dev-runtime-config.mjs";

const desktopDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// Metro keeps the same localhost origin, and so its browser storage, across restarts when the
// first port is free. 8081 stays with `npm run dev:app`.
function findExpoPort() {
  const getPort = createRequire(import.meta.url).resolve("get-port-cli/cli.js");
  const candidates = ["8082", "8083", "8084", "8085", "8086", "8087", "8088", "8089"];
  return execFileSync(process.execPath, [getPort, ...candidates], {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  }).trim();
}

addRepoBinsToPath();
process.env.PASEO_LISTEN ||= DEFAULT_DEV_LISTEN;
await configureDevHome();

process.env.PASEO_DEV_ROOT = resolveDevRoot(process.env);
const runtime = resolveDevRuntime(process.env);
process.env.PASEO_ELECTRON_FLAGS = runtime.electronFlags;
process.env.PASEO_ELECTRON_USER_DATA_DIR = runtime.userDataDir;
mkdirSync(runtime.userDataDir, { recursive: true });

process.env.EXPO_PORT ||= findExpoPort();
process.env.EXPO_DEV_URL = `http://localhost:${process.env.EXPO_PORT}`;
process.env.PASEO_DAEMON_ENDPOINT = resolveDevDaemonEndpoint(process.env);
process.env.PASEO_CORS_ORIGINS ||= "*";

runCommand("npm", ["run", "build:main"], { cwd: desktopDir });

printBanner("Paseo Desktop Dev", [
  ["Metro", process.env.EXPO_DEV_URL],
  ["Daemon", process.env.PASEO_LISTEN],
  ["Home", process.env.PASEO_HOME],
  ["userData", process.env.PASEO_ELECTRON_USER_DATA_DIR],
]);

// In-process, so the signal-handling runner is the process that was launched.
await import("./dev-runner.mjs");
