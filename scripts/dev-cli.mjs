#!/usr/bin/env node
// `npm run cli`: the in-repo CLI from source, against this checkout's dev daemon.
import { createRequire } from "node:module";
import { join } from "node:path";
import { configureDevHome, DEFAULT_DEV_LISTEN, repoRoot } from "./dev-home.mjs";
import { runForeground } from "./run-command.mjs";

const servicePort = process.env.PASEO_SERVICE_DAEMON_PORT;
process.env.PASEO_LISTEN ||= servicePort ? `0.0.0.0:${servicePort}` : DEFAULT_DEV_LISTEN;
await configureDevHome();

runForeground(process.execPath, [
  createRequire(import.meta.url).resolve("tsx/cli"),
  join(repoRoot, "packages/cli/src/index.js"),
  ...process.argv.slice(2),
]);
