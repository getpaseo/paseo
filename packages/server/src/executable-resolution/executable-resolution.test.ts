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
import {
  expandWindowsEnvironmentVariables,
  mergeWindowsPathValues,
  parseWindowsRegistryPath,
  readWindowsEnvironmentPath,
  refreshWindowsProcessPath,
  windowsExecutableResolution,
} from "./windows.js";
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

    test("finds a .cmd for an extensionless absolute path", async () => {
      const dir = makeTempDir();
      const command = path.join(dir, "codex");
      const cmd = writeExecutable(`${command}.cmd`, "@echo off\r\necho 0.1\r\n");

      expectWindowsPathsEqual(await findExecutable(command), cmd);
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

describe("Windows environment PATH refresh", () => {
  const registryOutput = (value: string, type = "REG_EXPAND_SZ"): string =>
    ["", "HKEY_CURRENT_USER\\Environment", `    Path    ${type}    ${value}`, ""].join("\r\n");

  test("parses a registry Path value including spaces", () => {
    expect(
      parseWindowsRegistryPath(registryOutput("C:\\Program Files\\Tool;C:\\Tools", "REG_SZ")),
    ).toBe("C:\\Program Files\\Tool;C:\\Tools");
  });

  test("returns null when the query output has no Path value", () => {
    expect(
      parseWindowsRegistryPath(
        "ERROR: The system was unable to find the specified registry key or value.",
      ),
    ).toBeNull();
  });

  test("expands registry environment variables case-insensitively", () => {
    expect(
      expandWindowsEnvironmentVariables("%USERPROFILE%\\bin;%SystemRoot%\\Tools", {
        UserProfile: "C:\\Users\\paseo",
        SYSTEMROOT: "C:\\Windows",
      }),
    ).toBe("C:\\Users\\paseo\\bin;C:\\Windows\\Tools");
  });

  test("merges PATH values without reordering or duplicating entries", () => {
    expect(
      mergeWindowsPathValues(
        'C:\\Windows;"C:\\Program Files\\Node";C:\\Windows\\',
        "C:\\Tools;c:\\program files\\node",
      ),
    ).toBe("C:\\Windows;C:\\Program Files\\Node;C:\\Tools");
  });

  test("reads machine and user Path values in Windows order", async () => {
    const outputs: Record<string, string> = {
      "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment":
        registryOutput("%SystemRoot%\\System32"),
      "HKCU\\Environment": registryOutput("%USERPROFILE%\\bin"),
    };
    const exec = async (_file: string, args: string[]): Promise<string> => {
      const key = args[1] ?? "";
      const output = outputs[key];
      if (!output) {
        throw new Error("missing registry value");
      }
      return output;
    };

    await expect(
      readWindowsEnvironmentPath({
        platform: "win32",
        env: {
          SystemRoot: "C:\\Windows",
          USERPROFILE: "C:\\Users\\paseo",
        },
        exec,
      }),
    ).resolves.toBe("C:\\Windows\\System32;C:\\Users\\paseo\\bin");
  });

  test("appends missing registry entries to the process PATH", async () => {
    const env = {
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\paseo",
      Path: "C:\\Windows\\System32",
    };
    const exec = async (_file: string, args: string[]): Promise<string> => {
      if (args[1] === "HKCU\\Environment") {
        return registryOutput("C:\\Users\\paseo\\.kimi-code\\bin;%SystemRoot%\\System32");
      }
      // A key without a Path value exits non-zero, the way reg.exe reports it.
      const missing = new Error("missing registry value") as Error & { code: number };
      missing.code = 1;
      throw missing;
    };

    await expect(refreshWindowsProcessPath({ platform: "win32", env, exec })).resolves.toEqual({
      added: ["C:\\Users\\paseo\\.kimi-code\\bin"],
    });
    expect(env.Path).toBe("C:\\Windows\\System32;C:\\Users\\paseo\\.kimi-code\\bin");
  });

  test("does nothing outside Windows", async () => {
    const env = { PATH: "/usr/bin" };
    await expect(refreshWindowsProcessPath({ platform: "linux", env })).resolves.toEqual({
      added: [],
    });
    expect(env.PATH).toBe("/usr/bin");
  });

  test("reports a registry query that failed rather than found nothing", async () => {
    // A key with no Path value exits non-zero and contributes nothing, which is
    // the common case. A query that cannot run at all — a timeout, a denied
    // key, a missing reg.exe — is different: silently treating it as "no
    // entries" would leave the provider unavailable with nothing in the logs.
    const env = {
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\paseo",
      Path: "C:\\Windows\\System32",
    };
    const exec = vi.fn(async (_file: string, _args: string[]): Promise<string> => {
      throw new Error("reg.exe timed out");
    });

    await expect(refreshWindowsProcessPath({ platform: "win32", env, exec })).rejects.toThrow(
      /registry/i,
    );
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
