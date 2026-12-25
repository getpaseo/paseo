#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  addRepoBinsToPath,
  configureDevHome,
  DEFAULT_DEV_LISTEN,
  printBanner,
  repoRoot,
} from "./dev-home.mjs";
import { runCommand, runForeground } from "./run-command.mjs";

addRepoBinsToPath();
process.env.PASEO_LISTEN ||= DEFAULT_DEV_LISTEN;
await configureDevHome();

if (!process.env.PASEO_LOCAL_MODELS_DIR) {
  process.env.PASEO_LOCAL_MODELS_DIR = join(homedir(), ".paseo", "models", "local-speech");
  mkdirSync(process.env.PASEO_LOCAL_MODELS_DIR, { recursive: true });
}

printBanner("Paseo Dev Daemon", [
  ["Home", process.env.PASEO_HOME],
  ["Models", process.env.PASEO_LOCAL_MODELS_DIR],
  ["Listen", process.env.PASEO_LISTEN],
]);

process.env.PASEO_CORS_ORIGINS ||= "*";
process.env.PASEO_NODE_INSPECT ||= "--inspect=0";

if (process.env.PASEO_SKIP_DEV_SERVER_BUILD !== "1") {
  runCommand("npm", ["run", "build:server-deps"], { cwd: repoRoot });
}
runForeground("npm", ["run", "dev:server:watch"], { cwd: repoRoot });
