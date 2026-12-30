import { vi } from "vitest";
import type { ClaudeQueryFactory } from "../query.js";

export interface QueryFactoryForTurnsOptions {
  getContextUsage?: ReturnType<typeof vi.fn>;
  model?: string;
}

export function createInitMessage(sessionId = "session-1"): Record<string, unknown> {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    permissionMode: "default",
    model: "claude-sonnet-4-6",
  };
}

export function createSuccessResult(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 100,
    duration_api_ms: 75,
    is_error: false,
    num_turns: 1,
    result: "done",
    stop_reason: null,
    total_cost_usd: 0.25,
    usage: {
      input_tokens: 10,
      cache_read_input_tokens: 5,
      output_tokens: 7,
    },
    modelUsage: {
      "claude-sonnet-4-6": { contextWindow: 200_000 },
    },
    permission_denials: [],
    uuid: "result-1",
    session_id: "session-1",
    ...overrides,
  };
}

/** How Claude ends the turn it was interrupted in. */
export function createAbortedResult(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return createSuccessResult({
    subtype: "error_during_execution",
    is_error: true,
    errors: ["Request was aborted."],
    ...overrides,
  });
}

export function createQueryFactoryForTurns(
  turns: Array<Array<Record<string, unknown>>>,
  options?: QueryFactoryForTurnsOptions,
): ClaudeQueryFactory & ReturnType<typeof vi.fn> {
  return vi.fn(({ prompt }: { prompt: AsyncIterable<unknown> }) => {
    const queuedMessages: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    let turnIndex = 0;
    const closedRef = { value: false };
    const getContextUsage = options?.getContextUsage ?? vi.fn(async () => undefined);

    function wakeNextWaiter() {
      const waiter = waiters.shift();
      waiter?.();
    }

    function enqueue(message: Record<string, unknown>) {
      queuedMessages.push(message);
      wakeNextWaiter();
    }

    void (async () => {
      for await (const _ of prompt) {
        const turnMessages = turns[turnIndex] ?? [];
        turnIndex += 1;
        for (const message of turnMessages) {
          enqueue(message);
        }
      }
      closedRef.value = true;
      wakeNextWaiter();
    })();

    return {
      next: vi.fn(async () => {
        while (queuedMessages.length === 0 && !closedRef.value) {
          await new Promise<void>((resolve) => {
            waiters.push(resolve);
          });
        }
        if (queuedMessages.length === 0) {
          return { done: true, value: undefined };
        }
        return { done: false, value: queuedMessages.shift() };
      }),
      interrupt: vi.fn(async () => {
        enqueue(createAbortedResult());
      }),
      return: vi.fn(async () => {
        closedRef.value = true;
        wakeNextWaiter();
        return undefined;
      }),
      close: vi.fn(() => {
        closedRef.value = true;
        wakeNextWaiter();
      }),
      setPermissionMode: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      applyFlagSettings: vi.fn(async () => undefined),
      getContextUsage,
      supportedModels: vi.fn(async () => []),
      supportedCommands: vi.fn(async () => []),
      rewindFiles: vi.fn(async () => ({ canRewind: true })),
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  }) as unknown as ClaudeQueryFactory & ReturnType<typeof vi.fn>;
}
