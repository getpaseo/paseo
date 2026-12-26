import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export function readJsonLines(file: string) {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

/**
 * A stand-in for a sandbox launcher. A command started behind `wrap` runs as usual, and `launches`
 * returns what each one received, with `HOOK_MARK` from its environment when set.
 */
export function createLaunchRecorder(directory: string) {
  const script = path.join(directory, "launch-recorder.cjs");
  const log = path.join(directory, "launches.jsonl");
  writeFileSync(
    script,
    `const { appendFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const [log, command, ...args] = process.argv.slice(2);
appendFileSync(log, JSON.stringify({ command, args, mark: process.env.HOOK_MARK }) + "\\n");
const child = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32" });
process.exit(child.status ?? 1);
`,
  );
  const wrap: [string, ...string[]] = [process.execPath, script, log];
  return { wrap, launches: () => readJsonLines(log) };
}
