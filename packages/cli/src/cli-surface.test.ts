import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, OutputConfiguration } from "commander";
import { beforeAll, describe, expect, it } from "vitest";
import { createCli, createCliForArgv } from "./cli.js";

const silent = { writeOut: () => {}, writeErr: () => {} };

/** Every nested command needs its own override, or a parse error exits the test process. */
function throwInsteadOfExiting(command: Command, output: OutputConfiguration = silent) {
  command.exitOverride().configureOutput(output);
  for (const child of command.commands) throwInsteadOfExiting(child, output);
}

/** A root hook runs before the action of every nested command. */
function applySafeOverrides(cli: Command) {
  throwInsteadOfExiting(cli);
  cli.hook("preAction", () => {
    throw new Error("unexpected action dispatch");
  });
}

/**
 * Parses a command line through the lazy manifest, as the binary does, and stops
 * before the command's action so nothing connects to a daemon.
 */
async function parseCommandLine(argv: string[]) {
  const cli = await createCliForArgv(argv);
  throwInsteadOfExiting(cli);

  const reachedAction = new Error("reached action");
  let parsed: { command: string; args: unknown[]; options: object } | undefined;
  cli.hook("preAction", (_program, action) => {
    const names: string[] = [];
    for (let command = action; command.parent; command = command.parent) {
      names.unshift(command.name());
    }
    parsed = {
      command: names.join(" "),
      args: action.processedArgs,
      options: action.optsWithGlobals(),
    };
    throw reachedAction;
  });

  await expect(cli.parseAsync(["node", "paseo", ...argv])).rejects.toBe(reachedAction);
  return parsed;
}

