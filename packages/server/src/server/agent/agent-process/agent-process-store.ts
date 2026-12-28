import type { Logger } from "pino";
import type { AgentProvider } from "../agent-sdk-types.js";
import { AgentProcessHost } from "./agent-process-host.js";
import type { ProcessFiles } from "./internal/process-files.js";
import { installDaemonExitGuard } from "./internal/surviving-child-process.js";
import {
  endProcess,
  processDirectory,
  readRunning,
  type InterruptedProcess,
} from "./leftover-processes.js";

export interface AgentProcessStoreOptions {
  paseoHome: string;
  logger: Logger;
}

/** Owns the provider processes that outlive daemons, and finds the ones an earlier daemon left. */
export class AgentProcessStore {
  private readonly directory: string;
  private readonly logger: Logger;
  private readonly interrupted = new Map<string, InterruptedProcess>();
  private readonly takenOver = new Set<string>();

  constructor(options: AgentProcessStoreOptions) {
    this.directory = processDirectory(options.paseoHome);
    this.logger = options.logger.child({ module: "agent-process" });
    installDaemonExitGuard();
  }

  /**
   * Finds what an earlier daemon left. A process that was still working can be taken over by the
   * next session of its agent; the rest had nothing to do, or were already being stopped, and end.
   * Call once, before any agent opens.
   */
  async collect(): Promise<void> {
    for (const found of await readRunning(this.directory)) {
      const { agentId } = found.record;
      if (!this.interrupted.has(agentId) && (await isTakeoverPossible(found.files))) {
        this.interrupted.set(agentId, found);
      } else {
        void this.abandon(found);
      }
    }
  }

  /** Agents whose process still works and has not been taken over. */
  interruptedAgentIds(): string[] {
    return [...this.interrupted.keys()];
  }

  /** Servers an earlier daemon started, in which agents waiting to be taken over still work. */
  interruptedServers(): Set<number> {
    const servers = new Set<number>();
    for (const { record } of this.interrupted.values()) {
      if (record.shared && record.process) servers.add(record.process.pid);
    }
    return servers;
  }

  /** Ends the process an earlier daemon left for this agent, when it was not taken over. */
  async discard(agentId: string): Promise<void> {
    const interrupted = this.interrupted.get(agentId);
    if (!interrupted) return;
    this.interrupted.delete(agentId);
    await this.abandon(interrupted);
  }

  /** Called when a session continues with the process an earlier daemon left. */
  confirmTakeover(agentId: string): void {
    this.takenOver.add(agentId);
  }

  /** Whether the agent went on with the process it had before this daemon started. */
  wasTakenOver(agentId: string): boolean {
    return this.takenOver.has(agentId);
  }

  /** The agent MCP token its running process presents, or null when none is waiting. */
  interruptedMcpToken(agentId: string): string | null {
    return this.interrupted.get(agentId)?.record.mcpToken ?? null;
  }

  /**
   * A host for one session of the agent. It takes over the process waiting for that agent.
   * Undefined on Windows: it has no FIFOs, so agents keep pipes and end with the daemon.
   */
  host(input: {
    agentId: string;
    provider: AgentProvider;
    mcpToken: () => string | null;
  }): AgentProcessHost | undefined {
    if (process.platform === "win32") return undefined;
    let interrupted = this.interrupted.get(input.agentId) ?? null;
    this.interrupted.delete(input.agentId);
    if (interrupted && interrupted.record.provider !== input.provider) {
      void this.abandon(interrupted);
      interrupted = null;
    }
    return new AgentProcessHost({
      ...input,
      directory: this.directory,
      logger: this.logger,
      interrupted,
      abandon: (process) => this.abandon(process),
    });
  }

  private async abandon(found: InterruptedProcess): Promise<void> {
    const { agentId, process, shared } = found.record;
    try {
      if (shared) await found.files.remove();
      else await endProcess(found);
    } catch (error) {
      this.logger.warn(
        { err: error, agentId, pid: process?.pid },
        "Failed to end an agent process an earlier daemon left",
      );
    }
  }
}

async function isTakeoverPossible(files: ProcessFiles): Promise<boolean> {
  if ((await files.retired()) || (await files.inputUncertain())) return false;
  try {
    await files.restore();
  } catch {
    return false;
  }
  return !files.state.settled;
}
