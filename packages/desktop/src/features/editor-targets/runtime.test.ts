import { execFileSync, type SpawnOptions } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { listAvailableEditorTargets, openEditorTarget } from "./registry.js";
import { createEditorTargetRuntime, type WindowsCommandFs } from "./runtime.js";
import { zedTarget } from "./targets/zed.js";

interface SpawnRecord {
  command: string;
  args: string[];
  options: SpawnOptions;
  unrefed: boolean;
}

function recordSpawns(records: SpawnRecord[]) {
  return (command: string, args: string[], options: SpawnOptions) => {
    const record = { command, args, options, unrefed: false };
    records.push(record);
    const child = {
      once(event: "error" | "spawn", handler: (error?: Error) => void) {
        if (event === "spawn") queueMicrotask(() => handler());
        return child;
      },
      unref() {
        record.unrefed = true;
      },
    };
    return child;
  };
}

function createFakeWindowsCommandFs(input: {
  directories: Record<string, readonly string[] | NodeJS.ErrnoException>;
  existingPaths?: ReadonlySet<string>;
}): WindowsCommandFs {
  const existing =
    input.existingPaths ??
    new Set(
      Object.entries(input.directories).flatMap(([dir, entries]) =>
        Array.isArray(entries) ? entries.map((name) => `${dir}/${name}`) : [],
      ),
    );
  return {
    async readdir(directory) {
      const entry = input.directories[directory];
      if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      if (!Array.isArray(entry)) throw entry;
      return entry;
    },
    async stat(candidate) {
      if (!existing.has(candidate)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return {};
    },
  };
}

describe("editor target runtime", () => {
  it("reads Windows PATH lazily, exits before later dirs on a hit, and caches scanned dirs per runtime", async () => {
    const readdirCalls: string[] = [];
    const runtime = createEditorTargetRuntime({
      platform: "win32",
      env: {
        PATH: ["C:/first", "C:/first", "\\\\unreachable\\share", "C:/later"].join(";"),
      },
      windowsCommandFs: {
        async readdir(directory) {
          readdirCalls.push(directory);
          if (directory === "C:/first") return ["code.cmd"];
          if (directory === "C:/later") return ["cursor.exe"];
          throw Object.assign(new Error("UNKNOWN"), { code: "UNKNOWN" });
        },
        async stat(candidate) {
          if (candidate === "C:/first/code.cmd" || candidate === "C:/later/cursor.exe") return {};
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      },
    });

    expect(await runtime.resolveCommand(["code"])).toBe("C:/first/code.cmd");
    expect(readdirCalls).toEqual(["C:/first"]);

    expect(await runtime.resolveCommand(["cursor"])).toBe("C:/later/cursor.exe");
    expect(readdirCalls).toEqual(["C:/first", "\\\\unreachable\\share", "C:/later"]);

    expect(await runtime.resolveCommand(["missing"])).toBeNull();
    expect(readdirCalls).toEqual(["C:/first", "\\\\unreachable\\share", "C:/later"]);
  });

  it("falls back to stat when Windows directory listing is denied, but skips missing or unreachable dirs", async () => {
    const statCalls: string[] = [];
    const deniedEperm = Object.assign(new Error("EPERM"), { code: "EPERM" });
    const deniedEacces = Object.assign(new Error("EACCES"), { code: "EACCES" });
    const unreachable = Object.assign(new Error("UNKNOWN"), { code: "UNKNOWN" });
    const baseFs = createFakeWindowsCommandFs({
      directories: {
        "C:/missing": Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
        "\\\\unreachable\\share": unreachable,
        "C:/no-list-eperm": deniedEperm,
        "C:/no-list-eacces": deniedEacces,
      },
      existingPaths: new Set(["C:/no-list-eperm/code.cmd", "C:/no-list-eacces/cursor.exe"]),
    });
    const runtime = createEditorTargetRuntime({
      platform: "win32",
      env: {
        PATH: [
          "C:/missing",
          "\\\\unreachable\\share",
          "C:/no-list-eperm",
          "C:/no-list-eacces",
        ].join(";"),
      },
      windowsCommandFs: {
        readdir: baseFs.readdir,
        stat(candidate) {
          statCalls.push(candidate);
          return baseFs.stat(candidate);
        },
      },
    });

    expect(await runtime.resolveCommand(["code"])).toBe("C:/no-list-eperm/code.cmd");
    expect(await runtime.resolveCommand(["cursor"])).toBe("C:/no-list-eacces/cursor.exe");
    expect(statCalls.some((candidate) => candidate.startsWith("C:/missing/"))).toBe(false);
    expect(statCalls.some((candidate) => candidate.startsWith("\\\\unreachable\\share/"))).toBe(
      false,
    );
  });

  it("defers case sensitivity to stat and handles explicit extensions, absolute paths, and relative subpaths", async () => {
    const readdirCalls: string[] = [];
    const baseFs = createFakeWindowsCommandFs({
      directories: {
        "C:/case-sensitive": ["KIRO.cmd"],
        "C:/dir-a": ["CoDe.CmD", "zed.bat"],
        "C:/dir-b": ["kiro.cmd", "code.exe"],
      },
      // Simulate C:/case-sensitive rejecting lowercase kiro.cmd while C:/dir-a is case-insensitive.
      existingPaths: new Set([
        "C:/case-sensitive/KIRO.cmd",
        "C:/dir-a/code.cmd",
        "C:/dir-a/zed.bat",
        "C:/dir-b/kiro.cmd",
        "C:/dir-b/code.exe",
        "C:/dir-b/sub/tool.cmd",
        "C:/Installed/editor.exe",
      ]),
    });
    const runtime = createEditorTargetRuntime({
      platform: "win32",
      env: { PATH: "C:/case-sensitive;C:/dir-a;C:/dir-b" },
      windowsCommandFs: {
        readdir(directory) {
          readdirCalls.push(directory);
          return baseFs.readdir(directory);
        },
        stat: baseFs.stat,
      },
    });

    expect(await runtime.resolveCommand(["C:/Installed/editor.exe"])).toBe(
      "C:/Installed/editor.exe",
    );
    expect(readdirCalls).toEqual([]);

    expect(await runtime.resolveCommand(["kiro"])).toBe("C:/dir-b/kiro.cmd");
    expect(await runtime.resolveCommand(["C:/Missing/editor.exe", "code"])).toBe(
      "C:/dir-a/code.cmd",
    );
    expect(await runtime.resolveCommand(["zed.bat"])).toBe("C:/dir-a/zed.bat");
    expect(await runtime.resolveCommand(["zed.exe"])).toBeNull();
    expect(await runtime.resolveCommand(["sub/tool"])).toBe("C:/dir-b/sub/tool.cmd");
  });

  it("preserves Windows PATH, extension, junction, directory, and quote semantics on the real filesystem", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "paseo-editor-path-"));
    try {
      const first = path.join(root, "first");
      const second = path.join(root, "second");
      const junctionTarget = path.join(root, "junction-target");
      const junctionDir = path.join(root, "junction-dir");
      const quotedDir = path.join(root, "quoted-dir");
      await Promise.all([mkdir(first), mkdir(second), mkdir(junctionTarget), mkdir(quotedDir)]);
      await symlink(junctionTarget, junctionDir, "junction");
      await symlink(path.join(first, "missing"), path.join(first, "code.exe"), "junction");
      await writeFile(path.join(first, "code.cmd"), "");
      await writeFile(path.join(first, "code.bat"), "");
      await writeFile(path.join(first, "other.exe"), "");
      await writeFile(path.join(second, "code.exe"), "");
      await writeFile(path.join(junctionTarget, "cursor.cmd"), "");
      await mkdir(path.join(second, "zed.exe"));
      await writeFile(path.join(quotedDir, "trae.cmd"), "");

      const runtime = createEditorTargetRuntime({
        platform: "win32",
        env: {
          PATH: [path.join(root, "missing"), first, second, junctionDir, `"${quotedDir}"`].join(
            ";",
          ),
        },
      });

      expect(await runtime.resolveCommand(["code", "other"])).toBe(`${first}/code.cmd`);
      expect(await runtime.resolveCommand(["code.bat"])).toBe(`${first}/code.bat`);
      expect(await runtime.resolveCommand(["cursor"])).toBe(`${junctionDir}/cursor.cmd`);
      expect(await runtime.resolveCommand(["zed"])).toBe(`${second}/zed.exe`);
      expect(await runtime.resolveCommand(["trae"])).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")(
    "handles non-listable directories and NTFS case-sensitive directories on Windows",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "paseo-editor-win-"));
      const noListDir = path.join(root, "no-list");
      const caseSensitiveDir = path.join(root, "case-sensitive");
      const mixedCaseDir = path.join(root, "mixed-case");
      const fallbackDir = path.join(root, "fallback");
      const currentUser = process.env.USERNAME;
      await Promise.all([
        mkdir(noListDir),
        mkdir(caseSensitiveDir),
        mkdir(mixedCaseDir),
        mkdir(fallbackDir),
      ]);
      try {
        await writeFile(path.join(noListDir, "code.cmd"), "");
        await writeFile(path.join(mixedCaseDir, "CuRsOr.CmD"), "");
        await writeFile(path.join(fallbackDir, "kiro.cmd"), "");

        if (currentUser) {
          execFileSync("icacls", [noListDir, "/deny", `${currentUser}:(RD)`], { stdio: "pipe" });
        }

        let caseSensitiveEnabled = false;
        try {
          execFileSync("fsutil", ["file", "setCaseSensitiveInfo", caseSensitiveDir, "enable"], {
            stdio: "pipe",
          });
          caseSensitiveEnabled = true;
        } catch {
          caseSensitiveEnabled = false;
        }
        await writeFile(path.join(caseSensitiveDir, "KIRO.cmd"), "");

        const runtime = createEditorTargetRuntime({
          platform: "win32",
          env: { PATH: [noListDir, caseSensitiveDir, mixedCaseDir, fallbackDir].join(";") },
        });

        expect(await runtime.resolveCommand(["code"])).toBe(`${noListDir}/code.cmd`);
        expect(await runtime.resolveCommand(["cursor"])).toBe(`${mixedCaseDir}/cursor.cmd`);
        if (caseSensitiveEnabled) {
          expect(await runtime.resolveCommand(["kiro"])).toBe(`${fallbackDir}/kiro.cmd`);
        }
      } finally {
        if (currentUser) {
          try {
            execFileSync("icacls", [noListDir, "/remove:d", currentUser], { stdio: "pipe" });
          } catch {
            // Best-effort ACL restore before cleanup.
          }
        }
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("resolves non-Windows commands sequentially through pathExists without Windows extensions", async () => {
    const checked: string[] = [];
    const runtime = createEditorTargetRuntime({
      platform: "linux",
      env: { PATH: "/first:/second" },
      homeDirectory: "/home/dev",
      pathExists(candidate) {
        checked.push(candidate);
        return candidate === "/second/code";
      },
    });

    expect(await runtime.resolveCommand(["/missing/code", "code"])).toBe("/second/code");
    expect(checked).toEqual([
      "/missing/code",
      "/first//missing/code",
      "/second//missing/code",
      "/home/dev/.local/share/flatpak/exports/bin//missing/code",
      "/var/lib/flatpak/exports/bin//missing/code",
      "/first/code",
      "/second/code",
    ]);
  });

  it("resolves command aliases and safely launches Windows command scripts", async () => {
    const records: SpawnRecord[] = [];
    const binDir = "C:/Program Files/Editors & Tools/bin";
    const runtime = createEditorTargetRuntime({
      platform: "win32",
      env: {
        PATH: binDir,
        ELECTRON_RUN_AS_NODE: "1",
      },
      windowsCommandFs: createFakeWindowsCommandFs({
        directories: { [binDir]: ["code.cmd"] },
      }),
      spawn: recordSpawns(records),
    });

    const command = await runtime.resolveCommand(["missing", "code"]);
    if (!command) throw new Error("Expected the editor command to resolve");
    await runtime.spawnDetached({
      command,
      args: ["C:/repo & workspace", "C:/repo/src/file & calculator.ts"],
    });

    expect(records).toEqual([
      {
        command: '"C:/Program Files/Editors & Tools/bin/code.cmd"',
        args: ['"C:/repo & workspace"', '"C:/repo/src/file & calculator.ts"'],
        options: {
          detached: true,
          env: { PATH: binDir },
          shell: true,
          stdio: "ignore",
        },
        unrefed: true,
      },
    ]);
  });

  it("launches an explicitly selected macOS application bundle", async () => {
    const records: SpawnRecord[] = [];
    const runtime = createEditorTargetRuntime({
      platform: "darwin",
      env: {},
      homeDirectory: "/Users/me",
      // A version manager leaves Xcode.app as a symlink beside the real
      // bundles, so `open -a Xcode` finds no uniquely named application.
      pathExists: (targetPath) => targetPath === "/Applications/Xcode.app",
      spawn: (command, args, options) => {
        const record = { command, args, options, unrefed: false };
        records.push(record);
        const child = {
          once(event: "error" | "spawn", handler: (error?: Error) => void) {
            if (event === "spawn") queueMicrotask(() => handler());
            return child;
          },
          unref() {
            record.unrefed = true;
          },
        };
        return child;
      },
    });

    expect(runtime.hasMacApplication("Xcode")).toBe(true);
    const applicationPath = runtime.getMacApplicationBundle("Xcode");
    if (!applicationPath) throw new Error("Expected Xcode to resolve");
    await runtime.openMacApplication({
      applicationName: "Xcode",
      applicationPath,
      paths: ["/repo/App.xcworkspace"],
    });

    expect(records.map((record) => ({ command: record.command, args: record.args }))).toEqual([
      {
        command: "/usr/bin/open",
        args: ["-a", "/Applications/Xcode.app", "/repo/App.xcworkspace"],
      },
    ]);
  });

  it("uses LaunchServices application-name resolution by default", async () => {
    const records: SpawnRecord[] = [];
    const runtime = createEditorTargetRuntime({
      platform: "darwin",
      env: {},
      pathExists: (targetPath) => targetPath === "/Applications/Cursor.app",
      spawn: (command, args, options) => {
        const record = { command, args, options, unrefed: false };
        records.push(record);
        const child = {
          once(event: "error" | "spawn", handler: (error?: Error) => void) {
            if (event === "spawn") queueMicrotask(() => handler());
            return child;
          },
          unref() {
            record.unrefed = true;
          },
        };
        return child;
      },
    });

    await runtime.openMacApplication({ applicationName: "Cursor", paths: ["/repo"] });

    expect(records[0]?.args).toEqual(["-a", "Cursor", "/repo"]);
  });

  it("surfaces directory read errors", () => {
    const readError = new Error("Permission denied");
    const runtime = createEditorTargetRuntime({
      platform: "darwin",
      env: {},
      readDirectory: () => {
        throw readError;
      },
    });

    expect(() => runtime.listDirectory("/repo")).toThrow(readError);
  });

  it("strips AppImage runtime variables from detached Linux editor launches", async () => {
    const records: SpawnRecord[] = [];
    const appDir = "/tmp/.mount_Paseo-editor";
    const callerEnv: NodeJS.ProcessEnv = {
      APPIMAGE: "/home/user/app/Paseo-x86_64.AppImage",
      APPDIR: appDir,
      ARGV0: "/home/user/app/Paseo-x86_64.AppImage",
      OWD: "/home/user",
      APPIMAGE_LIBRARY_PATH: `${appDir}/usr/lib`,
      PATH: `${appDir}:${appDir}/usr/sbin:/usr/local/bin:/usr/bin`,
      LD_LIBRARY_PATH: `${appDir}/usr/lib:/opt/lib`,
      XDG_DATA_DIRS: `${appDir}/usr/share:/usr/share`,
      GSETTINGS_SCHEMA_DIR: `${appDir}/usr/share/glib-2.0/schemas`,
      HOME: "/home/user",
    };
    const runtime = createEditorTargetRuntime({
      platform: "linux",
      env: callerEnv,
      pathExists: (targetPath) => targetPath === "/usr/local/bin/code",
      spawn: (command, args, options) => {
        const record = { command, args, options, unrefed: false };
        records.push(record);
        const child = {
          once(event: "error" | "spawn", handler: (error?: Error) => void) {
            if (event === "spawn") queueMicrotask(() => handler());
            return child;
          },
          unref() {
            record.unrefed = true;
          },
        };
        return child;
      },
    });

    await runtime.spawnDetached({
      command: "/usr/local/bin/code",
      args: ["/repo"],
    });

    const childEnv = records[0]?.options.env ?? {};
    expect("APPIMAGE" in childEnv).toBe(false);
    expect("APPDIR" in childEnv).toBe(false);
    expect("ARGV0" in childEnv).toBe(false);
    expect("OWD" in childEnv).toBe(false);
    expect("APPIMAGE_LIBRARY_PATH" in childEnv).toBe(false);
    expect(childEnv.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(childEnv.LD_LIBRARY_PATH).toBe("/opt/lib");
    expect(childEnv.XDG_DATA_DIRS).toBe("/usr/share");
    expect("GSETTINGS_SCHEMA_DIR" in childEnv).toBe(false);
    expect(childEnv.HOME).toBe("/home/user");
    expect(callerEnv.APPIMAGE).toBe("/home/user/app/Paseo-x86_64.AppImage");
  });

  it.each([
    ["system", "/var/lib/flatpak/exports/bin/dev.zed.Zed"],
    ["user", "/home/dev/.local/share/flatpak/exports/bin/dev.zed.Zed"],
  ])("finds and opens Zed from a %s Flatpak install on Linux", async (_scope, flatpakExport) => {
    const records: SpawnRecord[] = [];
    const existingPaths = new Set([flatpakExport, "/repo", "/repo/src/app.ts"]);
    const runtime = createEditorTargetRuntime({
      platform: "linux",
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
      homeDirectory: "/home/dev",
      pathExists: (targetPath) => existingPaths.has(targetPath),
      spawn: recordSpawns(records),
      loadIcon: async (fileName) => ({ kind: "image", dataUrl: fileName }),
    });

    const targets = await listAvailableEditorTargets(runtime, [zedTarget]);
    expect(targets.map((target) => target.id)).toEqual(["zed"]);

    await openEditorTarget(
      { editorId: "zed", workspacePath: "/repo", filePath: "/repo/src/app.ts", line: 3 },
      runtime,
      [zedTarget],
    );
    expect(records.map(({ command, args }) => ({ command, args }))).toEqual([
      { command: flatpakExport, args: ["/repo", "/repo/src/app.ts:3"] },
    ]);
  });
});
