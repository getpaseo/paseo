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
const WINDOWS_EXTENSIONS = [".exe", ".cmd", ".bat", ".com", ""];

const defaultWindowsCommandFs: WindowsCommandFs = {
  readdir: (directory) => readdir(directory),
  stat: (candidate) => stat(candidate),
};

type WindowsDirectoryListing =
  | { kind: "listed"; names: ReadonlySet<string> }
  | { kind: "probe" }
  | { kind: "missing" };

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

// Flatpak exports app launchers here, but does not put these directories on PATH.
function flatpakExportDirectories(env: NodeJS.ProcessEnv, homeDirectory: string): string[] {
  const userDataDirectory = env.XDG_DATA_HOME || `${homeDirectory}/.local/share`;
  return [`${userDataDirectory}/flatpak/exports/bin`, "/var/lib/flatpak/exports/bin"];
}

function getPosixSearchDirectories(input: {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  homeDirectory: string;
}): string[] {
  const pathValue = input.env.PATH ?? input.env.Path ?? input.env.path ?? "";
  const directories = pathValue.split(":").filter(Boolean);
  if (input.platform !== "linux") return directories;
  return [...directories, ...flatpakExportDirectories(input.env, input.homeDirectory)];
}

function resolvePosixExecutable(
  commands: readonly string[],
  input: {
    searchDirectories: readonly string[];
    pathExists: (path: string) => boolean;
    platform: NodeJS.Platform;
  },
): string | null {
  for (const command of commands) {
    if (isAbsolutePath(command, input.platform) && input.pathExists(command)) {
      return command;
    }

    for (const directory of input.searchDirectories) {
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

function isDirectoryListDenied(error: unknown): boolean {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return code === "EACCES" || code === "EPERM";
}

async function statWindowsCommand(candidate: string, fs: WindowsCommandFs): Promise<boolean> {
  try {
    await fs.stat(candidate);
    return true;
  } catch {
    return false;
  }
}

async function readWindowsDirectory(
  directory: string,
  fs: WindowsCommandFs,
): Promise<WindowsDirectoryListing> {
  try {
    const entries = await fs.readdir(directory);
    return { kind: "listed", names: new Set(entries.map((name) => name.toLowerCase())) };
  } catch (error) {
    return isDirectoryListDenied(error) ? { kind: "probe" } : { kind: "missing" };
  }
}

async function findInWindowsDirectory(
  directory: string,
  command: string,
  extensions: readonly string[],
  listing: WindowsDirectoryListing,
  fs: WindowsCommandFs,
): Promise<string | null> {
  if (listing.kind === "missing") return null;
  for (const extension of extensions) {
    const expectedName = `${command}${extension}`;
    if (listing.kind === "listed" && !listing.names.has(expectedName.toLowerCase())) {
      continue;
    }
    const candidate = `${directory}/${expectedName}`;
    if (await statWindowsCommand(candidate, fs)) return candidate;
  }
  return null;
}

async function resolveRelativeWindowsCommand(
  command: string,
  directories: readonly string[],
  extensions: readonly string[],
  fs: WindowsCommandFs,
): Promise<string | null> {
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = `${directory}/${command}${extension}`;
      if (await statWindowsCommand(candidate, fs)) return candidate;
    }
  }
  return null;
}

function createWindowsCommandResolver(env: NodeJS.ProcessEnv, fs: WindowsCommandFs) {
  const directories = getWindowsSearchDirectories(env);
  const listings = new Map<string, Promise<WindowsDirectoryListing>>();
  const getListing = (directory: string) => {
    let listing = listings.get(directory);
    if (!listing) {
      listing = readWindowsDirectory(directory, fs);
      listings.set(directory, listing);
    }
    return listing;
  };

  return async (commands: readonly string[]): Promise<string | null> => {
    for (const command of commands) {
      if (win32.isAbsolute(command)) {
        if (await statWindowsCommand(command, fs)) return command;
        continue;
      }

      const extensions = win32.extname(command) ? [""] : WINDOWS_EXTENSIONS;
      if (win32.basename(command) !== command) {
        const executable = await resolveRelativeWindowsCommand(
          command,
          directories,
          extensions,
          fs,
        );
        if (executable !== null) return executable;
        continue;
      }

      for (const directory of directories) {
        const executable = await findInWindowsDirectory(
          directory,
          command,
          extensions,
          await getListing(directory),
          fs,
        );
        if (executable !== null) return executable;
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
  const homeDirectory = options.homeDirectory ?? os.homedir();
  const resolveCommand =
    platform === "win32"
      ? createWindowsCommandResolver(env, options.windowsCommandFs ?? defaultWindowsCommandFs)
      : async (commands: readonly string[]) =>
          resolvePosixExecutable(commands, {
            searchDirectories: getPosixSearchDirectories({ env, platform, homeDirectory }),
            pathExists,
            platform,
          });
  const listDirectory = options.readDirectory ?? readDirectory;
  const spawn = options.spawn ?? spawnProcess;
  const openPath = options.openPath ?? ((targetPath) => shell.openPath(targetPath));
  const revealPath = options.revealPath ?? ((targetPath) => shell.showItemInFolder(targetPath));
  const loadIcon = options.loadIcon ?? loadBundledIcon;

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
