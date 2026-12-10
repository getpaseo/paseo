import { statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseInternalLink, type PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { KNOWN_CLI_COMMANDS, ROOT_STOP_FLAGS, ROOT_VALUE_OPTIONS } from "./cli.js";

// The desktop app requires the built form of this module from CommonJS, so
// nothing in its static import graph may use top-level await.

export type CliInvocation =
  | { kind: "cli"; argv: string[] }
  | { kind: "open-project"; resolvedPath: string }
  | { kind: "internal-link"; target: PaseoInternalLinkTarget };

// Added by the OS, Linux/Electron launchers, or a debugger; they are never CLI arguments.
const LAUNCH_SWITCHES: ReadonlySet<string> = new Set([
  "--no-sandbox",
  "--disable-gpu",
  "--disable-gpu-sandbox",
  "--disable-software-rasterizer",
  "--ignore-gpu-blocklist",
]);
const LAUNCH_SWITCH_PREFIXES = [
  "-psn_",
  "--class=",
  "--remote-debugging-port=",
  "--ozone-platform=",
  "--use-gl=",
  "--enable-features=",
  "--disable-features=",
];

function isLaunchSwitch(arg: string): boolean {
  return (
    LAUNCH_SWITCHES.has(arg) || LAUNCH_SWITCH_PREFIXES.some((prefix) => arg.startsWith(prefix))
  );
}

export function isPathLikeArg(arg: string): boolean {
  return (
    arg === "." ||
    arg === ".." ||
    arg.startsWith("./") ||
    arg.startsWith("../") ||
    arg.startsWith("/") ||
    arg === "~" ||
    arg.startsWith("~/") ||
    /^[A-Za-z]:[\\/]/.test(arg)
  );
}

export function expandUserPath(inputPath: string): string {
  if (inputPath === "~") {
    return homedir();
  }

  if (inputPath.startsWith("~/")) {
    return path.join(homedir(), inputPath.slice(2));
  }

  return inputPath;
}

function resolveExisting(input: {
  pathArg: string;
  cwd: string;
}): { resolvedPath: string; stats: Stats } | null {
  if (!input.pathArg) {
    return null;
  }
  const resolvedPath = path.resolve(input.cwd, expandUserPath(input.pathArg));
  try {
    return { resolvedPath, stats: statSync(resolvedPath) };
  } catch {
    return null;
  }
}

export function isExistingDirectory(input: { pathArg: string; cwd: string }): boolean {
  return resolveExisting(input)?.stats.isDirectory() ?? false;
}

// Several arguments are a drag-and-drop only if every one of them exists.
function openFirstDroppedDirectory(pathArgs: string[], cwd: string): CliInvocation | null {
  const dropped = pathArgs.flatMap((pathArg) => resolveExisting({ pathArg, cwd }) ?? []);
  if (dropped.length !== pathArgs.length) {
    return null;
  }
  const directory = dropped.find((entry) => entry.stats.isDirectory());
  return directory ? { kind: "open-project", resolvedPath: directory.resolvedPath } : null;
}

function findInternalLink(args: string[]): CliInvocation | null {
  for (const arg of args) {
    const target = parseInternalLink(arg);
    if (target) {
      return { kind: "internal-link", target };
    }
  }
  return null;
}

function isCliOnlyArg(arg: string): boolean {
  return arg === "--" || arg === "help" || ROOT_STOP_FLAGS.has(arg) || KNOWN_CLI_COMMANDS.has(arg);
}

/**
 * Decides what a `paseo` argument list asks for. The CLI and the desktop app share
 * this, because on Windows one executable serves both.
 */
export function classifyInvocation(input: { argv: string[]; cwd: string }): CliInvocation {
  const cliArgs: string[] = [];
  const targets: string[] = [];

  for (let index = 0; index < input.argv.length; index += 1) {
    const arg = input.argv[index]!;
    if (isLaunchSwitch(arg)) {
      continue;
    }
    if (arg === "--open-project") {
      return (
        openFirstDroppedDirectory(input.argv.slice(index + 1, index + 2), input.cwd) ?? {
          kind: "cli",
          argv: [...cliArgs, ...input.argv.slice(index)],
        }
      );
    }
    if (ROOT_VALUE_OPTIONS.has(arg)) {
      cliArgs.push(...input.argv.slice(index, index + 2));
      index += 1;
      continue;
    }
    if (isCliOnlyArg(arg) || arg.startsWith("-")) {
      return { kind: "cli", argv: [...cliArgs, ...input.argv.slice(index)] };
    }
    cliArgs.push(arg);
    targets.push(arg);
  }
  return (
    findInternalLink(targets) ??
    openFirstDroppedDirectory(targets, input.cwd) ?? { kind: "cli", argv: cliArgs }
  );
}
