import type { ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { createTerminalWorkerProcessInspector } from "../../../terminal/terminal-worker-processes.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type {
  AgentProcessHost,
  AgentProcessProtocol,
} from "../agent-process/agent-process-host.js";
import { AgentProcessStore } from "../agent-process/agent-process-store.js";

export const SURVIVABLE_AGENT_ID = "11111111-1111-4111-8111-111111111111";

/** Answers `say` at once, and `wait` once the named file exists. */
const AGENT_SOURCE = `
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
const print = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
print({ type: "started", text: "started" });
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "say") print({ type: "said", text: message.text, size: message.data?.length });
  if (message.type === "ask") print({ type: "asked", id: message.id });
  if (message.type === "answer") print({ type: "answered", id: message.id });
  if (message.type === "wait") {
    while (!existsSync(message.file)) await new Promise((resolve) => setTimeout(resolve, 10));
    print({ type: "said", text: message.text });
  }
  if (message.type === "exit") process.exit(message.code);
}
`;

interface AgentLine {
  type: string;
  text?: string;
  id?: string;
  size?: number;
  _paseoOffset?: number;
}

const readMessage = (line: string) => JSON.parse(line) as AgentLine;

const protocol: AgentProcessProtocol = {
  askedRequest: (line) => {
    const message = readMessage(line);
    return message.type === "asked" ? (message.id ?? null) : null;
  },
  answeredRequest: (line) => {
    const message = readMessage(line);
    return message.type === "answer" ? (message.id ?? null) : null;
  },
};

/** One daemon's hold on the agent process. Reads its output one line at a time, in order. */
export class SurvivableAgent {
  private readonly lines: AsyncIterator<string>;
  private last: AgentLine | null = null;

  constructor(
    readonly host: AgentProcessHost,
    readonly child: ChildProcess,
  ) {
    this.lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  }

  static async open(home: string, store: AgentProcessStore): Promise<SurvivableAgent> {
    const script = path.join(home, "agent.mjs");
    await writeFile(script, AGENT_SOURCE);
    const host = store.host({
      agentId: SURVIVABLE_AGENT_ID,
      provider: "claude",
      mcpToken: () => "agent-token",
    })!;
    const prepared = await host.prepare();
    const child = prepared.open({
      command: process.execPath,
      args: [script],
      options: { cwd: home },
      protocol,
    });
    return new SurvivableAgent(host, child);
  }

  /** What `waitForProcessExit` needs to recognize the process. */
  async identify(): Promise<{ pid: number; startedAt: string }> {
    const pid = this.child.pid!;
    const inspection = await createTerminalWorkerProcessInspector().inspect(pid);
    if (inspection.status !== "alive" || !inspection.snapshot.startedAt) {
      throw new Error(`Could not read when process ${pid} started`);
    }
    return { pid, startedAt: inspection.snapshot.startedAt };
  }

  /** Resolves once the process can read the whole message. */
  async send(message: Record<string, unknown>): Promise<void> {
    const stdin = this.child.stdin!;
    await promisify<string>(stdin.write.bind(stdin))(`${JSON.stringify(message)}\n`);
  }

  async next(): Promise<AgentLine> {
    const { value, done } = await this.lines.next();
    if (done) throw new Error("The process output ended");
    this.last = readMessage(value as string);
    return this.last;
  }

  /** What each of the next `count` lines said. */
  async read(count: number): Promise<string[]> {
    const said: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const line = await this.next();
      said.push(line.text ?? line.id ?? line.type);
    }
    return said;
  }

  /** Records everything read so far, as the daemon does once its timeline holds it. */
  recorded(turnId: string | null): void {
    const event = this.host.handled(this.last!._paseoOffset!, { turnId, settled: turnId === null });
    if (event.type === "process_output_handled") event.save();
  }
}

export function openStore(home: string): AgentProcessStore {
  return new AgentProcessStore({ paseoHome: home, logger: createTestLogger() });
}
