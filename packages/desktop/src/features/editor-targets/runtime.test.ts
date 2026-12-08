import type { SpawnOptions } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { createEditorTargetRuntime, type WindowsCommandFs } from "./runtime.js";

interface SpawnRecord {
  command: string;
  args: string[];
  options: SpawnOptions;
  unrefed: boolean;
}

function createFakeWindowsCommandFs(input: {
  directories: Record<string, readonly string[]>;
  existingPaths?: ReadonlySet<string>;
}): WindowsCommandFs {
  const existing =
    input.existingPaths ??
    new Set(
      Object.entries(input.directories).flatMap(([dir, names]) =>
        names.map((name) => `${dir}/${name}`),
      ),
    );
  return {
    async readdir(directory) {
      const entries = input.directories[directory];
      if (!entries) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return entries;
    },
    async stat(candidate) {
      if (!existing.has(candidate)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return {};
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("editor target runtime", () => {
  it("scans deduplicated Windows PATH directories in batches of 32 and shares the scan across lookups", async () => {
    const directories = Array.from({ length: 70 }, (_, index) => `C:/bin-${index}`);
    const pending: Array<{ directory: string; resolve: (entries: readonly string[]) => void }> = [];
    const seenDirectories: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const runtime = createEditorTargetRuntime({
      platform: "win32",
      env: { PATH: [directories[0], ...directories].join(";") },
      windowsCommandFs: {
        readdir(directory) {
          seenDirectories.push(directory);
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          return new Promise<readonly string[]>((resolve) => {
            pending.push({
              directory,
              resolve(entries) {
                inFlight -= 1;
                resolve(entries);
              },
            });
          });
        },
        async stat(candidate) {
          if (candidate === "C:/bin-69/code.exe" || candidate === "C:/bin-0/cursor.cmd") return {};
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      },
    });

    const lookup = runtime.resolveCommand(["code"]);
    expect(pending).toHaveLength(32);

    const resolveBatch = async (expectedCount: number) => {
      const batch = pending.splice(0, pending.length);
      expect(batch).toHaveLength(expectedCount);
      for (const item of batch) {
        if (item.directory === "C:/bin-0") item.resolve(["cursor.cmd"]);
        else if (item.directory === "C:/bin-69") item.resolve(["code.exe"]);
        else item.resolve([]);
      }
      await flushMicrotasks();
    };

    await resolveBatch(32);
    expect(pending).toHaveLength(32);
    await resolveBatch(32);
    expect(pending).toHaveLength(6);
    await resolveBatch(6);

    expect(await lookup).toBe("C:/bin-69/code.exe");
    expect(await runtime.resolveCommand(["cursor"])).toBe("C:/bin-0/cursor.cmd");
    expect(maxInFlight).toBe(32);
    expect(seenDirectories).toEqual(directories);
  });

  it("handles case collisions, explicit extensions, absolute paths, and relative subpaths on Windows", async () => {
    const readdirCalls: string[] = [];
    const baseFs = createFakeWindowsCommandFs({
      directories: {
        "C:/dir-a": ["CODE.cmd", "code.cmd", "zed.bat"],
        "C:/dir-b": ["code.exe"],
      },
      existingPaths: new Set([
        "C:/dir-a/CODE.cmd",
        "C:/dir-a/code.cmd",
        "C:/dir-a/zed.bat",
        "C:/dir-b/code.exe",
        "C:/dir-b/sub/tool.cmd",
        "C:/Installed/editor.exe",
      ]),
    });
    const runtime = createEditorTargetRuntime({
      platform: "win32",
      env: { PATH: "C:/dir-a;C:/dir-b" },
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

    expect(await runtime.resolveCommand(["C:/Missing/editor.exe", "code"])).toBe(
      "C:/dir-a/code.cmd",
    );
    expect(await runtime.resolveCommand(["zed.bat"])).toBe("C:/dir-a/zed.bat");
    expect(await runtime.resolveCommand(["zed.exe"])).toBeNull();
    expect(await runtime.resolveCommand(["sub/tool"])).toBe("C:/dir-b/sub/tool.cmd");

    const fallbackRuntime = createEditorTargetRuntime({
      platform: "win32",
      env: { PATH: "C:/dir-a" },
      windowsCommandFs: createFakeWindowsCommandFs({
        directories: { "C:/dir-a": ["CODE.cmd", "code.cmd"] },
        existingPaths: new Set(["C:/dir-a/CODE.cmd"]),
      }),
    });
    expect(await fallbackRuntime.resolveCommand(["code"])).toBe("C:/dir-a/CODE.cmd");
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
      await writeFile(path.join(first, "CoDe.CmD"), "");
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

      expect(await runtime.resolveCommand(["code", "other"])).toBe(`${first}/CoDe.CmD`);
      expect(await runtime.resolveCommand(["code.bat"])).toBe(`${first}/code.bat`);
      expect(await runtime.resolveCommand(["cursor"])).toBe(`${junctionDir}/cursor.cmd`);
      expect(await runtime.resolveCommand(["zed"])).toBe(`${second}/zed.exe`);
      expect(await runtime.resolveCommand(["trae"])).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves non-Windows commands sequentially through pathExists without Windows extensions", async () => {
    const checked: string[] = [];
    const runtime = createEditorTargetRuntime({
      platform: "linux",
      env: { PATH: "/first:/second" },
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
});
