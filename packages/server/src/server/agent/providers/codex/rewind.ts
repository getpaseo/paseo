import { z } from "zod";
import type {
  CodexThreadForkParams,
  CodexThreadForkResponse,
  CodexThreadRollbackParams,
  CodexThreadRollbackResponse,
} from "./app-server-transport.js";
import {
  parseCodexThreadForkResponse,
  parseCodexThreadRollbackResponse,
} from "./app-server-transport.js";
import { type CodexRewindPrefix, readRewindItems, verifyRewindItems } from "./rewind-prefix.js";
import { readCodexThreadHistoryMode } from "./thread-history.js";
import type { ConversationRewindCut } from "../../agent-sdk-types.js";

export interface CodexRewindClient {
  forkThread?(params: CodexThreadForkParams): Promise<CodexThreadForkResponse>;
  rollbackThread?(params: CodexThreadRollbackParams): Promise<CodexThreadRollbackResponse>;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}

export interface CodexUserMessageTurn {
  messageId: string;
  /** The native turn the message started or joined; null when Codex did not say. */
  turnId: string | null;
}

export interface CodexUserMessageTurnIndex {
  resolve(messageId: string): { index: number; turnId: string | null } | null;
  count(): number;
  /** The thread's user messages, in order. A steered message shares its native turn's id. */
  list(): readonly CodexUserMessageTurn[];
}

/**
 * Report the native cut when replay is unavailable or unverified. A steer
 * then takes earlier messages of its turn with it.
 */
function rewindCut(
  messages: readonly CodexUserMessageTurn[],
  targetIndex: number,
  firstRemoved: number,
): ConversationRewindCut {
  if (firstRemoved === targetIndex) return { kind: "at_target" };
  return { kind: "after", retainedMessageId: messages[firstRemoved - 1]?.messageId ?? null };
}

/** The index of the first message in the native turn of `messages[index]`. */
function turnStart(messages: readonly CodexUserMessageTurn[], index: number): number {
  const turnId = messages[index]?.turnId ?? null;
  if (turnId === null) return index;
  let start = index;
  while (start > 0 && messages[start - 1]!.turnId === turnId) start -= 1;
  return start;
}

/** The index of the first message a rollback of the last `numTurns` native turns removes. */
function rollbackStart(messages: readonly CodexUserMessageTurn[], numTurns: number): number {
  let start = messages.length;
  for (let turns = 0; turns < numTurns && start > 0; turns += 1) {
    start = turnStart(messages, start - 1);
  }
  return start;
}

async function forkCodexThread(
  client: CodexRewindClient,
  params: CodexThreadForkParams,
): Promise<CodexThreadForkResponse> {
  if (client.forkThread) {
    return client.forkThread(params);
  }
  return parseCodexThreadForkResponse(await client.request("thread/fork", params));
}

async function rollbackCodexThread(
  client: CodexRewindClient,
  params: CodexThreadRollbackParams,
): Promise<CodexThreadRollbackResponse> {
  if (client.rollbackThread) {
    return client.rollbackThread(params);
  }
  return parseCodexThreadRollbackResponse(await client.request("thread/rollback", params));
}

interface CodexRewindTarget {
  client: CodexRewindClient;
  threadId: string | null;
  messageId: string;
  userMessageTurns: CodexUserMessageTurnIndex;
  threadRollbackAvailable: boolean;
  prefixes?: readonly CodexRewindPrefix[];
}

function sourceOf(threadId: string, prefixes: readonly CodexRewindPrefix[], index: number) {
  for (;;) {
    const entry = prefixes.find(
      (p) => p.position <= index && index < p.position + p.messageIds.length,
    );
    if (!entry) break;
    threadId = entry.threadId;
    if (!entry.sourcePrefixes) break;
    prefixes = entry.sourcePrefixes;
  }
  return { threadId, prefixes };
}

async function firstTurn(client: CodexRewindClient, threadId: string) {
  const response = await client.request("thread/turns/list", {
    threadId,
    sortDirection: "asc",
    limit: 1,
    itemsView: "notLoaded",
  });
  return z.object({ data: z.array(z.object({ id: z.string().min(1) })).nonempty() }).parse(response)
    .data[0]!.id;
}

