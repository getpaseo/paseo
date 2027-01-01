import pLimit from "p-limit";
import type { Logger } from "pino";
import type { AgentManager, PendingResumeCancellation } from "../agent-manager.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import { AgentTurnBusyError, sendPromptToAgent } from "../agent-prompt.js";
import { isMidTurn, type AgentStorage, type StoredAgentRecord } from "../agent-storage.js";

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SLOT_LEASE_MS = 30_000;
/** The longest delay a Node timer honours. */
const MAX_TIMER_MS = 2_147_483_647;

/** The provider processes an earlier daemon left running. */
export interface InterruptedProcesses {
  agentIds(): string[];
  /** Reopen the agent on its running process. False when it had to start another one. */
  takeOver(agentId: string): Promise<boolean>;
  discard(agentId: string): Promise<void>;
}
interface Dependencies {
  storage: AgentStorage;
  processes?: InterruptedProcesses;
  settings(): { enabled: boolean; prompt: string };
  eligible(record: StoredAgentRecord): Promise<boolean>;
  /** Start the resume turn. Resolves without one if the agent already has a turn. */
  dispatch(agentId: string, prompt: string): Promise<unknown>;
  report(agentId: string, error: unknown): void;
  /** How many resumes start at once. */
  concurrency?: number;
  /** How long one resume may hold the next one back. It carries on after losing its slot. */
  slotLeaseMs?: number;
}

/** A resume an agent is waiting for, from startup until it is sent or abandoned. */
interface PendingResume {
  sent: boolean;
  settled: Promise<void>;
  settle(): void;
}

function createPendingResume(): PendingResume {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { sent: false, settled, settle };
}

interface ResumeDispatchDependencies {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  /** Undefined until the daemon accepts agent messages. */
  agentMessages(): AgentMessageDelivery | undefined;
  logger: Logger;
}

/** A resume is a prompt that never replaces a running turn. */
export function createResumeDispatch({
  agentManager,
  agentStorage,
  agentMessages,
  logger,
}: ResumeDispatchDependencies) {
  return async (agentId: string, prompt: string): Promise<void> => {
    const delivery = agentMessages();
    if (!delivery) throw new Error("Daemon is not accepting agent messages");
    try {
      await sendPromptToAgent({
        agentMessages: delivery,
        agentId,
        prompt,
        agentManager,
        agentStorage,
        logger,
        unarchive: false,
        resumesTurn: true,
        idleOnly: true,
      });
    } catch (error) {
      // A turn that started in the meantime has taken the agent over.
      if (!(error instanceof AgentTurnBusyError)) throw error;
    }
  };
}

