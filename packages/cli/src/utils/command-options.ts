import { Command, CommanderError, type Option } from "commander";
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

export interface SubcommandSelectionQuery {
  argv: readonly string[];
  parentName: string;
  options: readonly Option[];
  subcommandNames: readonly string[];
  version?: string;
  enablePositional?: boolean;
  keepStubHelp?: boolean;
  allowDoubleDash?: boolean;
}

const DOUBLE_DASH_SENTINEL = "__PASEO_DOUBLE_DASH__";

function runDrySubcommandParse(
  argv: readonly string[],
  query: Omit<SubcommandSelectionQuery, "argv" | "allowDoubleDash">,
): ResolvedLeadingCommand | null {
  const silent = { writeOut: () => {}, writeErr: () => {} };
  let picked: string | null = null;
  let restArgv: readonly string[] = [];

  const dryParent = new Command(query.parentName)
    .allowUnknownOption(true)
    .exitOverride()
    .configureOutput(silent)
    .configureHelp({ formatHelp: () => "" });

  if (query.enablePositional) {
    dryParent.enablePositionalOptions();
  }
  if (query.version) {
    dryParent.version(query.version, "-v, --version");
  }
  for (const option of query.options) {
    if (option.long !== "--version") {
      dryParent.addOption(option);
    }
  }

  for (const name of query.subcommandNames) {
    const stub = new Command(name)
      .allowUnknownOption(true)
      .allowExcessArguments(true)
      .exitOverride()
      .configureOutput(silent)
      .configureHelp({
        formatHelp: (cmd) => {
          picked = cmd.name();
          restArgv = [];
          return "";
        },
      })
      .argument("[rest...]")
      .action((args: string[], _opts, cmd: Command) => {
        picked = cmd.name();
        restArgv = args.map((token) => (token === DOUBLE_DASH_SENTINEL ? "--" : token));
      });
    if (!query.keepStubHelp) {
      stub.helpOption(false);
    }
    if (query.enablePositional) {
      stub.passThroughOptions();
    }
    dryParent.addCommand(stub);
  }

  try {
    dryParent.parse(["node", query.parentName, ...argv]);
  } catch (error) {
    if (!(error instanceof CommanderError)) {
      throw error;
    }
  }

  return picked ? { name: picked, restArgv } : null;
}

/**
 * Use Commander itself on lightweight stubs to resolve which subcommand will be dispatched,
 * matching Commander's exact option, cluster, `--`, and `help` parsing behavior.
 */
export function selectSubcommandWithCommander({
  argv,
  allowDoubleDash = false,
  ...restQuery
}: SubcommandSelectionQuery): ResolvedLeadingCommand | null {
  const scanArgv = allowDoubleDash
    ? argv
    : argv.map((token) => (token === "--" ? DOUBLE_DASH_SENTINEL : token));
  return runDrySubcommandParse(scanArgv, restQuery);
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
