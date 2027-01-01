import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test as base, describe, vi } from "vitest";
import { waitForProcessExit, type ProcessExitTarget } from "../../../test-utils/process-probe.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import { openStore, SURVIVABLE_AGENT_ID, SurvivableAgent } from "../test-utils/survivable-agent.js";
import { terminateAgentProcesses } from "./leftover-processes.js";

type AgentProcess = Extract<ProcessExitTarget, { kind: "process-identity" }>;

const AGENT_MODULE = import.meta.resolve("../test-utils/survivable-agent.ts");

/** One Paseo home, the daemons that die in it, and the agent process they leave. */
class Lab {
  constructor(readonly home: string) {}

  /** Runs `script` with an open `agent` in a daemon that then dies. Returns the agent's process. */
  async runDaemonUntilDeath(script: string): Promise<AgentProcess> {
    const daemon = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        "--input-type=module",
        "-e",
        `
          import { openStore, SurvivableAgent } from ${JSON.stringify(AGENT_MODULE)};
          const home = ${JSON.stringify(this.home)};
          const crash = async () => {
            process.kill(process.pid, "SIGKILL");
            await new Promise(() => {});
          };
          const agent = await SurvivableAgent.open(home, openStore(home));
          await new Promise(async (resolve) =>
            process.stdout.write(JSON.stringify(await agent.identify()), resolve));
          ${script}
        `,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    let output = "";
    daemon.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    await once(daemon, "close");
    return { kind: "process-identity", ...JSON.parse(output) };
  }

  async takeOver(): Promise<SurvivableAgent> {
    const store = openStore(this.home);
    await store.collect();
    return SurvivableAgent.open(this.home, store);
  }
}

const test = base.extend<{ lab: Lab }>({
  // oxlint-disable-next-line no-empty-pattern -- Vitest requires a destructured first parameter.
  lab: async ({}, provide) => {
    const home = await createTempDir("agent-process-", { cleanup: "manual" });
    await provide(new Lab(home));
    await terminateAgentProcesses(home);
    await removeTempDir(home);
  },
});

