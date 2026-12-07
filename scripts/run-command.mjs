import { spawnSync } from "node:child_process";

// Runs a build step and exits with its status when it fails.
export function runCommand(command, args, options) {
  const result = spawn(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
  return result;
}

function spawn(command, args, options) {
  if (process.platform !== "win32") return spawnSync(command, args, options);
  // npm, npx and the Gradle wrapper are .cmd/.bat files, which only cmd.exe can start. It takes
  // one command line: Node passes an `args` array to a shell unquoted.
  const commandLine = [command, ...args.map((arg) => `"${arg}"`)].join(" ");
  return spawnSync(commandLine, { ...options, shell: true });
}
