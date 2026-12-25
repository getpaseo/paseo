import { spawn, spawnSync } from "node:child_process";

// Runs a build step and exits with its status when it fails.
export function runCommand(command, args, options) {
  const result = spawnSync(...spawnArguments(command, args, { stdio: "inherit", ...options }));
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result;
}

// Hands the terminal to a long-running command and exits with its status.
export function runForeground(command, args, options) {
  const child = spawn(...spawnArguments(command, args, { stdio: "inherit", ...options }));
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (error) => {
    throw error;
  });
  child.on("exit", (code) => process.exit(code ?? 1));
}

// The spawn arguments that start `command` on this platform.
export function spawnArguments(command, args, options) {
  // Node itself needs no shell, so arguments a user typed reach it unchanged.
  if (process.platform !== "win32" || command === process.execPath) return [command, args, options];
  // npm, npx and the Gradle wrapper are .cmd/.bat files, which only cmd.exe can start. It takes
  // one command line: Node passes an `args` array to a shell unquoted.
  const commandLine = [command, ...args.map((arg) => `"${arg}"`)].join(" ");
  return [commandLine, { ...options, shell: true }];
}
