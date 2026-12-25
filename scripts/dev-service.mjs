#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { workspaceServiceEnv } from "./dev-home.mjs";

const launchers = {
  daemon: "./dev-daemon.mjs",
  app: "./dev-app.mjs",
  desktop: "../packages/desktop/scripts/dev.mjs",
};

const service = process.argv[2];
if (!Object.hasOwn(launchers, service)) {
  console.error(`Usage: node scripts/dev-service.mjs <${Object.keys(launchers).join("|")}>`);
  process.exit(1);
}

Object.assign(process.env, workspaceServiceEnv(service, process.env, process.cwd()));
const launcher = new URL(launchers[service], import.meta.url);
// The launcher must see the argv it gets when run directly: the desktop runner passes extra
// arguments on to Electron.
process.argv.splice(1, 2, fileURLToPath(launcher));
// The launcher runs in this process, so the signals Paseo's terminal sends on stop reach it.
await import(launcher.href);
