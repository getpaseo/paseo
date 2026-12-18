import { Command } from "commander";
import { CLI_VALUE_OPTIONS } from "../../utils/command-options.js";

interface DaemonSubcommandManifestEntry {
  readonly name: string;
  readonly description: string;
  readonly hasOptions: boolean;
  readonly load: () => Promise<Command>;
}

const DAEMON_SUBCOMMAND_MANIFEST: readonly DaemonSubcommandManifestEntry[] = [
  {
    name: "start",
    description: "Start the local daemon from persistent configuration (local operation)",
    hasOptions: true,
    load: async () => (await import("./start.js")).startCommand(),
  },
  {
    name: "run",
    description: "Run a local daemon in the foreground with deployment environment overrides",
    hasOptions: true,
    load: async () => (await import("./start.js")).daemonRunCommand(),
  },
  {
    name: "status",
    description: "Observe the selected daemon and its published endpoint",
    hasOptions: true,
    load: async () => (await import("./status.js")).daemonStatusCommand(),
  },
  {
    name: "stop",
    description: "Stop the selected daemon",
    hasOptions: true,
    load: async () => (await import("./stop.js")).daemonStopCommand(),
  },
  {
    name: "restart",
    description: "Restart the selected daemon worker, retaining its supervisor launch",
    hasOptions: true,
    load: async () => (await import("./restart.js")).daemonRestartCommand(),
  },
  {
    name: "reload",
    description: "Reload config.json without restarting",
    hasOptions: true,
    load: async () => (await import("./reload.js")).daemonReloadCommand(),
  },
  {
    name: "pair",
    description: "Print the daemon pairing QR code and link",
    hasOptions: true,
    load: async () => (await import("./pair.js")).pairCommand(),
  },
  {
    name: "config",
    description: "Read or edit persistent local configuration (local operation)",
    hasOptions: false,
    load: async () => (await import("./config.js")).daemonConfigCommand(),
  },
  {
    name: "set-password",
    description: "Set, change, or remove the daemon password",
    hasOptions: true,
    load: async () => {
      const [{ runSetPasswordCommand }, { withOutput }, { addJsonOption, addLocalDaemonOptions }] =
        await Promise.all([
          import("./set-password.js"),
          import("../../output/index.js"),
          import("../../utils/command-options.js"),
        ]);
      return addJsonOption(
        addLocalDaemonOptions(
          new Command("set-password")
            .description("Set, change, or remove the daemon password")
            .option("--remove", "Remove the daemon password"),
        ),
      ).action(withOutput(runSetPasswordCommand));
    },
  },
];

const KNOWN_DAEMON_SUBCOMMANDS = new Set(DAEMON_SUBCOMMAND_MANIFEST.map((entry) => entry.name));

function resolveTargetSubcommand(subArgv: readonly string[]): string | null {
  for (let index = 0; index < subArgv.length; index += 1) {
    const token = subArgv[index];
    if (token === undefined || token === "-h" || token === "--help") {
      return null;
    }
    if (token === "--") {
      const next = subArgv[index + 1];
      return next && KNOWN_DAEMON_SUBCOMMANDS.has(next) ? next : null;
    }
    if (CLI_VALUE_OPTIONS.has(token)) {
      index += 1;
      continue;
    }
    if (token.startsWith("-")) continue;
    if (token === "help") {
      const next = subArgv[index + 1];
      return next && KNOWN_DAEMON_SUBCOMMANDS.has(next) ? next : null;
    }
    return KNOWN_DAEMON_SUBCOMMANDS.has(token) ? token : null;
  }
  return null;
}

function createSubcommandStub(entry: DaemonSubcommandManifestEntry): Command {
  return new Command(entry.name).description(entry.description);
}

const SUBCOMMANDS_WITH_OPTIONS = new Set(
  DAEMON_SUBCOMMAND_MANIFEST.filter((entry) => entry.hasOptions).map((entry) => entry.name),
);

function attachDaemonSubcommands(daemon: Command, commands: readonly Command[]): void {
  for (const command of commands) {
    if (command.registeredArguments.length === 0 && command.commands.length === 0) {
      command.allowExcessArguments(false);
    }
    daemon.addCommand(command);
  }
}

export async function createDaemonCommandForArgv(subArgv: readonly string[]): Promise<Command> {
  const daemon = new Command("daemon").description("Manage the Paseo daemon");
  daemon.configureHelp({
    subcommandTerm(cmd) {
      const hasOptions = cmd.options.length > 0 || SUBCOMMANDS_WITH_OPTIONS.has(cmd.name());
      const args = cmd.registeredArguments
        .map((arg) => (arg.required ? `<${arg.name()}>` : `[${arg.name()}]`))
        .join(" ");
      return cmd.name() + (hasOptions ? " [options]" : "") + (args ? ` ${args}` : "");
    },
  });
  const targetName = resolveTargetSubcommand(subArgv);
  const commands = await Promise.all(
    DAEMON_SUBCOMMAND_MANIFEST.map((entry) =>
      entry.name === targetName ? entry.load() : createSubcommandStub(entry),
    ),
  );
  attachDaemonSubcommands(daemon, commands);
  return daemon;
}

export async function createDaemonCommand(): Promise<Command> {
  const daemon = new Command("daemon").description("Manage the Paseo daemon");
  const commands = await Promise.all(DAEMON_SUBCOMMAND_MANIFEST.map((entry) => entry.load()));
  attachDaemonSubcommands(daemon, commands);
  return daemon;
}
