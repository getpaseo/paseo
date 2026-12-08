import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync as nodeExistsSync, readdirSync as nodeReaddirSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path, { posix, win32 } from "node:path";
import { stripLinuxDesktopRuntimeEnv } from "@getpaseo/server/process";
import { app, shell } from "electron";

import type {
  EditorTargetDirectoryEntry,
  EditorTargetIcon,
  EditorTargetRuntime,
} from "./target.js";

interface SpawnedProcess {
  once(event: "error", handler: (error: Error) => void): SpawnedProcess;
  once(event: "spawn", handler: () => void): SpawnedProcess;
  unref(): void;
}

export interface RecordedEditorLaunch {
  command: string;
  args: string[];
  options: SpawnOptions;
}

export interface WindowsCommandFs {
  readdir: (path: string) => Promise<readonly string[]>;
  stat: (path: string) => Promise<unknown>;
}

export interface EditorTargetRuntimeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pathExists?: (path: string) => boolean;
  readDirectory?: (path: string) => EditorTargetDirectoryEntry[];
  windowsCommandFs?: WindowsCommandFs;
  spawn?: (command: string, args: string[], options: SpawnOptions) => SpawnedProcess;
  openPath?: (path: string) => Promise<string>;
  revealPath?: (path: string) => void;
  loadIcon?: (fileName: string) => Promise<EditorTargetIcon>;
  homeDirectory?: string;
}

const RUNTIME_CONTROL_ENV_KEYS = [
  "PASEO_NODE_ENV",
  "PASEO_DESKTOP_MANAGED",
  "PASEO_SUPERVISED",
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ATTACH_CONSOLE",
] as const;
const PATH_SCAN_BATCH_SIZE = 32;
const WINDOWS_EXTENSIONS = [".exe", ".cmd", ".bat", ".com", ""];

const defaultWindowsCommandFs: WindowsCommandFs = {
  readdir: (directory) => readdir(directory),
  stat: (candidate) => stat(candidate),
};

function createExternalProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  for (const key of RUNTIME_CONTROL_ENV_KEYS) {
    delete env[key];
  }
  stripLinuxDesktopRuntimeEnv(env, { platform });
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) {
      delete env[key];
    }
  }
  return env;
}

function isAbsolutePath(value: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? win32.isAbsolute(value) : posix.isAbsolute(value);
}

function expandHomePath(value: string, homeDirectory: string): string {
  if (value === "~") return homeDirectory;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(homeDirectory, value.slice(2));
  }
  return value;
}

function resolvePosixExecutable(
  commands: readonly string[],
  input: {
    env: NodeJS.ProcessEnv;
    pathExists: (path: string) => boolean;
    platform: NodeJS.Platform;
  },
): string | null {
  for (const command of commands) {
    if (isAbsolutePath(command, input.platform) && input.pathExists(command)) {
      return command;
    }

    const pathValue = input.env.PATH ?? input.env.Path ?? input.env.path ?? "";
    for (const directory of pathValue.split(":")) {
      if (!directory) continue;
      const candidate = `${directory}/${command}`;
      if (input.pathExists(candidate)) return candidate;
    }
  }
  return null;
}

function getWindowsSearchDirectories(env: NodeJS.ProcessEnv): string[] {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  return [...new Set(pathValue.split(";").filter(Boolean))];
}

function indexDirectoryEntries(entries: readonly string[]): Map<string, string[]> {
  const names = new Map<string, string[]>();
  for (const name of entries) {
    const key = name.toLowerCase();
    const bucket = names.get(key);
    if (bucket) bucket.push(name);
    else names.set(key, [name]);
  }
  return names;
}

async function statWindowsCommand(candidate: string, fs: WindowsCommandFs): Promise<boolean> {
  try {
    await fs.stat(candidate);
    return true;
  } catch {
    return false;
  }
}

async function readWindowsSearchPath(env: NodeJS.ProcessEnv, fs: WindowsCommandFs) {
  const directories = getWindowsSearchDirectories(env);
  const listings: { directory: string; names: Map<string, string[]> }[] = [];
  for (let offset = 0; offset < directories.length; offset += PATH_SCAN_BATCH_SIZE) {
    const batch = directories.slice(offset, offset + PATH_SCAN_BATCH_SIZE);
    listings.push(
      ...(await Promise.all(
        batch.map(async (directory) => {
          const entries = await fs.readdir(directory).catch(() => []);
          return { directory, names: indexDirectoryEntries(entries) };
        }),
      )),
    );
  }
  return listings;
}

async function findMatchingWindowsEntry(
  directory: string,
  expectedName: string,
  names: ReadonlyMap<string, readonly string[]>,
  fs: WindowsCommandFs,
): Promise<string | null> {
  const matches = names.get(expectedName.toLowerCase());
  if (!matches) return null;
  if (matches.includes(expectedName)) {
    const exact = `${directory}/${expectedName}`;
    if (await statWindowsCommand(exact, fs)) return exact;
  }
  for (const name of matches) {
    if (name === expectedName) continue;
    const executable = `${directory}/${name}`;
    if (await statWindowsCommand(executable, fs)) return executable;
  }
  return null;
}

async function resolveRelativeWindowsCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  fs: WindowsCommandFs,
): Promise<string | null> {
  const extensions = win32.extname(command) ? [""] : WINDOWS_EXTENSIONS;
  for (const directory of getWindowsSearchDirectories(env)) {
    for (const extension of extensions) {
      const candidate = `${directory}/${command}${extension}`;
      if (await statWindowsCommand(candidate, fs)) return candidate;
    }
  }
  return null;
}

