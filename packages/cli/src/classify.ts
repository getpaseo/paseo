import { statSync, type Stats } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { KNOWN_CLI_COMMANDS } from "./cli.js";
import { getGlobalCliOptions } from "./utils/command-options.js";

// The desktop app requires the built form of this module from CommonJS, so
// nothing in its static import graph may use top-level await.

export type CliInvocation =
  | { kind: "cli"; argv: string[] }
  | { kind: "open-project"; resolvedPath: string }
  | { kind: "internal-link"; target: PaseoInternalLinkTarget };

const ROOT_STOP_FLAGS = ["-v", "--version", "-h", "--help"];
const ROOT_VALUE_OPTIONS = new Set(
  getGlobalCliOptions()
    .filter((option) => option.required)
    .flatMap((option) => [option.short, option.long]),
);
const ROOT_OPTIONS = new Set([
  ...ROOT_STOP_FLAGS,
  ...getGlobalCliOptions().map((option) => option.long),
]);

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

const loadModule = createRequire(import.meta.url);
let parseInternalLinkFn: ((raw: string) => PaseoInternalLinkTarget | null) | undefined;

// Keep the protocol parser off the CLI startup graph until a `paseo:` argument arrives.
function parseInternalLink(raw: string): PaseoInternalLinkTarget | null {
  if (!/^paseo:/i.test(raw)) {
    return null;
  }
  parseInternalLinkFn ??= (
    loadModule(
      "@getpaseo/protocol/internal-link",
    ) as typeof import("@getpaseo/protocol/internal-link")
  ).parseInternalLink;
  return parseInternalLinkFn(raw);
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

function isUnknownSwitch(arg: string): boolean {
  return arg.startsWith("--") && !ROOT_OPTIONS.has(arg.split("=", 1)[0]);
}

function isExplicitTarget(arg: string): boolean {
  return path.isAbsolute(arg) || parseInternalLink(arg) !== null;
}

/**
 * Decides what a `paseo` argument list asks for. The CLI and the desktop app share
 * this, because on Windows one executable serves both.
 *
 * Chromium accepts more switches than Paseo can list, so the desktop app sets
 * `allowUnknownSwitches`: they may accompany one absolute folder or `paseo://` link.
 */
export function classifyInvocation(input: {
  argv: string[];
  cwd: string;
  allowUnknownSwitches?: boolean;
}): CliInvocation {
  const cli: CliInvocation = { kind: "cli", argv: input.argv };
  const targets: string[] = [];
  let hasUnknownSwitch = false;

  for (let index = 0; index < input.argv.length; index += 1) {
    const arg = input.argv[index]!;
    if (arg === "--open-project") {
      return openFirstDroppedDirectory(input.argv.slice(index + 1, index + 2), input.cwd) ?? cli;
    }
    if (ROOT_VALUE_OPTIONS.has(arg)) {
      index += 1;
    } else if (input.allowUnknownSwitches && isUnknownSwitch(arg)) {
      hasUnknownSwitch = true;
    } else if (arg.startsWith("-") || arg === "help" || KNOWN_CLI_COMMANDS.has(arg)) {
      return cli;
    } else {
      targets.push(arg);
    }
  }

  if (hasUnknownSwitch && !(targets.length === 1 && isExplicitTarget(targets[0]!))) {
    return cli;
  }
  return findInternalLink(targets) ?? openFirstDroppedDirectory(targets, input.cwd) ?? cli;
}