export function createRestartRecovery(deps: Dependencies) {
  const slotLeaseMs = deps.slotLeaseMs ?? DEFAULT_SLOT_LEASE_MS;
  if (!(slotLeaseMs >= 1 && slotLeaseMs <= MAX_TIMER_MS)) {
    throw new RangeError(`slotLeaseMs must be between 1 and ${MAX_TIMER_MS}`);
  }
  const slots = pLimit(deps.concurrency ?? DEFAULT_CONCURRENCY);
  const leases = new Set<NodeJS.Timeout>();
  // Candidates are chosen at startup and held here until each resume is sent or abandoned.
  const pending = new Map<string, PendingResume>();
  // Dropped resumes still being cleared, so a second Stop or archive waits for the same write.
  const clearing = new Map<string, Promise<void>>();
  let closed = false;

  const eligible = async (record: StoredAgentRecord) =>
    !record.archivedAt && !record.internal && !record.owner && (await deps.eligible(record));
  const running = new Set<string>();
  /** A process that went on without the daemon needs no prompt to continue. */
  async function takeOver(agentId: string): Promise<boolean> {
    if (!deps.processes || !running.delete(agentId)) return false;
    try {
      return await deps.processes.takeOver(agentId);
    } catch (error) {
      deps.report(agentId, error);
      await deps.processes.discard(agentId);
      return false;
    }
  }
  async function selectRunning(processes: InterruptedProcesses) {
    for (const agentId of processes.agentIds()) {
      const record = await deps.storage.get(agentId);
      if (record && !record.archivedAt && (await deps.eligible(record))) running.add(agentId);
      else void processes.discard(agentId);
    }
  }

  async function send(agentId: string, resume: PendingResume) {
    // A shutdown or a takeover can arrive during any of these awaits.
    const dropped = () => closed || pending.get(agentId) !== resume;
    if (dropped()) return;
    if (running.has(agentId) && (await takeOver(agentId))) {
      await deps.storage.clearResumeOnStartup(agentId);
      return;
    }
    if (dropped()) return;
    // Cleared only now that the resume has a slot, so a shutdown leaves queued agents marked.
    await deps.storage.clearResumeOnStartup(agentId);
    const record = await deps.storage.get(agentId);
    if (!record || !deps.settings().enabled || !(await eligible(record)) || dropped()) return;
    resume.sent = true;
    await deps.dispatch(agentId, deps.settings().prompt);
  }

  async function run(agentId: string, resume: PendingResume) {
    try {
      await send(agentId, resume);
    } catch (error) {
      deps.report(agentId, error);
    } finally {
      // A resume that shutdown cut off before it was sent is still pending.
      if (!closed || resume.sent) {
        if (pending.get(agentId) === resume) pending.delete(agentId);
        resume.settle();
      }
    }
  }

  /** Keep a slot until the resume settles or its lease runs out, whichever is first. */
  async function holdSlot(resuming: Promise<void>): Promise<void> {
    let lease!: NodeJS.Timeout;
    const expired = new Promise<void>((resolve) => {
      lease = setTimeout(resolve, slotLeaseMs);
      lease.unref?.();
    });
    leases.add(lease);
    try {
      await Promise.race([resuming, expired]);
    } finally {
      clearTimeout(lease);
      leases.delete(lease);
    }
  }

  /** The resume still waiting for a slot. Shutdown freezes these for the next start. */
  function queued(agentId: string): PendingResume | null {
    const resume = pending.get(agentId);
    return closed || !resume || resume.sent ? null : resume;
  }

  /** Forget a queued resume and store that the record no longer asks for one. */
  function drop(agentId: string) {
    const resume = queued(agentId);
    if (!resume) return null;
    pending.delete(agentId);
    const persisted = deps.storage
      .clearResumeOnStartup(agentId)
      .catch((error) => deps.report(agentId, error))
      .finally(() => clearing.delete(agentId));
    clearing.set(agentId, persisted);
    return { resume, persisted };
  }

  return {
    /** Choose candidates before anything else reads or repairs persisted running status. */
    async prepareStartup() {
      if (deps.processes) await selectRunning(deps.processes);
      // Startup recovery repairs persisted running status once before agents are restored.
      const records = [
        ...(await deps.storage.listActive()),
        ...(await deps.storage.listArchivedMidTurn()),
      ];
      for (const record of records) {
        const resumes =
          deps.settings().enabled &&
          (record.resumeOnStartup === true || record.lastStatus === "running") &&
          (await eligible(record));
        const lastStatus = isMidTurn(record.lastStatus) ? "closed" : record.lastStatus;
        // The daemon does not listen until this loop ends, so skip records that would not change.
        if (Boolean(record.resumeOnStartup) !== resumes || record.lastStatus !== lastStatus) {
          await deps.storage.upsert({ ...record, resumeOnStartup: resumes, lastStatus });
        }
        if (resumes) pending.set(record.id, createPendingResume());
      }
      for (const agentId of running) {
        if (!pending.has(agentId)) pending.set(agentId, createPendingResume());
      }
    },
    async captureRunningAgents() {
      await deps.storage.flush();
      const resumeOnStartup = deps.settings().enabled;
      // Shutdown recovery captures running state once before the daemon exits.
      for (const record of await deps.storage.listActive()) {
        const interrupted =
          record.lastStatus === "running" || pending.get(record.id)?.sent === false;
        const changes = Boolean(record.resumeOnStartup) !== resumeOnStartup;
        if (interrupted && changes && (await eligible(record)))
          await deps.storage.upsert({ ...record, resumeOnStartup });
      }
    },
    /** Resume every candidate in the background, a few at a time. */
    resumePending() {
      if (closed) return;
      for (const [agentId, resume] of pending) {
        void slots(() => holdSlot(run(agentId, resume)));
      }
    },
    hasPending: (agentId: string) => queued(agentId) !== null,
    /**
     * A prompt reached the agent. Its own turn now decides what the record asks for.
     * True when that replaced a queued resume.
     */
    supersedePending(agentId: string): boolean {
      const dropped = drop(agentId);
      dropped?.resume.settle();
      return dropped !== null;
    },
    /** The agent was stopped or put away. Its waiters are released once that is stored. */
    cancelPending(agentId: string): PendingResumeCancellation | null {
      const dropped = drop(agentId);
      if (dropped) {
        return { dropped: true, persisted: dropped.persisted.finally(dropped.resume.settle) };
      }
      const persisted = clearing.get(agentId);
      return persisted ? { dropped: false, persisted } : null;
    },
    /** Stop starting resumes. Those not sent stay pending, on disk and for their waiters. */
    close() {
      closed = true;
      slots.clearQueue();
      for (const lease of leases) clearTimeout(lease);
      leases.clear();
    },
    /** Wait until this agent's resume was sent or abandoned. Others return at once. */
    async waitForResume(agentId: string, signal: AbortSignal) {
      const resume = pending.get(agentId);
      if (!resume) return;
      let abort!: () => void;
      const aborted = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
      try {
        await Promise.race([resume.settled, aborted]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