function createWindowsCommandResolver(env: NodeJS.ProcessEnv, fs: WindowsCommandFs) {
  let searchPath: ReturnType<typeof readWindowsSearchPath> | undefined;
  return async (commands: readonly string[]): Promise<string | null> => {
    for (const command of commands) {
      if (win32.isAbsolute(command)) {
        if (await statWindowsCommand(command, fs)) return command;
        continue;
      }
      if (win32.basename(command) !== command) {
        const executable = await resolveRelativeWindowsCommand(command, env, fs);
        if (executable !== null) return executable;
        continue;
      }

      const extensions = win32.extname(command) ? [""] : WINDOWS_EXTENSIONS;
      for (const { directory, names } of await (searchPath ??= readWindowsSearchPath(env, fs))) {
        for (const extension of extensions) {
          const executable = await findMatchingWindowsEntry(
            directory,
            `${command}${extension}`,
            names,
            fs,
          );
          if (executable !== null) return executable;
        }
      }
    }
    return null;
  };
}

function isWindowsCommandScript(executable: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return false;
  const extension = win32.extname(executable).toLowerCase();
  return extension === ".cmd" || extension === ".bat";
}

function escapeWindowsCmdValue(value: string): string {
  const isQuoted = value.startsWith('"') && value.endsWith('"');
  const unquoted = isQuoted ? value.slice(1, -1) : value;
  if (!isQuoted && !/[\s"&|^<>()!]/u.test(unquoted)) return unquoted;

  const quoted = unquoted
    .replace(/(\\*)"/g, (_match, slashes: string) => `${slashes}${slashes}\\"`)
    .replace(/\\+$/u, (slashes) => `${slashes}${slashes}`);
  return `"${quoted}"`;
}

function readDirectory(targetPath: string): EditorTargetDirectoryEntry[] {
  return nodeReaddirSync(targetPath, { withFileTypes: true }).map((entry) => {
    if (entry.isFile()) return { name: entry.name, kind: "file" };
    if (entry.isDirectory()) return { name: entry.name, kind: "directory" };
    return { name: entry.name, kind: "other" };
  });
}

function spawnProcess(command: string, args: string[], options: SpawnOptions): SpawnedProcess {
  return nodeSpawn(command, args, options) as ChildProcess as SpawnedProcess;
}

function iconPath(fileName: string): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "editor-target-icons", fileName);
  }
  return path.resolve(__dirname, "../../../assets/editor-targets", fileName);
}

async function loadBundledIcon(fileName: string): Promise<EditorTargetIcon> {
  const bytes = await readFile(iconPath(fileName));
  return { kind: "image", dataUrl: `data:image/png;base64,${bytes.toString("base64")}` };
}

export function createEditorTargetRuntime(
  options: EditorTargetRuntimeOptions = {},
): EditorTargetRuntime {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathExists = options.pathExists ?? nodeExistsSync;
  const resolveCommand =
    platform === "win32"
      ? createWindowsCommandResolver(env, options.windowsCommandFs ?? defaultWindowsCommandFs)
      : async (commands: readonly string[]) =>
          resolvePosixExecutable(commands, { env, pathExists, platform });
  const listDirectory = options.readDirectory ?? readDirectory;
  const spawn = options.spawn ?? spawnProcess;
  const openPath = options.openPath ?? ((targetPath) => shell.openPath(targetPath));
  const revealPath = options.revealPath ?? ((targetPath) => shell.showItemInFolder(targetPath));
  const loadIcon = options.loadIcon ?? loadBundledIcon;
  const homeDirectory = options.homeDirectory ?? os.homedir();

  function resolveMacApplicationBundle(applicationName: string): string | null {
    if (platform !== "darwin") return null;
    return (
      [
        `/Applications/${applicationName}.app`,
        `${homeDirectory}/Applications/${applicationName}.app`,
        `/System/Applications/${applicationName}.app`,
      ].find(pathExists) ?? null
    );
  }

  return {
    platform,
    env,
    pathExists,
    isAbsolutePath: (targetPath) => isAbsolutePath(targetPath, platform),
    listDirectory,
    expandHomePath: (targetPath) => expandHomePath(targetPath, homeDirectory),
    resolveCommand,
    async spawnDetached({ command, args }) {
      const commandScript = isWindowsCommandScript(command, platform);
      const launchCommand = commandScript ? escapeWindowsCmdValue(command) : command;
      const launchArgs = commandScript ? args.map(escapeWindowsCmdValue) : [...args];
      await new Promise<void>((resolve, reject) => {
        let child: SpawnedProcess;
        try {
          child = spawn(launchCommand, launchArgs, {
            detached: true,
            env: createExternalProcessEnv(env, platform),
            shell: commandScript,
            stdio: "ignore",
          });
        } catch (error) {
          reject(error);
          return;
        }
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    },
    async openPath(targetPath) {
      const errorMessage = await openPath(targetPath);
      if (errorMessage) throw new Error(errorMessage);
    },
    revealPath,
    loadIcon,
    hasMacApplication(applicationName) {
      return resolveMacApplicationBundle(applicationName) !== null;
    },
    getMacApplicationBundle: resolveMacApplicationBundle,
    async openMacApplication({ applicationName, applicationPath, paths }) {
      await this.spawnDetached({
        command: "/usr/bin/open",
        args: ["-a", applicationPath ?? applicationName, ...paths],
      });
    },
  };
}
