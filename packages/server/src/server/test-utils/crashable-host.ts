import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { terminateAgentProcesses } from "../agent/agent-process/leftover-processes.js";
import type { CrashableDaemonOptions } from "./crashable-daemon.js";
import { DaemonClient, type CreateAgentOptions } from "./daemon-client.js";

const DAEMON_MODULE = fileURLToPath(new URL("crashable-daemon.ts", import.meta.url));

/** One Paseo home whose daemon can be killed as by a crash, and started again. */
export class CrashableHost {
  client!: DaemonClient;
  private daemon: ChildProcess | null = null;
  private agentCount = 0;

  private constructor(
    readonly root: string,
    private readonly options: CrashableDaemonOptions,
  ) {}

  static async start(options: CrashableDaemonOptions = {}): Promise<CrashableHost> {
    const host = new CrashableHost(
      await createTempDir("agent-survival-", { cleanup: "manual" }),
      options,
    );
    await host.startDaemon();
    return host;
  }

  async startDaemon(): Promise<void> {
    this.daemon = fork(DAEMON_MODULE, [this.root, JSON.stringify(this.options)], {
      execArgv: ["--conditions=source", "--import", "tsx"],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const [ready] = await Promise.race([
      once(this.daemon, "message") as Promise<[{ port: number }]>,
      once(this.daemon, "exit").then(([code]) => {
        throw new Error(`The daemon exited with ${code}`);
      }),
    ]);
    this.client = new DaemonClient({
      url: `ws://127.0.0.1:${ready.port}/ws`,
      appVersion: "0.13.0",
    });
    await this.client.connect();
    await this.client.fetchAgents({ subscribe: {} });
  }

  async crash(): Promise<void> {
    await this.end((daemon) => daemon.kill("SIGKILL"));
    await this.client.close();
  }

  async waitForExit(): Promise<NodeJS.Signals | null> {
    if (!this.daemon) throw new Error("No test daemon is running");
    const [, signal] = (await once(this.daemon, "exit")) as [number | null, NodeJS.Signals | null];
    await this.client.close();
    return signal;
  }

  async stop(): Promise<void> {
    await this.client?.close();
    await this.end((daemon) => daemon.send("stop"));
    await terminateAgentProcesses(path.join(this.root, ".paseo"));
    await removeTempDir(this.root);
  }

  /** Creates an agent in a directory of its own. */
  async createAgent(options: Omit<CreateAgentOptions, "cwd">): Promise<HostedAgent> {
    this.agentCount += 1;
    const cwd = path.join(this.root, "work", String(this.agentCount));
    await mkdir(cwd, { recursive: true });
    const { id } = await this.client.createAgent({ ...options, cwd });
    return new HostedAgent(this, id, cwd);
  }

  private async end(signal: (daemon: ChildProcess) => void): Promise<void> {
    const { daemon } = this;
    this.daemon = null;
    if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
    const exited = once(daemon, "exit");
    signal(daemon);
    await exited;
  }
}

/** An agent of the host, seen through whichever daemon runs now. */
export class HostedAgent {
  constructor(
    private readonly host: CrashableHost,
    readonly id: string,
    readonly cwd: string,
  ) {}

  async prompt(text: string): Promise<void> {
    await this.host.client.sendMessage(this.id, text);
  }

  /** Adds to the turn under way instead of starting another. */
  async steer(text: string): Promise<void> {
    await this.host.client.sendMessage(this.id, text, { activeTurnBehavior: "steer" });
  }

  async cancel(): Promise<void> {
    await this.host.client.cancelAgent(this.id);
  }

  async status(): Promise<string | undefined> {
    return (await this.host.client.fetchAgent(this.id))?.agent.status;
  }

  async pendingPermissions(): Promise<string[]> {
    const result = await this.host.client.fetchAgent(this.id);
    return result?.agent.pendingPermissions.map((request) => request.id) ?? [];
  }

  async allow(requestId: string): Promise<void> {
    await this.host.client.respondToPermission(this.id, requestId, { behavior: "allow" });
  }

  /** What the agent said and which commands it ran, in timeline order. */
  async timeline(): Promise<string[]> {
    const { entries } = await this.host.client.fetchAgentTimeline(this.id, { limit: 100 });
    return entries.flatMap(({ item }) => {
      if (item.type === "assistant_message") return item.text.trim().split("\n");
      if (item.type === "tool_call") return [`tool ${item.status}`];
      return item.type === "user_message" ? ["prompt"] : [];
    });
  }

  /** Creates a file the agent waits for. */
  release(name: string): Promise<void> {
    return writeFile(path.join(this.cwd, name), "");
  }

  files(): Promise<string[]> {
    return readdir(this.cwd);
  }

  /** The process of a scripted CLI that got each prompt. */
  async promptedProcesses(): Promise<number[]> {
    const lines = (await readFile(path.join(this.cwd, "prompts.jsonl"), "utf8")).trim().split("\n");
    return lines.map((line) => (JSON.parse(line) as { pid: number }).pid);
  }
}
