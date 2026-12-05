import { spawn } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { compileWindowsCliStub } = require("../../../scripts/windows-cli-stub.js");

import {
  cleanupWindowsCliBackups,
  removeWindowsCliExecutable,
  replaceWindowsCliExecutable,
} from "./windows-cli-install";

const backupFile = /^paseo\.exe\.\d+\.\d+\.old$/;

function backupsIn(dir: string): string[] {
  return readdirSync(dir).filter((entry) => backupFile.test(entry));
}

function startRunningStub(exePath: string) {
  writeFileSync(join(dirname(exePath), "paseo.target"), `${process.execPath}\r\n`, "utf8");
  const child = spawn(exePath, ["-e", "setTimeout(()=>process.exit(0),30000)"], {
    stdio: "ignore",
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return { child, exited };
}

describe("windows cli install filesystem helpers", () => {
  it.skipIf(process.platform !== "win32")("skips rewriting an identical exe", async () => {
    const root = mkdtempSync(join(tmpdir(), "paseo cli replace-"));
    try {
      const shimPath = join(root, "bundled", "paseo.exe");
      const targetPath = join(root, "bin", "paseo.exe");
      mkdirSync(dirname(shimPath), { recursive: true });
      mkdirSync(dirname(targetPath), { recursive: true });
      compileWindowsCliStub(shimPath);
      copyFileSync(shimPath, targetPath);
      const before = statSync(targetPath);

      await replaceWindowsCliExecutable(shimPath, targetPath);

      expect(statSync(targetPath).ino).toBe(before.ino);
      expect(readFileSync(targetPath).equals(readFileSync(shimPath))).toBe(true);
      expect(backupsIn(dirname(targetPath))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")(
    "replaces a running exe without EPERM or EBUSY",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "paseo cli running-"));
      try {
        const shimPath = join(root, "bundled", "paseo.exe");
        const targetPath = join(root, "bin", "paseo.exe");
        mkdirSync(dirname(shimPath), { recursive: true });
        mkdirSync(dirname(targetPath), { recursive: true });
        compileWindowsCliStub(targetPath);
        const replacement = Buffer.concat([readFileSync(targetPath), Buffer.from([0])]);
        writeFileSync(shimPath, replacement);

        const running = startRunningStub(targetPath);
        try {
          await replaceWindowsCliExecutable(shimPath, targetPath);

          expect(readFileSync(targetPath).equals(replacement)).toBe(true);
          // The running image stays locked, so its renamed backup survives until the sweep.
          expect(backupsIn(dirname(targetPath)).length).toBe(1);
        } finally {
          running.child.kill();
          await running.exited;
        }

        await cleanupWindowsCliBackups(targetPath);
        expect(backupsIn(dirname(targetPath))).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "restores the previous exe when the copy fails",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "paseo cli restore-"));
      try {
        const shimPath = join(root, "bundled", "missing.exe");
        const targetPath = join(root, "bin", "paseo.exe");
        mkdirSync(dirname(targetPath), { recursive: true });
        compileWindowsCliStub(targetPath);
        const original = readFileSync(targetPath);

        await expect(replaceWindowsCliExecutable(shimPath, targetPath)).rejects.toMatchObject({
          code: "ENOENT",
        });

        expect(readFileSync(targetPath).equals(original)).toBe(true);
        expect(backupsIn(dirname(targetPath))).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "parks a running exe instead of failing to remove it",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "paseo cli remove-"));
      try {
        const targetPath = join(root, "bin", "paseo.exe");
        mkdirSync(dirname(targetPath), { recursive: true });
        compileWindowsCliStub(targetPath);

        const running = startRunningStub(targetPath);
        try {
          await removeWindowsCliExecutable(targetPath);
          expect(statSync(targetPath, { throwIfNoEntry: false })).toBeUndefined();
          expect(backupsIn(dirname(targetPath)).length).toBe(1);
        } finally {
          running.child.kill();
          await running.exited;
        }

        await cleanupWindowsCliBackups(targetPath);
        expect(backupsIn(dirname(targetPath))).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
