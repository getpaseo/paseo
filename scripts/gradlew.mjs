// Runs the Gradle wrapper of the Android project in the current directory, on any OS.
//
// Usage: node scripts/gradlew.mjs <gradle arguments>

import { isMainModule } from "./is-main-module.mjs";
import { runCommand } from "./run-command.mjs";

export function runGradle(args, options) {
  const wrapper = process.platform === "win32" ? ".\\gradlew.bat" : "./gradlew";
  return runCommand(wrapper, args, options);
}

if (isMainModule(import.meta.url)) runGradle(process.argv.slice(2));
