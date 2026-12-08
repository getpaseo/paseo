import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync as nodeExistsSync, readdirSync as nodeReaddirSync } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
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

export interface EditorTargetRuntimeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  pathExists?: (path: string) => boolean;
  readDirectory?: (path: string) => EditorTargetDirectoryEntry[];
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
const EXECUTABLE_PROBE_BATCH_SIZE = 32;
const WINDOWS_EXTENSIONS = [".exe", ".cmd", ".bat", ".com", ""];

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

async function executablePathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    // On Windows, access also succeeds for dangling symlinks.
    if (process.platform === "win32") await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function resolveExecutable(
  commands: readonly string[],
  input: {
    env: NodeJS.ProcessEnv;
    pathExists: (path: string) => boolean | Promise<boolean>;
    platform: NodeJS.Platform;
  },
): Promise<string | null> {
  const pathValue = input.env.PATH ?? input.env.Path ?? input.env.path ?? "";
  const isWindows = input.platform === "win32";
  const pathDelimiter = isWindows ? ";" : ":";
  const directories = pathValue.split(pathDelimiter).filter(Boolean);

  for (const command of commands) {
    if (isAbsolutePath(command, input.platform) && (await input.pathExists(command))) {
      return command;
    }

    const tryWindowsExtensions = isWindows && !win32.extname(command);
    const extensions = tryWindowsExtensions ? WINDOWS_EXTENSIONS : [""];
    const paths = directories.flatMap((directory) =>
      extensions.map((extension) => `${directory}/${command}${extension}`),
    );
    for (let offset = 0; offset < paths.length; offset += EXECUTABLE_PROBE_BATCH_SIZE) {
      const candidates = paths.slice(offset, offset + EXECUTABLE_PROBE_BATCH_SIZE);
      const found = await Promise.all(candidates.map(input.pathExists));
      const executable = candidates[found.indexOf(true)];
      if (executable !== undefined) return executable;
    }
  }
  return null;
}

async function statWindowsCommand(candidate: string): Promise<boolean> {
  try {
    await stat(candidate);
    return true;
  } catch {
    return false;
  }
}

async function readWindowsSearchPath(env: NodeJS.ProcessEnv) {
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const directories = [...new Set(pathValue.split(";").filter(Boolean))];
  const listings: { directory: string; names: Map<string, string> }[] = [];
  for (let offset = 0; offset < directories.length; offset += EXECUTABLE_PROBE_BATCH_SIZE) {
    const batch = directories.slice(offset, offset + EXECUTABLE_PROBE_BATCH_SIZE);
    listings.push(
      ...(await Promise.all(
        batch.map(async (directory) => {
          const entries = await readdir(directory).catch(() => []);
          const names = new Map(entries.map((name) => [name.toLowerCase(), name]));
          return { directory, names };
        }),
      )),
    );
  }
  return listings;
}

function createWindowsCommandResolver(env: NodeJS.ProcessEnv) {
  let searchPath: ReturnType<typeof readWindowsSearchPath> | undefined;
  return async (commands: readonly string[]): Promise<string | null> => {
    for (const command of commands) {
      if (win32.isAbsolute(command)) {
        if (await statWindowsCommand(command)) return command;
        continue;
      }
      if (win32.basename(command) !== command) {
        const executable = await resolveExecutable([command], {
          env,
          pathExists: statWindowsCommand,
          platform: "win32",
        });
        if (executable !== null) return executable;
        continue;
      }

      const extensions = win32.extname(command) ? [""] : WINDOWS_EXTENSIONS;
      const candidates = extensions.map((extension) => (command + extension).toLowerCase());
      for (const { directory, names } of await (searchPath ??= readWindowsSearchPath(env))) {
        for (const candidate of candidates) {
          const name = names.get(candidate);
          if (name === undefined) continue;
          const executable = `${directory}/${name}`;
          if (await statWindowsCommand(executable)) return executable;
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
  const commandPathExists = options.pathExists ?? executablePathExists;
  const resolveCommand =
    platform === "win32" && !options.pathExists
      ? createWindowsCommandResolver(env)
      : (commands: readonly string[]) =>
          resolveExecutable(commands, { env, pathExists: commandPathExists, platform });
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
