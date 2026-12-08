#!/usr/bin/env node
import {
  addRepoBinsToPath,
  configureDevHome,
  DEFAULT_DEV_LISTEN,
  gitOutput,
  printBanner,
  repoRoot,
  resolveDevDaemonEndpoint,
} from "./dev-home.mjs";
import { runForeground } from "./run-command.mjs";

addRepoBinsToPath();
process.env.PASEO_LISTEN ||= DEFAULT_DEV_LISTEN;
await configureDevHome();

const port = process.env.EXPO_PORT || "8081";
const daemonEndpoint = resolveDevDaemonEndpoint(process.env);

printBanner("Paseo App Dev", [
  ["Metro", `http://localhost:${port}`],
  ["Daemon", daemonEndpoint],
  ["Home", process.env.PASEO_HOME],
]);

process.env.BROWSER ||= "none";
process.env.APP_VARIANT = "development";
process.env.EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL = gitOutput(["branch", "--show-current"], repoRoot);
process.env.EXPO_PUBLIC_LOCAL_DAEMON = daemonEndpoint;

runForeground("npm", ["run", "start:expo", "--workspace=@getpaseo/app", "--", "--port", port], {
  cwd: repoRoot,
});
