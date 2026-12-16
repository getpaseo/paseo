import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { daemonRunnerArgs } from "./runner-args.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-local-daemon-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("daemonRunnerArgs", () => {
  it("runs a TypeScript entry from a directory that has no node_modules", () => {
    const entry = path.join(tempDir(), "entry.ts");
    writeFileSync(entry, "const ok: string = 'started';\nconsole.log(ok);\n");

    const result = spawnSync(process.execPath, daemonRunnerArgs(entry), {
      cwd: tempDir(),
      encoding: "utf8",
    });

    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("started");
  });

  it("passes a built entry through unchanged", () => {
    expect(daemonRunnerArgs("/x/supervisor-entrypoint.js")).toEqual([
      "/x/supervisor-entrypoint.js",
    ]);
  });
});
