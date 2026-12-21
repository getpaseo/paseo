import { vi } from "vitest";
import type { ClaudeQueryFactory } from "../query.js";

export interface QueryFactoryForTurnsOptions {
  getContextUsage?: ReturnType<typeof vi.fn>;
  model?: string;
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
      interrupt: vi.fn(async () => undefined),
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