describe("canonical CLI surface", () => {
  beforeAll(async () => {
    // Warm lazy command imports once so per-test timeouts measure parsing, not first-time Vite transform.
    await createCli();
  }, 30_000);

  it.each([
    {
      line: "-q run --no-wait --title t --name n --provider codex/gpt-5.4 --model gpt-5.4 --mode bypass --cwd /tmp --output-schema schema.json --new-workspace local prompt",
      command: "run",
      args: ["prompt"],
      options: {
        quiet: true,
        wait: false,
        title: "t",
        name: "n",
        provider: "codex/gpt-5.4",
        model: "gpt-5.4",
        mode: "bypass",
        cwd: "/tmp",
        outputSchema: "schema.json",
        newWorkspace: "local",
      },
    },
    { line: "run -d prompt", command: "run", args: ["prompt"], options: { background: true } },
    {
      line: "-q send --no-wait --host localhost:1 --prompt hello abc123",
      command: "send",
      args: ["abc123", undefined],
      options: { quiet: true, wait: false, host: "localhost:1", prompt: "hello" },
    },
    {
      line: "send abc123 --prompt-file prompt.txt",
      command: "send",
      args: ["abc123", undefined],
      options: { promptFile: "prompt.txt" },
    },
    { line: "permit ls --json", command: "permit ls", args: [], options: { json: true } },
    {
      line: "permit allow abc123 req456 --all --input {}",
      command: "permit allow",
      args: ["abc123", "req456"],
      options: { all: true, input: "{}" },
    },
    {
      line: "permit deny abc123 req456 --all --message no --interrupt",
      command: "permit deny",
      args: ["abc123", "req456"],
      options: { all: true, message: "no", interrupt: true },
    },
    {
      line: "--format yaml inspect abc123 --host localhost:1",
      command: "inspect",
      args: ["abc123"],
      options: { format: "yaml", host: "localhost:1" },
    },
    {
      line: "agent mode abc123 plan --list --host localhost:1",
      command: "agent mode",
      args: ["abc123", "plan"],
      options: { list: true, host: "localhost:1" },
    },
    {
      line: "agent update abc123 --name renamed --label a=1,b=2 --label c=3 --thinking high",
      command: "agent update",
      args: ["abc123"],
      options: { name: "renamed", label: ["a=1,b=2", "c=3"], thinking: "high" },
    },
    {
      line: "logs abc123 -f --tail 50",
      command: "logs",
      args: ["abc123"],
      options: { follow: true, tail: "50" },
    },
    {
      line: "-q ls -ag --json",
      command: "ls",
      args: [],
      options: { quiet: true, all: true, global: true, json: true },
    },
    {
      line: "-q wait abc123 --timeout 30 --host localhost:1 --json",
      command: "wait",
      args: ["abc123"],
      options: { quiet: true, timeout: "30", host: "localhost:1", json: true },
    },
    {
      line: "--format yaml wait abc123",
      command: "wait",
      args: ["abc123"],
      options: { format: "yaml" },
    },
    { line: "stop --all", command: "stop", args: [undefined], options: { all: true } },
    { line: "stop --cwd /tmp", command: "stop", args: [undefined], options: { cwd: "/tmp" } },
    {
      line: "-q stop abc123 --host localhost:1",
      command: "stop",
      args: ["abc123"],
      options: { quiet: true, host: "localhost:1" },
    },
    { line: "delete --all", command: "delete", args: [undefined], options: { all: true } },
    { line: "delete --cwd /tmp", command: "delete", args: [undefined], options: { cwd: "/tmp" } },
    {
      line: "-q delete abc123 --host localhost:1",
      command: "delete",
      args: ["abc123"],
      options: { quiet: true, host: "localhost:1" },
    },
    {
      line: "-q agent archive abc123 --force --host localhost:1",
      command: "agent archive",
      args: ["abc123"],
      options: { quiet: true, force: true, host: "localhost:1" },
    },
    {
      line: "-q worktree ls --host localhost:1 --json",
      command: "worktree ls",
      args: [],
      options: { quiet: true, host: "localhost:1", json: true },
    },
    {
      line: "worktree archive test-worktree --host localhost:1",
      command: "worktree archive",
      args: ["test-worktree"],
      options: { host: "localhost:1" },
    },
  ])("parses `paseo $line`", async ({ line, command, args, options }) => {
    expect(await parseCommandLine(line.split(" "))).toMatchObject({ command, args, options });
  });

  it.each(["wait", "agent archive", "worktree archive"])(
    "rejects `paseo %s` without its required argument",
    async (line) => {
      const argv = line.split(" ");
      const cli = await createCliForArgv(argv);
      applySafeOverrides(cli);

      await expect(cli.parseAsync(["node", "paseo", ...argv])).rejects.toMatchObject({
        code: "commander.missingArgument",
      });
    },
  );

  it("produces identical root help whether commands are lazy stubs or hydrated", async () => {
    const lazyHelp = (await createCliForArgv(["--help"])).helpInformation();
    const fullHelp = (await createCli()).helpInformation();
    expect(lazyHelp).toBe(fullHelp);
  });

  it("produces identical daemon help whether subcommands are lazy stubs or hydrated", async () => {
    const lazyDaemon = (await createCliForArgv(["daemon", "--help"])).commands.find(
      (c) => c.name() === "daemon",
    );
    const fullDaemon = (await createCli()).commands.find((c) => c.name() === "daemon");
    expect(lazyDaemon?.helpInformation()).toBe(fullDaemon?.helpInformation());
  });

  it.each(["wait", "agent wait"])(
    "%s --help warns that waiting can delay replies",
    async (line) => {
      const argv = [...line.split(" "), "--help"];
      const cli = await createCliForArgv(argv);
      const output: string[] = [];
      throwInsteadOfExiting(cli, {
        writeOut: (chunk) => output.push(chunk),
        writeErr: (chunk) => output.push(chunk),
      });
      try {
        await cli.parseAsync(["node", "paseo", ...argv]);
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code !== "commander.helpDisplayed" && code !== "commander.help") throw error;
      }

      const help = output.join("");
      expect(help).toContain("holds the calling shell");
      expect(help).toContain("can delay replies");
      expect(help).toContain("subscribe_agent");
    },
  );

  it.each(["send", "agent send"])("%s accepts an explicit behavior override", async (path) => {
    const cli = await createCli();
    const owner =
      path === "send" ? cli : cli.commands.find((command) => command.name() === "agent")!;
    const send = owner.commands.find((command) => command.name() === "send")!;
    send.action(() => {});
    await send.parseAsync(["target", "message", "--behavior", "interrupt"], { from: "user" });
    expect(send.opts().behavior).toBe("interrupt");
    await send.parseAsync(["target", "message", "--behavior", "steer"], { from: "user" });
    expect(send.opts().behavior).toBe("steer");
    await send.parseAsync(["target", "message", "--behavior", "queue"], { from: "user" });
    expect(send.opts().behavior).toBe("queue");
    send.exitOverride().configureOutput({ writeErr: () => {} });
    await expect(
      send.parseAsync(["target", "message", "--behavior", "wait"], { from: "user" }),
    ).rejects.toThrow();
  });

  it("offers source authentication independently of daemon pairing", async () => {
    const auth = (await createCli()).commands.find((command) => command.name() === "auth");
    expect(auth?.commands.map((command) => command.name())).toEqual([
      "ls",
      "login",
      "start",
      "observe",
      "input",
      "cancel",
      "disconnect",
      "revoke",
    ]);
    expect(
      auth?.commands.find((command) => command.name() === "input")?.helpInformation(),
    ).toContain("--file <path>");
  });

  it("offers daemon host selection as a global option", async () => {
    expect((await createCli()).helpInformation()).toContain("--host <host>");
  });

  it("shows project, workspace, and heartbeat commands while hiding worktree compatibility", async () => {
    const cli = await createCli();
    const help = cli.helpInformation();
    expect(help).toContain("project");
    expect(help).toContain("workspace");
    expect(help).toContain("heartbeat");
    expect(help).not.toContain("worktree");
    expect(help).not.toContain("speech");
  });

  it("rejects removed speech command instead of exiting silently", async () => {
    const cli = await createCliForArgv(["speech"]);
    throwInsteadOfExiting(cli);
    await expect(cli.parseAsync(["node", "paseo", "speech"])).rejects.toMatchObject({
      code: "commander.unknownCommand",
    });
  });

  it("offers identical top-level and daemon config reload commands", async () => {
    const cli = await createCli();
    const reload = cli.commands.find((command) => command.name() === "reload");
    const daemon = cli.commands.find((command) => command.name() === "daemon");
    const nestedReload = daemon?.commands.find((command) => command.name() === "reload");

    expect(reload?.helpInformation()).toContain("--host <host>");
    expect(reload?.helpInformation()).toContain("--json");
    expect(nestedReload?.helpInformation()).toContain("--host <host>");
    expect(nestedReload?.helpInformation()).toContain("--json");
  });

  it("names explicit workspace creation without exposing older syntax", async () => {
    const run = (await createCli()).commands.find((command) => command.name() === "run");
    const help = run?.helpInformation();
    expect(help).toContain("--new-workspace <local|worktree>");
    expect(help).not.toContain("--isolation");
    expect(help).not.toContain("--worktree <name>");
  });

  it("offers the worktree creation options on run", async () => {
    const run = (await createCli()).commands.find((command) => command.name() === "run");
    const help = run?.helpInformation();
    expect(help).toContain("--worktree-mode <mode>");
    expect(help).toContain("--worktree-slug <slug>");
    expect(help).toContain("--new-branch <name>");
    expect(help).toContain("--branch <name>");
    expect(help).toContain("--pr-number <n>");
    expect(help).toContain("--forge <forge>");
  });

  it("uses --no-wait for execution, --internal for visibility, and reserves detach for ownership", async () => {
    const run = (await createCli()).commands.find((command) => command.name() === "run");
    const help = run?.helpInformation();
    expect(help).toContain("--no-wait");
    expect(help).not.toContain("--background");
    expect(help).not.toContain("--background");
    expect(help).not.toContain("--detach");
  });

  it("hides internal agents and workspaces from listings unless --internal is passed", async () => {
    const cli = await createCli();
    const ls = cli.commands.find((command) => command.name() === "ls");
    const workspace = cli.commands.find((command) => command.name() === "workspace");
    const workspaceLs = workspace?.commands.find((command) => command.name() === "ls");
    const workspaceCreate = workspace?.commands.find((command) => command.name() === "create");

    expect(ls?.helpInformation()).toContain("--background");
    expect(workspaceLs?.helpInformation()).toContain("--background");
    expect(workspaceCreate?.helpInformation()).toContain("--background");
  });

  it("offers thinking configuration when running, updating, and scheduling agents", async () => {
    const cli = await createCli();
    const run = cli.commands.find((command) => command.name() === "run");
    const agent = cli.commands.find((command) => command.name() === "agent");
    const update = agent?.commands.find((command) => command.name() === "update");
    const schedule = cli.commands.find((command) => command.name() === "schedule");
    const scheduleCreate = schedule?.commands.find((command) => command.name() === "create");

    expect(run?.helpInformation()).toContain("--thinking <id>");
    expect(update?.helpInformation()).toContain("--thinking <id>");
    expect(scheduleCreate?.helpInformation()).toContain("--thinking <id>");
  });

  it("offers archive on finish when creating and updating schedules", async () => {
    const schedule = (await createCli()).commands.find((command) => command.name() === "schedule");

    for (const name of ["create", "update"]) {
      const help = schedule?.commands.find((command) => command.name() === name)?.helpInformation();
      expect(help).toContain("--archive-on-finish");
      expect(help).toContain("--no-archive-on-finish");
    }
  });

  it("offers opening an existing agent in the desktop app", async () => {
    const agent = (await createCli()).commands.find((command) => command.name() === "agent");
    const open = agent?.commands.find((command) => command.name() === "open");

    expect(open?.helpInformation()).toContain("<agent-id>");
    expect(open?.helpInformation()).toContain("--server <server-id>");
  });

  it("offers the complete local plugin lifecycle", async () => {
    const plugin = (await createCli()).commands.find((command) => command.name() === "plugin");

    expect(plugin?.commands.map((command) => command.name())).toEqual([
      "init",
      "ls",
      "status",
      "logs",
      "install",
      "update",
      "reload",
      "enable",
      "disable",
      "require",
      "unrequire",
      "remove",
    ]);
    expect(
      plugin?.commands.find((command) => command.name() === "init")?.helpInformation(),
    ).toContain("--id <id>");
    expect(
      plugin?.commands.find((command) => command.name() === "install")?.helpInformation(),
    ).toContain("--id <id>");
  });

  it("hydrates and dispatches JSON and quiet daemon status across options, -qo, and --", async () => {
    const parseStatusOpts = async (argv: readonly string[]) => {
      const cli = await createCliForArgv(argv);
      const daemon = cli.commands.find((command) => command.name() === "daemon");
      const status = daemon?.commands.find((command) => command.name() === "status");
      expect(status?.options.some((opt) => opt.long === "--json")).toBe(true);
      let dispatchedOpts: Record<string, unknown> | undefined;
      status?.action((...args: unknown[]) => {
        const command = args.at(-1) as { optsWithGlobals(): Record<string, unknown> };
        dispatchedOpts = command.optsWithGlobals();
      });
      await cli.parseAsync(["node", "paseo", ...argv]);
      return dispatchedOpts;
    };

    expect(
      await parseStatusOpts(["daemon", "--home", "/tmp/paseo-a", "status", "--json"]),
    ).toMatchObject({ home: "/tmp/paseo-a", json: true });
    expect(
      await parseStatusOpts(["daemon", "--home=/tmp/paseo-b", "status", "--json"]),
    ).toMatchObject({ home: "/tmp/paseo-b", json: true });
    expect(
      await parseStatusOpts(["daemon", "-o", "json", "status", "--home", "/tmp/paseo-c"]),
    ).toMatchObject({ home: "/tmp/paseo-c", format: "json" });
    expect(
      await parseStatusOpts(["daemon", "--home", "/tmp/paseo-d", "-o", "json", "--", "status"]),
    ).toMatchObject({ home: "/tmp/paseo-d", format: "json" });
    expect(await parseStatusOpts(["--home", "--", "daemon", "status", "--json"])).toMatchObject({
      home: "--",
      json: true,
    });
    expect(await parseStatusOpts(["daemon", "--home", "--help", "status", "--json"])).toMatchObject(
      { home: "--help", json: true },
    );
    expect(
      await parseStatusOpts(["daemon", "-qo", "json", "status", "--home", "/tmp/paseo-e"]),
    ).toMatchObject({ home: "/tmp/paseo-e", quiet: true, format: "json" });
    expect(
      await parseStatusOpts(["-qo", "json", "daemon", "status", "--home", "/tmp/paseo-f"]),
    ).toMatchObject({ home: "/tmp/paseo-f", quiet: true, format: "json" });
  });

  it("renders identical help for daemon help options, trailing --help, and daemon -- help subcommands", async () => {
    const captureHelp = async (cli: Awaited<ReturnType<typeof createCli>>, argv: string[]) => {
      const output: string[] = [];
      throwInsteadOfExiting(cli, {
        writeOut: (chunk) => output.push(chunk),
        writeErr: (chunk) => output.push(chunk),
      });
      try {
        await cli.parseAsync(["node", "paseo", ...argv]);
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        if (code !== "commander.helpDisplayed" && code !== "commander.help") {
          throw error;
        }
      }
      return output.join("");
    };

    for (const [argv, expectedOption] of [
      [["daemon", "help", "status"], "--json"],
      [["daemon", "help", "--json", "status"], "--json"],
      [["daemon", "--", "help", "status"], "--json"],
      [["daemon", "--home", "/tmp/paseo", "status", "--help"], "--json"],
      [["daemon", "--home", "x", "config", "set", "--help"], "--string"],
    ] as const) {
      const lazyHelp = await captureHelp(await createCliForArgv([...argv]), [...argv]);
      const fullHelp = await captureHelp(await createCli(), [...argv]);
      expect(lazyHelp).toBe(fullHelp);
      expect(lazyHelp).toContain(expectedOption);
    }
  });

  it("does not dispatch actions after a leading -- and rejects excess flags after daemon --", async () => {
    const defaultHome = mkdtempSync(join(tmpdir(), "paseo-cli-default-home-"));
    const selectedHome = mkdtempSync(join(tmpdir(), "paseo-cli-selected-home-"));
    const originalPaseoHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = defaultHome;

    try {
      for (const argv of [
        [
          "--",
          "daemon",
          "config",
          "set",
          "daemon.listen",
          "localhost:9999",
          "--home",
          selectedHome,
        ],
        ["--", "restart", "--home", selectedHome],
      ]) {
        const cli = await createCliForArgv(argv);
        applySafeOverrides(cli);
        try {
          await cli.parseAsync(["node", "paseo", ...argv]);
        } catch (error) {
          const code = (error as { code?: string } | null)?.code;
          if (code !== "commander.helpDisplayed" && code !== "commander.help") {
            throw error;
          }
        }
      }

      for (const argv of [
        ["start", "--", "--home", selectedHome],
        ["daemon", "start", "--", "--home", selectedHome],
        ["status", "--", "--home", selectedHome],
        ["daemon", "status", "--", "--home", selectedHome],
        ["reload", "--", "--home", selectedHome],
        ["daemon", "reload", "--", "--home", selectedHome],
        ["pair", "--", "--home", selectedHome],
        ["daemon", "pair", "--", "--home", selectedHome],
        ["restart", "--", "--home", selectedHome],
        ["daemon", "restart", "--", "--home", selectedHome],
        ["daemon", "--", "stop", "--home", selectedHome, "--keep-terminals"],
        [
          "daemon",
          "--",
          "config",
          "set",
          "daemon.listen",
          "localhost:9999",
          "--home",
          selectedHome,
        ],
      ]) {
        const cli = await createCliForArgv(argv);
        applySafeOverrides(cli);
        await expect(cli.parseAsync(["node", "paseo", ...argv])).rejects.toThrow(
          /too many arguments/i,
        );
      }
    } finally {
      if (originalPaseoHome === undefined) {
        delete process.env.PASEO_HOME;
      } else {
        process.env.PASEO_HOME = originalPaseoHome;
      }
      rmSync(defaultHome, { recursive: true, force: true });
      rmSync(selectedHome, { recursive: true, force: true });
    }
  });
});

it("preserves omitted and explicit false workspace background intent", async () => {
  const readOptions = async (args: string[]) => {
    const workspace = (await createCli()).commands.find(
      (command) => command.name() === "workspace",
    )!;
    const create = workspace.commands.find((command) => command.name() === "create")!;
    create.parseOptions(args);
    return create.opts();
  };
  expect((await readOptions([])).background).toBeUndefined();
  expect((await readOptions(["--background"])).background).toBe(true);
  expect((await readOptions(["--no-background"])).background).toBe(false);
});