async function planCodexRewind(input: CodexRewindTarget) {
  if (!input.threadId) {
    throw new Error("Codex thread is not ready for rewind");
  }

  const targetTurn = input.userMessageTurns.resolve(input.messageId);
  if (targetTurn === null) {
    throw new Error(`Codex could not find user message ${input.messageId} in the current thread`);
  }

  const messages = input.userMessageTurns.list();
  const currentUserTurnCount = input.userMessageTurns.count();
  const numTurns = currentUserTurnCount - targetTurn.index;
  if (numTurns < 0) {
    throw new Error(`Codex user message ${input.messageId} is outside the current thread`);
  }

  if (
    !input.threadRollbackAvailable ||
    (await readCodexThreadHistoryMode(input.client, input.threadId)) === "paginated"
  ) {
    if (!targetTurn.turnId) {
      throw new Error(`Codex could not find the turn containing user message ${input.messageId}`);
    }
    const start = turnStart(messages, targetTurn.index);
    const { threadId, prefixes: previous } = sourceOf(
      input.threadId,
      input.prefixes ?? [],
      targetTurn.index,
    );
    const prefix: CodexRewindPrefix = {
      threadId,
      turnId: targetTurn.turnId,
      position: start,
      messageIds: messages.slice(start, targetTurn.index).map(({ messageId }) => messageId),
      beforeMessageId: input.messageId,
    };
    const replay = start < targetTurn.index ? await readRewindItems(input.client, prefix) : null;
    const prefixes = previous.filter((entry) => entry.position < start);
    return {
      threadId,
      beforeTurnId: targetTurn.turnId,
      prefixes,
      replay: replay && {
        ...replay,
        prefix: replay.bootstrap
          ? {
              ...prefix,
              position: 0,
              messageIds: messages.slice(0, targetTurn.index).map(({ messageId }) => messageId),
              sourcePrefixes: prefixes,
            }
          : prefix,
      },
      cut: rewindCut(messages, targetTurn.index, start),
    };
  }
  return {
    threadId: input.threadId,
    numTurns,
    cut: rewindCut(messages, targetTurn.index, rollbackStart(messages, numTurns)),
  };
}

export async function revertCodexConversation(
  input: CodexRewindTarget & {
    cwd?: string | null;
    model?: string | null;
    serviceTier?: string | null;
    config?: Record<string, unknown> | null;
    developerInstructions?: string;
    setThreadId: (
      threadId: string,
      prefixes: CodexRewindPrefix[],
      expectedPromptCount?: number,
    ) => void | Promise<void>;
    onReplayFailure?: (error: unknown) => void;
  },
): Promise<ConversationRewindCut> {
  const plan = await planCodexRewind(input);
  // Codex does not carry the parent thread's config into a fork; without it the
  // forked thread falls back to the default model provider.
  const forkParams: CodexThreadForkParams = {
    threadId: plan.threadId,
    cwd: input.cwd ?? null,
    model: input.model ?? null,
    serviceTier: input.serviceTier ?? null,
    ...(input.config ? { config: input.config } : {}),
    ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
    // Paseo re-reads the rewound thread through paged history, not the fork reply.
    excludeTurns: true,
    persistExtendedHistory: true,
  };

  if (plan.beforeTurnId !== undefined) {
    const params = { ...forkParams, beforeTurnId: plan.beforeTurnId };

    if (plan.replay) {
      const { items, prefix } = plan.replay;
      // If the ordinary fork itself fails, a wider cut uses the same RPC
      // and cannot help. Only a compaction needs a different base.
      const ordinary = plan.replay.bootstrap ? null : await forkCodexThread(input.client, params);
      try {
        // A fork can itself start with an injected prefix. Go back to the
        // source of the first prompt so none of that context survives twice.
        const origin = sourceOf(plan.threadId, plan.prefixes, 0).threadId;
        const forked =
          ordinary ??
          (await forkCodexThread(input.client, {
            ...params,
            threadId: origin,
            beforeTurnId: await firstTurn(input.client, origin),
          }));
        const threadId = forked.thread.id;
        await input.client.request("thread/inject_items", { threadId, items });
        await verifyRewindItems(input.client, threadId, plan.replay);
        await input.setThreadId(
          threadId,
          plan.replay.bootstrap ? [prefix] : [...plan.prefixes, prefix],
          prefix.position + prefix.messageIds.length,
        );
        return { kind: "at_target" };
      } catch (error) {
        input.onReplayFailure?.(error);
        // Even a rejected RPC may have persisted part of its request. Only
        // a fresh fork is eligible for the whole-turn fallback.
      }
    }
    const forked = await forkCodexThread(input.client, params);
    await input.setThreadId(forked.thread.id, plan.prefixes);
    return plan.cut;
  }

  // Legacy threads on Codex before 0.156 fork and then roll back. Fork is
  // non-destructive: the old thread file stays on disk and remains
  // recoverable with `codex resume <old-uuid>` if the rewind target was wrong.
  const forked = await forkCodexThread(input.client, forkParams);
  const forkedThreadId = forked.thread.id;

  // Codex rollback is chat-only by design. File edits from rewound turns stay
  // on disk; a future file primitive would be a separate capability.
  const rolledBack = await rollbackCodexThread(input.client, {
    threadId: forkedThreadId,
    numTurns: plan.numTurns,
  });
  await input.setThreadId(rolledBack.thread.id, []);
  return plan.cut;
}
