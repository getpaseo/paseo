import pLimit from "p-limit";
import type { Logger } from "pino";
import type { AgentManager } from "../agent-manager.js";
import type { AgentMessageDelivery } from "../agent-messages/index.js";
import { AgentTurnBusyError, sendPromptToAgent } from "../agent-prompt.js";
import type { AgentStorage, StoredAgentRecord } from "../agent-storage.js";

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_SLOT_LEASE_MS = 30_000;
/** The longest delay a Node timer honours. */
const MAX_TIMER_MS = 2_147_483_647;

interface Dependencies {
  storage: AgentStorage;
  settings(): { enabled: boolean; prompt: string };
  eligible(record: StoredAgentRecord): Promise<boolean>;
  /** Start the resume turn. Rejects with `AgentTurnBusyError` if the agent already has a turn. */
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

interface AgentDependencies extends Pick<Dependencies, "settings" | "eligible" | "concurrency"> {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  /** Undefined until the daemon accepts agent messages. */
  agentMessages(): AgentMessageDelivery | undefined;
  logger: Logger;
}

/** Recovery of the daemon's agents: a resume is a prompt that never replaces a running turn. */
export function createAgentRestartRecovery({
  agentManager,
  agentStorage,
  agentMessages,
  logger,
  ...options
}: AgentDependencies) {
  const recovery = createRestartRecovery({
    ...options,
    storage: agentStorage,
    dispatch: (agentId, prompt) => {
      const delivery = agentMessages();
      if (!delivery) throw new Error("Daemon is not accepting agent messages");
      return sendPromptToAgent({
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
    },
    report: (agentId, err) => logger.error({ agentId, err }, "Agent restart recovery failed"),
  });
  agentManager.setPendingResumes(recovery);
  return recovery;
}

export function createRestartRecovery(deps: Dependencies) {
  const slotLeaseMs = deps.slotLeaseMs ?? DEFAULT_SLOT_LEASE_MS;
  if (!(slotLeaseMs > 0 && slotLeaseMs <= MAX_TIMER_MS)) {
    throw new RangeError(`slotLeaseMs must be between 1 and ${MAX_TIMER_MS}`);
  }
  const slots = pLimit(deps.concurrency ?? DEFAULT_CONCURRENCY);
  const leases = new Set<NodeJS.Timeout>();
  // Candidates are chosen at startup. The intent is kept here because loading an agent that is
  // still waiting clears its flag on disk.
  const pending = new Map<string, PendingResume>();
  // Cancellations still being stored, so a second Stop or archive waits for the same write.
  const cancelling = new Map<string, Promise<void>>();
  let closed = false;

  const eligible = async (record: StoredAgentRecord) =>
    !record.archivedAt && !record.internal && !record.owner && (await deps.eligible(record));

  /** The record with queued writes applied, so writing it back does not undo them. */
  async function storedRecord(agentId: string) {
    await deps.storage.flush();
    return deps.storage.get(agentId);
  }

  async function clearIntent(record: StoredAgentRecord | null) {
    if (record?.resumeOnStartup) {
      await deps.storage.upsert({ ...record, resumeOnStartup: false });
    }
  }

  async function send(agentId: string, resume: PendingResume) {
    // A shutdown or a takeover can arrive during any of these awaits.
    const dropped = () => closed || pending.get(agentId) !== resume;
    const record = await storedRecord(agentId);
    if (!record || dropped()) return;
    // Cleared only now that the resume has a slot, so a shutdown leaves queued agents marked.
    await clearIntent(record);
    if (!deps.settings().enabled || !(await eligible(record)) || dropped()) return;
    resume.sent = true;
    await deps.dispatch(agentId, deps.settings().prompt);
  }

  async function run(agentId: string, resume: PendingResume) {
    try {
      await send(agentId, resume);
    } catch (error) {
      // A turn that started in the meantime has taken the agent over.
      if (!(error instanceof AgentTurnBusyError)) deps.report(agentId, error);
    }
    // A resume that shutdown cut off before it was sent is still pending.
    if (closed && !resume.sent) return;
    if (pending.get(agentId) === resume) pending.delete(agentId);
    resume.settle();
  }

  /** Keep a slot until the resume settles or its lease runs out, whichever is first. */
  async function holdSlot(resuming: Promise<void>): Promise<void> {
    let lease!: NodeJS.Timeout;
    const expired = new Promise<void>((resolve) => {
      lease = setTimeout(resolve, slotLeaseMs);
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

  function drop(agentId: string): PendingResume | null {
    const resume = queued(agentId);
    if (resume) pending.delete(agentId);
    return resume;
  }

  return {
    /** Choose candidates before anything else reads or repairs persisted running status. */
    async prepareStartup() {
      // Startup recovery repairs persisted running status once before agents are restored.
      for (const record of await deps.storage.listAll()) {
        const resumes =
          deps.settings().enabled &&
          (record.resumeOnStartup === true || record.lastStatus === "running") &&
          (await eligible(record));
        const lastStatus =
          record.lastStatus === "running" || record.lastStatus === "initializing"
            ? "closed"
            : record.lastStatus;
        // Each upsert is an fsync'd atomic write and the daemon does not listen until this loop
        // ends, so skip records that would not change. Large histories are mostly archived agents.
        if (Boolean(record.resumeOnStartup) !== resumes || record.lastStatus !== lastStatus) {
          await deps.storage.upsert({ ...record, resumeOnStartup: resumes, lastStatus });
        }
        if (resumes) pending.set(record.id, createPendingResume());
      }
    },
    async captureRunningAgents() {
      await deps.storage.flush();
      const resumeOnStartup = deps.settings().enabled;
      // Shutdown recovery captures running state once before the daemon exits.
      for (const record of await deps.storage.listAll()) {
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
      const resume = drop(agentId);
      resume?.settle();
      return resume !== null;
    },
    /**
     * The agent was stopped or put away, so its record must not ask for a resume either.
     * Null when there is none to drop. Otherwise resolves once that is stored.
     */
    cancelPending(agentId: string): Promise<void> | null {
      const resume = drop(agentId);
      if (!resume) return cancelling.get(agentId) ?? null;
      const stored = storedRecord(agentId)
        .then(clearIntent)
        .catch((error) => deps.report(agentId, error))
        .finally(() => {
          cancelling.delete(agentId);
          resume.settle();
        });
      cancelling.set(agentId, stored);
      return stored;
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
