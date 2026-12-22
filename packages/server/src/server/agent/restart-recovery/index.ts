import pLimit from "p-limit";
import { AgentTurnBusyError } from "../agent-prompt.js";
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
  let closed = false;

  const eligible = async (record: StoredAgentRecord) =>
    !record.archivedAt && !record.internal && !record.owner && (await deps.eligible(record));

  async function clearIntent(record: StoredAgentRecord | null) {
    if (record?.resumeOnStartup) {
      await deps.storage.upsert({ ...record, resumeOnStartup: false });
    }
  }

  async function send(agentId: string, resume: PendingResume) {
    // A shutdown or a takeover can arrive during any of these awaits.
    const dropped = () => closed || pending.get(agentId) !== resume;
    const record = await deps.storage.get(agentId);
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
        if (interrupted && record.resumeOnStartup !== resumeOnStartup && (await eligible(record)))
          await deps.storage.upsert({ ...record, resumeOnStartup });
      }
    },
    /** Resume every candidate in the background, a few at a time. */
    resumePending() {
      for (const [agentId, resume] of pending) {
        void slots(() => holdSlot(run(agentId, resume)));
      }
    },
    /**
     * Something else took the agent over, so drop the resume it is still waiting for.
     * Null when there is none: it was already sent, or the agent was never a candidate.
     * Otherwise resolves once the record no longer asks for it.
     */
    cancelPending(agentId: string): Promise<void> | null {
      const resume = pending.get(agentId);
      if (!resume || resume.sent) return null;
      pending.delete(agentId);
      return deps.storage
        .get(agentId)
        .then(clearIntent)
        .catch((error) => deps.report(agentId, error))
        .finally(resume.settle);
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
