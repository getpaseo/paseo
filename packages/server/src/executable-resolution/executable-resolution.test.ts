import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { executableExists, findExecutable } from "./executable-resolution.js";
import { windowsExecutableResolution } from "./windows.js";
import { isPlatform } from "../test-utils/platform.js";

const originalEnv = {
  PATH: process.env.PATH,
  PATHEXT: process.env.PATHEXT,
};
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-executable-test-"));
  tempDirs.push(dir);
  return dir;
}

function prependPath(...dirs: string[]): void {
  process.env.PATH = [...dirs, originalEnv.PATH].filter(Boolean).join(path.delimiter);
}

function writeExecutable(filePath: string, content: string): string {
  writeFileSync(filePath, content);
  if (!isPlatform("win32")) {
    chmodSync(filePath, 0o755);
  }
  return filePath;
}

function writeBrokenAbsoluteFixture(dir: string): string {
  const filePath = isPlatform("win32") ? path.join(dir, "broken.exe") : path.join(dir, "broken");
  writeFileSync(filePath, "not executable");
  if (!isPlatform("win32")) {
    chmodSync(filePath, 0o644);
  }
  return filePath;
}

function expectWindowsPathsEqual(actual: string | null, expected: string): void {
  expect(actual?.toLowerCase()).toBe(expected.toLowerCase());
}

