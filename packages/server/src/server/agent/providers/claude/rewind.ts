import { randomUUID } from "node:crypto";
import path from "node:path";
import { rename, rm } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import pLimit from "p-limit";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { ClaudeForkReply, ClaudeForkRequest } from "./rewind-worker.js";

export interface ClaudeFork {
  publish: () => Promise<void>;
  sessionId: string;
  discard: () => Promise<void>;
}

export interface ClaudeRewindSdk {
  forkSession(
    sessionId: string,
    options: { upToMessageId: string; transcriptPath: string; signal?: AbortSignal },
  ): Promise<ClaudeFork>;
}

const source = import.meta.url.endsWith(".ts");
const workerUrl = new URL(source ? "./rewind-worker.ts" : "./rewind-worker.js", import.meta.url);
function rewindEntrypoint(): string | URL {
  if (!source) return workerUrl;
  const tsxUrl = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;
  return `import(${JSON.stringify(tsxUrl)}).then(({ register }) => { register(); return import(${JSON.stringify(workerUrl.href)}); });`;
}
export function createClaudeRewindSdk(writeFork: typeof runForkWorker): ClaudeRewindSdk {
  const forks = pLimit(1);
  return {
    async forkSession(sessionId, { signal: stop, ...options }) {
      const deadline = AbortSignal.timeout(5 * 60_000);
      let signal = deadline;
      if (stop) signal = AbortSignal.any([stop, deadline]);
      signal.throwIfAborted();
      let abort!: () => void;
      const canceled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
      });
      signal.addEventListener("abort", abort);
      try {
        const queued = forks(() => {
          signal.throwIfAborted();
          return Promise.race([
            stageFork({ request: { ...options, sessionId }, signal, writeFork }),
            canceled,
          ]);
        });
        // A stopped caller must also settle while another fork holds the slot.
        return await Promise.race([queued, canceled]);
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}

export const realClaudeRewindSdk = createClaudeRewindSdk(runForkWorker);

async function stageFork({
  request,
  signal,
  writeFork,
}: {
  request: ClaudeForkRequest;
  signal: AbortSignal;
  writeFork: typeof runForkWorker;
}): Promise<ClaudeFork> {
  const folder = path.dirname(request.transcriptPath);
  const stagingPath = path.join(folder, randomUUID() + ".tmp");
  try {
    const fork = await writeFork({ ...request, stagingPath }, signal);
    signal.throwIfAborted();
    const destination = path.join(folder, fork.sessionId + ".jsonl");
    return {
      sessionId: fork.sessionId,
      publish: () => rename(stagingPath, destination),
      discard: () => rm(stagingPath, { force: true }),
    };
  } catch (error) {
    await rm(stagingPath, { force: true });
    throw error;
  }
}

function runForkWorker(
  request: ClaudeForkRequest & { stagingPath: string },
  signal: AbortSignal,
): Promise<{ sessionId: string }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(rewindEntrypoint(), {
      eval: source,
      execArgv: [],
      workerData: request,
    });
    const terminate = () => {
      void worker.terminate();
    };
    signal.addEventListener("abort", terminate, { once: true });
    worker.once("exit", () => signal.removeEventListener("abort", terminate));
    worker.once("message", (reply: ClaudeForkReply) => {
      void worker.terminate();
      if (reply.kind === "forked") {
        resolve({ sessionId: reply.sessionId });
        return;
      }
      const error = new Error(reply.message);
      if (reply.name !== error.name) error.name = reply.name;
      error.stack = reply.stack;
      reject(Object.assign(error, reply.properties));
    });
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`Claude rewind worker exited (code ${code})`)));
  });
}

/**
 * The entry a message steered into a running turn follows. Claude Code gives such a message no
 * entry of its own: it records a queued_command attachment, under the uuid Paseo minted for the
 * message, hung off the entry it was read after. Forking at that entry drops the message and
 * everything after it. Null when the transcript holds no such attachment.
 */
export async function findSteeredMessageParent(
  transcriptPath: string,
  messageId: string,
): Promise<string | null> {
  const input = createReadStream(transcriptPath, { encoding: "utf8" });
  const lines = createInterface({
    input,
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) {
      if (!line.includes(messageId) || !line.includes('"queued_command"')) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const record = entry as {
        type?: unknown;
        parentUuid?: unknown;
        attachment?: { type?: unknown; source_uuid?: unknown };
      };
      if (
        record.type === "attachment" &&
        record.attachment?.type === "queued_command" &&
        record.attachment.source_uuid === messageId &&
        typeof record.parentUuid === "string"
      ) {
        return record.parentUuid;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    lines.close();
    input.destroy();
  }
  return null;
}

export async function revertClaudeConversation(input: {
  sdk: ClaudeRewindSdk;
  signal?: AbortSignal;
  sessionId: string | null;
  transcriptPath: string | null;
  messageId: string;
  resolveMessageId?: (messageId: string) => string | Promise<string>;
  adoptFork: (fork: ClaudeFork) => void | Promise<void>;
}): Promise<void> {
  if (!input.sessionId || !input.transcriptPath) {
    throw new Error("Claude session is not ready for rewind");
  }
  const messageId = (await input.resolveMessageId?.(input.messageId)) ?? input.messageId;
  const fork = await input.sdk.forkSession(input.sessionId, {
    upToMessageId: messageId,
    transcriptPath: input.transcriptPath,
    signal: input.signal,
  });
  try {
    input.signal?.throwIfAborted();
    await input.adoptFork(fork);
  } catch (error) {
    try {
      await fork.discard();
    } catch (cleanupError) {
      throw rewindCleanupFailure(error, cleanupError);
    }
    throw error;
  }
}

function rewindCleanupFailure(error: unknown, cleanupError: unknown) {
  let reason: string;
  if (error instanceof Error) reason = error.message;
  else reason = String(error);
  return new AggregateError(
    [error, cleanupError],
    reason + " The unused Claude fork could not be removed.",
    { cause: error },
  );
}

export async function revertClaudeFiles(input: {
  query: Query;
  messageId: string;
  resolveMessageId?: (messageId: string) => string | Promise<string>;
}): Promise<void> {
  const messageId = (await input.resolveMessageId?.(input.messageId)) ?? input.messageId;
  const result = await input.query.rewindFiles(messageId, { dryRun: false });
  if (!result.canRewind) {
    throw new Error(result.error ?? `No file checkpoint found for message ${messageId}`);
  }
}