describe
  .runIf(process.platform !== "win32")
  .concurrent("agent processes that outlive the daemon", () => {
    test("the next daemon replays the turn, then gets what no daemon had read, and carries on", async ({
      lab,
      expect,
    }) => {
      const gate = path.join(lab.home, "gate");
      const left = await lab.runDaemonUntilDeath(`
      await agent.send({ type: "say", text: "earlier turn" });
      await agent.read(2);
      agent.recorded(null);
      agent.host.beginTurn("turn-2");
      agent.host.note({ cost: 3 });
      await agent.send({ type: "say", text: "recorded" });
      await agent.read(1);
      agent.recorded("turn-2");
      await agent.send({ type: "say", text: "read but not recorded" });
      await agent.read(1);
      await agent.send({ type: "wait", file: ${JSON.stringify(gate)}, text: "said without a daemon" });
      await crash();
    `);
      await writeFile(gate, "");

      const store = openStore(lab.home);
      await store.collect();
      expect(store.interruptedMcpToken(SURVIVABLE_AGENT_ID)).toBe("agent-token");
      const host = store.host({
        agentId: SURVIVABLE_AGENT_ID,
        provider: "claude",
        mcpToken: () => "agent-token",
      });
      expect(host?.interrupted).toMatchObject({ turnId: "turn-2", notes: { cost: 3 } });

      const next = await lab.takeOver();
      expect(next.child.pid).toBe(left.pid);
      expect(await next.read(4)).toEqual([
        "recorded",
        "paseo_replay_end",
        "read but not recorded",
        "said without a daemon",
      ]);
      await next.send({ type: "say", text: "after the crash" });
      expect(await next.read(1)).toEqual(["after the crash"]);

      const closed = once(next.child, "close");
      next.child.kill("SIGTERM");
      await closed;
      await waitForProcessExit(left);
    });

    test("only a request that was not answered is asked again", async ({ lab, expect }) => {
      await lab.runDaemonUntilDeath(`
      agent.host.beginTurn("turn");
      await agent.send({ type: "ask", id: "first" });
      await agent.send({ type: "ask", id: "second" });
      await agent.read(3);
      await agent.send({ type: "answer", id: "first" });
      await agent.read(1);
      await crash();
    `);
      const next = await lab.takeOver();
      expect(await next.read(4)).toEqual(["paseo_replay_end", "started", "second", "first"]);
      await next.send({ type: "answer", id: "second" });
      expect(await next.next()).toMatchObject({ type: "answered", id: "second" });
    });

    test("exit listeners that kill children do not reach the process", async ({ lab, expect }) => {
      const left = await lab.runDaemonUntilDeath(`
      agent.host.beginTurn("turn");
      await agent.send({ type: "say", text: "working" });
      process.on("exit", () => agent.child.kill("SIGTERM"));
      process.exit(1);
    `);
      const next = await lab.takeOver();
      await next.send({ type: "say", text: "still here" });
      expect(await next.read(4)).toEqual(["paseo_replay_end", "started", "working", "still here"]);
      expect(next.child.pid).toBe(left.pid);
    });

    test("a process with nothing to do ends with the crash that left it", async ({
      lab,
      expect,
    }) => {
      const left = await lab.runDaemonUntilDeath(`
      agent.host.beginTurn("turn");
      await agent.send({ type: "say", text: "done" });
      await agent.read(2);
      agent.recorded(null);
      await agent.send({ type: "say", text: "flushes the recorded state" });
      await crash();
    `);
      const store = openStore(lab.home);
      await store.collect();
      expect(store.interruptedAgentIds()).toEqual([]);
      await waitForProcessExit(left);
    });

    test("a turn whose prompt was never sent is not continued", async ({ lab, expect }) => {
      const left = await lab.runDaemonUntilDeath(`
      agent.host.beginTurn("turn");
      await new Promise((resolve) => setTimeout(resolve, 100));
      await crash();
    `);
      const store = openStore(lab.home);
      await store.collect();
      expect(store.interruptedAgentIds()).toEqual([]);
      await waitForProcessExit(left);
    });

    test("a process that got half a message ends instead of going on with it", async ({
      lab,
      expect,
    }) => {
      const left = await lab.runDaemonUntilDeath(`
      agent.host.beginTurn("turn");
      await agent.read(1);
      process.kill(agent.child.pid, "SIGSTOP");
      void agent.send({ type: "say", data: "x".repeat(1_000_000) });
      const { readdirSync } = await import("node:fs");
      const directory = home + "/runtime/agent-processes/";
      while (!readdirSync(directory + readdirSync(directory)[0]).includes("undelivered")) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await crash();
    `);
      process.kill(left.pid, "SIGCONT");
      const store = openStore(lab.home);
      await store.collect();
      expect(store.interruptedAgentIds()).toEqual([]);
      await waitForProcessExit(left);
    });

    test("a process that ended meanwhile is not offered", async ({ lab, expect }) => {
      const left = await lab.runDaemonUntilDeath(`
      agent.host.beginTurn("turn");
      await agent.send({ type: "exit", code: 0 });
      await crash();
    `);
      await waitForProcessExit(left);
      const store = openStore(lab.home);
      await store.collect();
      expect(store.interruptedAgentIds()).toEqual([]);
      expect(await readdir(path.join(lab.home, "runtime", "agent-processes"))).toEqual([]);
    });

    test("a daemon that stops for good ends what earlier daemons left", async ({ lab, expect }) => {
      const left = await lab.runDaemonUntilDeath(`
      agent.host.beginTurn("turn");
      await agent.send({ type: "say", text: "working" });
      await crash();
    `);
      expect(await terminateAgentProcesses(lab.home)).toBe(1);
      await waitForProcessExit(left);
      expect(await terminateAgentProcesses(lab.home)).toBe(0);
    });

    test("a process taken over reports its last output and that it exited", async ({
      lab,
      expect,
    }) => {
      await lab.runDaemonUntilDeath(`
      agent.host.beginTurn("turn");
      await agent.send({ type: "say", text: "working" });
      await crash();
    `);
      const next = await lab.takeOver();
      const closed = once(next.child, "close");
      await next.send({ type: "say", text: "last words" });
      await next.send({ type: "exit", code: 3 });
      expect(await next.read(4)).toEqual(["paseo_replay_end", "started", "working", "last words"]);
      await expect(next.next()).rejects.toThrow("ended");
      // Only the parent of a process learns its exit code.
      expect(await closed).toEqual([null, null]);
    });

    test("without a crash the process behaves like a piped child", async ({ lab, expect }) => {
      const agent = await SurvivableAgent.open(lab.home, openStore(lab.home));
      await agent.send({ type: "say", text: "large", data: "x".repeat(1_000_000) });
      expect(await agent.read(1)).toEqual(["started"]);
      expect(await agent.next()).toMatchObject({ text: "large", size: 1_000_000 });
      const closed = once(agent.child, "close");
      await agent.send({ type: "exit", code: 3 });
      await expect(agent.next()).rejects.toThrow("ended");
      expect(await closed).toEqual([3, null]);
      await vi.waitFor(async () =>
        expect(await readdir(path.join(lab.home, "runtime", "agent-processes"))).toEqual([]),
      );
    });

    test("a command that cannot start reports it", async ({ lab, expect }) => {
      const host = openStore(lab.home).host({
        agentId: SURVIVABLE_AGENT_ID,
        provider: "claude",
        mcpToken: () => null,
      });
      const prepared = await host!.prepare();
      const child = prepared.open({
        command: path.join(lab.home, "missing"),
        args: [],
        options: { cwd: lab.home },
        protocol: { askedRequest: () => null, answeredRequest: () => null },
      });
      const [error] = await once(child, "error");
      expect(error).toMatchObject({ code: "ENOENT" });
    });
  });
