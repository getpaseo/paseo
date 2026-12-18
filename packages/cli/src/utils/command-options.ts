import { Command, type Option } from "commander";
import { selectDaemonTarget } from "./daemon-target.js";

const JSON_OPTION_DESCRIPTION = "Output in JSON format";
const DAEMON_HOST_OPTION_DESCRIPTION =
  "Explicit daemon endpoint: host:port, TCP, socket, SSH, or pairing URL (default: local home). For TLS, use wss://host:port.";

const localCommands = new WeakSet<Command>();

export function addLocalDaemonOptions<T extends Command>(command: T): T {
  localCommands.add(command);
  command.option("--home <path>", "Local daemon home (default: ~/.paseo)");
  return command;
}

export interface ResolvedLeadingCommand {
  name: string;
  restArgv: readonly string[];
}

export function addGlobalCliOptions<T extends Command>(program: T): T {
  program
    .option("-o, --format <format>", "output format: table, json, yaml", "table")
    .option("--json", "output in JSON format (alias for --format json)")
    .option("-q, --quiet", "minimal output (IDs only)")
    .option("--no-headers", "omit table headers")
    .option("--no-color", "disable colored output");
  return addDaemonHostOption(program);
}

let cachedGlobalCliOptions: readonly Option[] | undefined;

export function getGlobalCliOptions(): readonly Option[] {
  if (!cachedGlobalCliOptions) {
    cachedGlobalCliOptions = addGlobalCliOptions(new Command()).options;
  }
  return cachedGlobalCliOptions;
}

interface TokenAdvanceInput {
  token: string;
  index: number;
  argv: readonly string[];
  optionMap: ReadonlyMap<string, Option>;
  stopFlags: ReadonlySet<string>;
}

interface NextTokenCheck {
  option: Option | undefined;
  hasInlineValue: boolean;
  nextToken: string | undefined;
}

export interface LeadingSubcommandQuery {
  argv: readonly string[];
  options: readonly Option[];
  knownCommands: ReadonlySet<string>;
  stopFlags: ReadonlySet<string>;
  allowDoubleDash?: boolean;
}

function takesNextTokenValue({ option, hasInlineValue, nextToken }: NextTokenCheck): boolean {
  if (!option || hasInlineValue) return false;
  if (option.required) return true;
  return Boolean(option.optional && nextToken !== undefined && !nextToken.startsWith("-"));
}

function advanceLongOption({
  token,
  index,
  argv,
  optionMap,
  stopFlags,
}: TokenAdvanceInput): number | null {
  const eqIndex = token.indexOf("=");
  const flag = eqIndex === -1 ? token : token.slice(0, eqIndex);
  if (stopFlags.has(flag)) return null;
  const option = optionMap.get(flag);
  return takesNextTokenValue({
    option,
    hasInlineValue: eqIndex !== -1,
    nextToken: argv[index + 1],
  })
    ? index + 1
    : index;
}

function advanceShortCluster({
  token,
  index,
  argv,
  optionMap,
  stopFlags,
}: TokenAdvanceInput): number | null {
  for (let pos = 1; pos < token.length; pos += 1) {
    const flag = `-${token[pos]}`;
    if (stopFlags.has(flag)) return null;
    const option = optionMap.get(flag);
    if (!option?.required && !option?.optional) continue;
    return takesNextTokenValue({
      option,
      hasInlineValue: pos + 1 < token.length,
      nextToken: argv[index + 1],
    })
      ? index + 1
      : index;
  }
  return index;
}

/**
 * Resolve the first command operand from argv using Commander's option metadata,
 * skipping long value options and combined short clusters such as `-qo json`.
 */
export function resolveLeadingSubcommand({
  argv,
  options,
  knownCommands,
  stopFlags,
  allowDoubleDash = false,
}: LeadingSubcommandQuery): ResolvedLeadingCommand | null {
  const longOptions = new Map<string, Option>();
  const shortOptions = new Map<string, Option>();
  for (const option of options) {
    if (option.long) longOptions.set(option.long, option);
    if (option.short) shortOptions.set(option.short, option);
  }

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) return null;
    if (token === "--") {
      if (!allowDoubleDash) return null;
      const next = argv[index + 1];
      return next && knownCommands.has(next)
        ? { name: next, restArgv: argv.slice(index + 2) }
        : null;
    }
    if (token === "help") {
      const next = argv[index + 1];
      return next && knownCommands.has(next)
        ? { name: next, restArgv: argv.slice(index + 2) }
        : null;
    }
    if (token.startsWith("--")) {
      const nextIndex = advanceLongOption({
        token,
        index,
        argv,
        optionMap: longOptions,
        stopFlags,
      });
      if (nextIndex === null) return null;
      index = nextIndex;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const nextIndex = advanceShortCluster({
        token,
        index,
        argv,
        optionMap: shortOptions,
        stopFlags,
      });
      if (nextIndex === null) return null;
      index = nextIndex;
      continue;
    }
    return knownCommands.has(token) ? { name: token, restArgv: argv.slice(index + 1) } : null;
  }
  return null;
}

export function collectMultiple(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

export function addJsonOption<T extends Command>(command: T): T {
  command.option("--json", JSON_OPTION_DESCRIPTION);
  return command;
}

export function addDaemonHostOption<T extends Command>(command: T): T {
  command.option("--host <host>", DAEMON_HOST_OPTION_DESCRIPTION);
  if (!command.options.some((option) => option.long === "--home"))
    command.option("--home <path>", "Select a local daemon home (default: ~/.paseo)");
  return command;
}

export function addJsonAndDaemonHostOptions<T extends Command>(command: T): T {
  return addDaemonHostOption(addJsonOption(command));
}

export function withGlobalOptions<Args extends unknown[], Result>(
  handler: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => {
    const command = args.at(-1) as Command;
    const mergedArgs = [...args];
    const options = command.optsWithGlobals();
    const selectors = { home: new Set<string>(), host: new Set<string>() };
    for (let current: Command | null = command; current; current = current.parent) {
      for (const key of ["home", "host"] as const) {
        const value = current.opts()[key];
        if (typeof value === "string") selectors[key].add(value);
      }
    }
    for (const key of ["home", "host"] as const) {
      if (selectors[key].size > 1)
        throw { code: "TARGET_AMBIGUOUS", message: `Conflicting duplicate --${key} selectors.` };
    }
    const localOnly = localCommands.has(command);
    options.daemonTarget = selectDaemonTarget(options, process.env, localOnly);
    mergedArgs[mergedArgs.length - 2] = options;
    return handler(...(mergedArgs as Args));
  };
}
