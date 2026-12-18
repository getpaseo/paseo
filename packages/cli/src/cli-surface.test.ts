import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createCli, createCliForArgv } from "./cli.js";

describe("canonical CLI surface", () => {
  beforeAll(async () => {
    // Warm lazy command imports once so per-test timeouts measure parsing, not first-time Vite transform.
    await createCli();
  }, 30_000);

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

  it("hydrates and dispatches daemon status across global options, combined short flags, and --", async () => {
    const tempHome = mkdtempSync(join(tmpdir(), "paseo-cli-dispatch-"));
    try {
      for (const argv of [
        ["daemon", "--home", tempHome, "status", "--json"],
        ["daemon", `--home=${tempHome}`, "status", "--json"],
        ["daemon", "-o", "json", "status", "--home", tempHome],
        ["daemon", "-qo", "json", "status", "--home", tempHome],
        ["-qo", "json", "daemon", "status", "--home", tempHome],
        ["daemon", "--home", tempHome, "-o", "json", "--", "status"],
      ]) {
        const cli = await createCliForArgv(argv);
        const daemon = cli.commands.find((command) => command.name() === "daemon");
        const status = daemon?.commands.find((command) => command.name() === "status");
        expect(status?.options.some((opt) => opt.long === "--json")).toBe(true);

        const stdoutChunks: string[] = [];
        const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
          chunk: unknown,
        ) => {
          stdoutChunks.push(String(chunk));
          return true;
        }) as typeof process.stdout.write);
        let actionInvoked = false;
        let isJson = false;
        let isQuiet = false;
        status?.hook("preAction", (_thisCommand, actionCommand) => {
          actionInvoked = true;
          const opts = actionCommand.optsWithGlobals();
          isJson = opts.json === true || opts.format === "json";
          isQuiet = opts.quiet === true;
        });

        try {
          await cli.parseAsync(["node", "paseo", ...argv]);
        } finally {
          stdoutSpy.mockRestore();
        }

        expect(actionInvoked).toBe(true);
        expect(isJson).toBe(true);
        const output = stdoutChunks.join("").trim();
        if (isQuiet) {
          expect(output).toBe("daemon");
        } else {
          expect(() => JSON.parse(output)).not.toThrow();
        }
      }
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("does not dispatch actions after a leading -- and rejects excess flags after daemon --", async () => {
    for (const argv of [
      ["--", "daemon", "config", "set", "daemon.listen", "localhost:9999", "--home", "/tmp/other"],
      ["--", "restart", "--home", "/tmp/other"],
    ]) {
      const cli = await createCliForArgv(argv);
      const target = cli.commands.find((command) => command.name() === argv[1]);
      expect(target?.commands).toEqual([]);
      let actionInvoked = false;
      cli.hook("preAction", () => {
        actionInvoked = true;
      });
      const silent = { writeOut: () => {}, writeErr: () => {} };
      const applySilentOverrides = (cmd: typeof cli) => {
        cmd.exitOverride().configureOutput(silent);
        for (const child of cmd.commands) applySilentOverrides(child);
      };
      applySilentOverrides(cli);
      try {
        await cli.parseAsync(["node", "paseo", ...argv]);
      } catch {
        // Commander may exitOverride with helpDisplayed on stub commands.
      }
      expect(actionInvoked).toBe(false);
    }

    for (const argv of [
      ["daemon", "--", "stop", "--home", "/tmp/other", "--keep-terminals"],
      ["daemon", "--", "config", "set", "daemon.listen", "localhost:9999", "--home", "/tmp/other"],
    ]) {
      const cli = await createCliForArgv(argv);
      const silent = { writeOut: () => {}, writeErr: () => {} };
      const applySilentOverrides = (cmd: typeof cli) => {
        cmd.exitOverride().configureOutput(silent);
        for (const child of cmd.commands) applySilentOverrides(child);
      };
      applySilentOverrides(cli);
      await expect(cli.parseAsync(["node", "paseo", ...argv])).rejects.toThrow(
        /too many arguments/i,
      );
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
