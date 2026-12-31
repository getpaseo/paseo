import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

/** Makes Git take at least `seconds` to write each file it checks out from `repoDir`. */
export function slowDownCheckout(repoDir: string, seconds: number): void {
  execFileSync("git", ["config", "filter.slow.smudge", `sleep ${seconds} && cat`], {
    cwd: repoDir,
    stdio: "pipe",
  });
  const infoDir = path.join(repoDir, ".git", "info");
  mkdirSync(infoDir, { recursive: true });
  appendFileSync(path.join(infoDir, "attributes"), "* filter=slow\n");
}