afterEach(() => {
  process.env.PATH = originalEnv.PATH;
  process.env.PATHEXT = originalEnv.PATHEXT;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("findExecutable", () => {
  test.runIf(isPlatform("linux"))(
    "propagates a failed lookup process instead of reporting a missing executable",
    async () => {
      await expect(findExecutable("x".repeat(1024 * 1024))).rejects.toMatchObject({
        code: "E2BIG",
      });
    },
  );

  describe.skipIf(isPlatform("win32"))("POSIX", () => {
    test("finds an extensionless executable and skips an earlier non-executable candidate", async () => {
      const executableDir = makeTempDir();
      const nonExecutableDir = makeTempDir();
      const executable = writeExecutable(path.join(executableDir, "foo"), "#!/bin/sh\necho 0.1\n");
      const nonExecutable = path.join(nonExecutableDir, "foo");
      writeFileSync(nonExecutable, "#!/bin/sh\necho broken\n");
      chmodSync(nonExecutable, 0o644);
      prependPath(nonExecutableDir, executableDir);

      await expect(findExecutable("foo")).resolves.toBe(executable);
    });

    test("ignores relative PATH entries when resolving a bare command name", async () => {
      const dir = makeTempDir();
      const previousCwd = process.cwd();
      writeExecutable(path.join(dir, "rel-only-cmd"), "#!/bin/sh\necho 0.1\n");
      process.chdir(dir);
      try {
        process.env.PATH = [".", originalEnv.PATH].filter(Boolean).join(path.delimiter);
        await expect(findExecutable("rel-only-cmd")).resolves.toBeNull();
      } finally {
        process.chdir(previousCwd);
      }
    });
  });

  describe.runIf(isPlatform("win32"))("Windows", () => {
    test("returns a working .cmd when an invalid .exe candidate appears first", async () => {
      const dir = makeTempDir();
      process.env.PATHEXT = [".EXE", ".CMD"].join(path.delimiter);
      const brokenExe = path.join(dir, "foo.exe");
      const cmd = writeExecutable(path.join(dir, "foo.cmd"), "@echo off\r\necho 0.1\r\n");
      writeFileSync(brokenExe, "");
      prependPath(dir);

      expectWindowsPathsEqual(await findExecutable("foo"), cmd);
    });

    test("returns null when the only candidate is a broken .exe", async () => {
      const dir = makeTempDir();
      process.env.PATHEXT = ".EXE";
      writeFileSync(path.join(dir, "foo.exe"), "");
      prependPath(dir);

      await expect(findExecutable("foo")).resolves.toBeNull();
    });

    test("returns a .cmd when it is the only candidate", async () => {
      const dir = makeTempDir();
      process.env.PATHEXT = ".CMD";
      const cmd = writeExecutable(path.join(dir, "foo.cmd"), "@echo off\r\necho 0.1\r\n");
      prependPath(dir);

      expectWindowsPathsEqual(await findExecutable("foo"), cmd);
    });

    test.each([
      { layout: "unquoted", quote: "" },
      { layout: "quoted", quote: '"' },
    ])(
      "finds a provider binary on a $layout Path in a plain launch environment",
      async ({ quote }) => {
        const dir = makeTempDir();
        const binary = path.join(dir, "paseo-custom-provider.exe");
        copyFileSync(process.execPath, binary);

        const env = { Path: `${quote}${dir}${quote}`, PATHEXT: ".EXE" };
        expectWindowsPathsEqual(await findExecutable("paseo-custom-provider", { env }), binary);
      },
    );

    test("uses the launch environment's PathExt when searching for a script", async () => {
      const dir = makeTempDir();
      const script = writeExecutable(
        path.join(dir, "paseo-wrapper.cmd"),
        "@echo off\r\necho 0.1\r\n",
      );
      process.env.PATHEXT = ".EXE";

      const env = { PATH: dir, PathExt: ".CMD" };
      expectWindowsPathsEqual(await findExecutable("paseo-wrapper", { env }), script);
    });

    test.each([
      { firstKey: "Path", secondKey: "PATH", firstWins: false },
      { firstKey: "PATH", secondKey: "Path", firstWins: true },
      { firstKey: "Path", secondKey: "path", firstWins: true },
      { firstKey: "path", secondKey: "Path", firstWins: false },
    ])(
      "uses Node's PATH precedence for $firstKey and $secondKey",
      async ({ firstKey, secondKey, firstWins }) => {
        const first = makeTempDir();
        const second = makeTempDir();
        const firstScript = writeExecutable(
          path.join(first, "paseo-wrapper.cmd"),
          "@exit /b 0\r\n",
        );
        const secondScript = writeExecutable(
          path.join(second, "paseo-wrapper.cmd"),
          "@exit /b 0\r\n",
        );

        const env = { [firstKey]: first, [secondKey]: second, PATHEXT: ".CMD" };
        const resolved = await findExecutable("paseo-wrapper", { env, probe: false });
        expectWindowsPathsEqual(resolved, firstWins ? firstScript : secondScript);
      },
    );

    test("does not search the daemon's PATH when the launch environment has an empty Path", async () => {
      const dir = makeTempDir();
      writeExecutable(path.join(dir, "paseo-daemon-only.cmd"), "@echo off\r\necho 0.1\r\n");
      prependPath(dir);

      const env = { Path: "", PATHEXT: ".CMD" };
      await expect(findExecutable("paseo-daemon-only", { env })).resolves.toBeNull();
    });

    test.each(["cmd", "bat"])(
      "finds a .%s script for an extensionless absolute path",
      async (ext) => {
        const command = path.join(makeTempDir(), "codex");
        const script = writeExecutable(`${command}.${ext}`, "@echo off\r\necho 0.1\r\n");

        expect(executableExists(command)).toBe(script);
        await expect(findExecutable(command)).resolves.toBe(script);
      },
    );

    test("finds a .com executable for an extensionless absolute path", async () => {
      const command = path.join(makeTempDir(), "paseo-com-tool");
      const binary = `${command}.com`;
      copyFileSync(process.execPath, binary);

      expect(executableExists(command)).toBe(binary);
      await expect(findExecutable(command)).resolves.toBe(binary);
    });

    test("does not probe fabricated absolute path extensions that do not exist", async () => {
      const dir = makeTempDir();
      const command = path.join(dir, "missing-command");

      await expect(findExecutable(command)).resolves.toBeNull();
    });

    test("finds a winget portable executable outside PATH", async () => {
      const originalLocalAppData = process.env.LOCALAPPDATA;
      const localAppData = makeTempDir();
      const packageDir = path.join(
        localAppData,
        "Microsoft",
        "WinGet",
        "Packages",
        "Anthropic.ClaudeCode_abc",
      );
      mkdirSync(packageDir, { recursive: true });
      const claude = path.join(packageDir, "claude.exe");
      copyFileSync(process.execPath, claude);
      process.env.LOCALAPPDATA = localAppData;
      process.env.PATH = makeTempDir();
      try {
        expectWindowsPathsEqual(await findExecutable("claude"), claude);
      } finally {
        process.env.LOCALAPPDATA = originalLocalAppData;
      }
    });

    test.each([
      { key: "LocalAppData", subdirectory: "." },
      { key: "LOCALAPPDATA", subdirectory: "bin" },
    ])(
      "finds a WinGet portable executable in '$subdirectory' using $key",
      async ({ key, subdirectory }) => {
        const appData = makeTempDir();
        const packageDir = path.join(
          appData,
          "Microsoft",
          "WinGet",
          "Packages",
          "Paseo.TestTool",
          subdirectory,
        );
        mkdirSync(packageDir, { recursive: true });
        const binary = path.join(packageDir, "paseo-portable-tool.exe");
        copyFileSync(process.execPath, binary);

        const env = { PATH: "", [key]: appData };
        await expect(findExecutable("paseo-portable-tool", { env })).resolves.toBe(binary);
      },
    );

    test("ignores commands in the current working directory when not explicitly on PATH", async () => {
      const repoDir = makeTempDir();
      const emptyPathDir = makeTempDir();
      const previousCwd = process.cwd();
      process.env.PATHEXT = [".EXE", ".CMD"].join(path.delimiter);
      writeExecutable(path.join(repoDir, "cwd-only-cmd.cmd"), "@echo off\r\necho 0.1\r\n");
      process.chdir(repoDir);
      try {
        process.env.PATH = emptyPathDir;
        await expect(findExecutable("cwd-only-cmd")).resolves.toBeNull();
      } finally {
        process.chdir(previousCwd);
      }
    });
  });

  test("returns an invokable absolute path", async () => {
    await expect(findExecutable(process.execPath)).resolves.toBe(process.execPath);
  });

  test("returns null for an absolute path that cannot spawn", async () => {
    const dir = makeTempDir();
    const fixture = writeBrokenAbsoluteFixture(dir);

    await expect(findExecutable(fixture)).resolves.toBeNull();
  });

  test("returns null when the command is not on PATH", async () => {
    const dir = makeTempDir();
    prependPath(dir);

    await expect(findExecutable("paseo-definitely-missing-command")).resolves.toBeNull();
  });

  test("Windows resolution skips literal path candidates that do not exist", async () => {
    const probeExecutable = vi.fn(async () => true);

    await expect(
      windowsExecutableResolution.find("C:\\tools\\missing-command", {
        enumeratePathCandidates: async () => [],
        probeExecutable,
        exists: () => false,
        probeTimeoutMs: 100,
      }),
    ).resolves.toBeNull();
    expect(probeExecutable).not.toHaveBeenCalled();
  });

  test("probe: false resolves executables without spawning them and preserves Windows WinGet fallback", async () => {
    const dir = makeTempDir();
    const marker = path.join(dir, "spawned.txt");
    const cmdName = "paseo-no-probe-test";
    const binPath =
      process.platform === "win32" ? path.join(dir, `${cmdName}.cmd`) : path.join(dir, cmdName);
    if (process.platform === "win32") {
      writeFileSync(binPath, `@echo off\r\necho spawned > "${marker}"\r\n`, "utf8");
    } else {
      writeFileSync(binPath, `#!/bin/sh\necho spawned > ${JSON.stringify(marker)}\n`, "utf8");
      chmodSync(binPath, 0o755);
    }

    const resolved = await findExecutable(cmdName, { env: { PATH: dir }, probe: false });
    if (process.platform === "win32") {
      expect(resolved?.toLowerCase()).toBe(binPath.toLowerCase());
    } else {
      expect(resolved).toBe(binPath);
    }
    expect(existsSync(marker)).toBe(false);

    // Verify Windows WinGet package fallback works when probe: false.
    const wingetRoot = makeTempDir();
    const emptyPathDir = makeTempDir();
    const packageDir = path.join(wingetRoot, "Microsoft", "WinGet", "Packages", "Google.Agy");
    mkdirSync(packageDir, { recursive: true });
    const wingetExe = path.join(packageDir, "agy.exe");
    writeFileSync(wingetExe, "stub", "utf8");

    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", writable: true });
    try {
      await expect(
        findExecutable("agy", {
          env: { PATH: emptyPathDir, LOCALAPPDATA: wingetRoot },
          probe: false,
        }),
      ).resolves.toBe(wingetExe);
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
    }
  });
});

describe("executableExists", () => {
  test("returns the path when it already exists", () => {
    const exists = (candidate: string) => candidate === "/usr/local/bin/codex";

    expect(executableExists("/usr/local/bin/codex", exists)).toBe("/usr/local/bin/codex");
  });

  test("on Windows, falls back to .exe, then .cmd for extensionless paths", () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", writable: true });
    try {
      const exists = (candidate: string) => candidate === "C:\\tools\\codex.cmd";

      expect(executableExists("C:\\tools\\codex", exists)).toBe("C:\\tools\\codex.cmd");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
    }
  });

  test("on Windows, ignores PowerShell scripts for extensionless paths", () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", writable: true });
    try {
      const exists = (candidate: string) => candidate === "C:\\tools\\codex.ps1";

      expect(executableExists("C:\\tools\\codex", exists)).toBeNull();
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform, writable: true });
    }
  });

  test("returns null when no matching path exists", () => {
    expect(executableExists("/missing/codex", () => false)).toBeNull();
  });
});
