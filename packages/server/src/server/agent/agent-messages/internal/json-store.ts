import { readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { AgentAttachmentSchema, QueuedProviderSwitchSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";
import { writeJsonFileAtomic } from "../../../atomic-file.js";
import { agentPromptSourceSchema } from "../envelope.js";
import type { AgentMessageQueueStore } from "../store.js";
import {
  assertValidRecipientId,
  clearQueue,
  clearUrgencyInQueue,
  cloneQueuedMessage,
  createEmptyRecipientQueueState,
  createKeyedSerializer,
  enqueueIntoQueue,
  isValidRecipientId,
  markDispatchingInQueue,
  markHeldInQueue,
  promoteInQueue,
  removeFromQueue,
  revertDispatchingInQueue,
  sortAllQueuedMessages,
  sortQueuedMessages,
  withdrawFromQueue,
  type RecipientQueueState,
  type TransitionOutcome,
} from "./queue-state.js";

const PersistedQueuedMessageSchema = z.object({
  id: z.string().min(1),
  recipientId: z.string().min(1),
  seq: z.number().int().positive(),
  enqueuedAt: z.string().min(1),
  text: z.string(),
  attachments: z.array(AgentAttachmentSchema),
  source: agentPromptSourceSchema.nullable(),
  sessionMode: z.string().min(1).optional(),
  providerSwitch: QueuedProviderSwitchSchema.optional(),
  unarchive: z.boolean(),
  clearPendingPermissions: z.boolean(),
  urgency: z.enum(["steer", "interrupt"]).nullable(),
  held: z.boolean(),
  state: z.enum(["queued", "dispatching"]),
  dispatchAttemptedAt: z.string().min(1).optional(),
  fingerprint: z.string().optional(),
});

const PersistedRecipientQueueFileSchema = z.object({
  version: z.literal(1),
  nextSeq: z.number().int().positive(),
  items: z.array(PersistedQueuedMessageSchema),
});

/** The file is there and readable, but does not hold this recipient's queue. */
class CorruptQueueFileError extends Error {
  constructor(
    readonly filePath: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "CorruptQueueFileError";
  }
}

/** A queue file that could not be read, and where it was moved to. */
export interface CorruptQueueFile {
  recipientId: string;
  movedTo: string;
  error: unknown;
}

/** A stray file in `agent-queues/` whose filename is not a valid recipient id. */
export interface IgnoredQueueFile {
  filePath: string;
  fileName: string;
}

/** Creates a per-agent atomic JSON file `AgentMessageQueueStore` under `$PASEO_HOME/agent-queues/`. */
export function createJsonAgentMessageQueueStore(
  paseoHome: string,
  options: {
    onCorruptFile?: (file: CorruptQueueFile) => void;
    onIgnoredFile?: (file: IgnoredQueueFile) => void;
  } = {},
): AgentMessageQueueStore {
  const queuesDir = resolve(join(paseoHome, "agent-queues"));
  const cache = new Map<string, RecipientQueueState>();
  const serializer = createKeyedSerializer();

  function recipientFilePath(recipientId: string): string {
    assertValidRecipientId(recipientId);
    const filePath = resolve(queuesDir, `${recipientId}.json`);
    if (dirname(filePath) !== queuesDir || basename(filePath) !== `${recipientId}.json`) {
      throw new Error(`Invalid agent queue recipient id: ${recipientId}`);
    }
    return filePath;
  }

  async function loadRecipient(recipientId: string): Promise<RecipientQueueState> {
    const cached = cache.get(recipientId);
    if (cached) {
      return cached;
    }

    const filePath = recipientFilePath(recipientId);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return createEmptyRecipientQueueState();
      }
      throw error;
    }

    let parsed: z.infer<typeof PersistedRecipientQueueFileSchema>;
    try {
      parsed = PersistedRecipientQueueFileSchema.parse(JSON.parse(raw));
      for (const item of parsed.items) {
        if (item.recipientId !== recipientId) {
          throw new Error(
            `Mismatched recipientId in ${filePath}: expected ${recipientId}, found ${item.recipientId}`,
          );
        }
      }
    } catch (error) {
      throw new CorruptQueueFileError(filePath, error);
    }

    const items = sortQueuedMessages(parsed.items.map(cloneQueuedMessage));
    const maxItemSeq = items.reduce((max, item) => Math.max(max, item.seq), 0);
    const state: RecipientQueueState = {
      nextSeq: Math.max(parsed.nextSeq, maxItemSeq + 1),
      items,
    };
    cache.set(recipientId, state);
    return state;
  }

  /** Keeps the unreadable file for inspection and frees its name for new messages. */
  async function setAside(recipientId: string, error: CorruptQueueFileError): Promise<void> {
    const movedTo = `${error.filePath}.corrupt.${Date.now()}`;
    await rename(error.filePath, movedTo);
    options.onCorruptFile?.({ recipientId, movedTo, error: error.cause });
  }

  async function persistRecipient(recipientId: string, state: RecipientQueueState): Promise<void> {
    const filePath = recipientFilePath(recipientId);
    if (state.items.length === 0) {
      await rm(filePath, { force: true });
      return;
    }
    await writeJsonFileAtomic(filePath, {
      version: 1,
      nextSeq: state.nextSeq,
      items: state.items,
    });
  }

  async function mutate<Result>(
    recipientId: string,
    transition: (current: RecipientQueueState) => TransitionOutcome<Result>,
  ): Promise<Result> {
    assertValidRecipientId(recipientId);
    return serializer.run(recipientId, async () => {
      const current = await loadRecipient(recipientId);
      const outcome = transition(current);
      if (outcome.changed) {
        await persistRecipient(recipientId, outcome.nextState);
        cache.set(recipientId, outcome.nextState);
      }
      return outcome.result;
    });
  }

  return {
    async listAll() {
      await serializer.drainAll();
      let entries;
      try {
        entries = await readdir(queuesDir, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return [];
        }
        throw error;
      }

      const recipientIds: string[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json") || entry.name.startsWith(".")) {
          continue;
        }
        const recipientId = entry.name.slice(0, -".json".length);
        if (!isValidRecipientId(recipientId)) {
          options.onIgnoredFile?.({
            filePath: join(queuesDir, entry.name),
            fileName: entry.name,
          });
          continue;
        }
        recipientIds.push(recipientId);
      }

      const lists = await Promise.all(
        recipientIds.map((recipientId) =>
          serializer.run(recipientId, async () => {
            try {
              const state = await loadRecipient(recipientId);
              return state.items.map(cloneQueuedMessage);
            } catch (error) {
              // One bad file must not keep the daemon from starting.
              if (!(error instanceof CorruptQueueFileError)) throw error;
              await setAside(recipientId, error);
              return [];
            }
          }),
        ),
      );
      return sortAllQueuedMessages(lists.flat());
    },
    async listByRecipient(recipientId) {
      assertValidRecipientId(recipientId);
      return serializer.run(recipientId, async () => {
        const state = await loadRecipient(recipientId);
        return state.items.map(cloneQueuedMessage);
      });
    },
    enqueue: (input) => mutate(input.recipientId, (current) => enqueueIntoQueue(current, input)),
    markDispatching: (recipientId, ids, attemptedAt) =>
      mutate(recipientId, (current) => markDispatchingInQueue(current, ids, attemptedAt)),
    revertDispatching: (recipientId, ids) =>
      mutate(recipientId, (current) => revertDispatchingInQueue(current, ids)),
    markHeld: (recipientId) => mutate(recipientId, (current) => markHeldInQueue(current)),
    clearUrgency: (recipientId, ids) =>
      mutate(recipientId, (current) => clearUrgencyInQueue(current, ids)),
    promote: (recipientId, targetId, urgency) =>
      mutate(recipientId, (current) => promoteInQueue(current, targetId, urgency)),
    withdraw: (recipientId, id) => mutate(recipientId, (current) => withdrawFromQueue(current, id)),
    remove: (recipientId, ids) => mutate(recipientId, (current) => removeFromQueue(current, ids)),
    clearRecipient: (recipientId) => mutate(recipientId, (current) => clearQueue(current)),
  };
}
