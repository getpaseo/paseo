import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";

export type FinishObservationResult = WaitForFinishResult & {
  initial?: true;
  turnId?: string;
  sessionId?: string;
  rechecked?: true;
  reason?: "was canceled" | "host unreachable" | "host removed";
  /** The idle child's background work changed without a turn ending. */
  workChanged?: true;
};

/** Coalesces duplicate checkpoints and retains one terminal result while delivery is pending. */
export function createObservationBuffer(signal: AbortSignal) {
  const delivered = new Set<string>();
  const permissions = new Map<string, FinishObservationResult>();
  const resolvedBeforeInitial = new Set<string>();
  let initialPending = true;
  const terminals: FinishObservationResult[] = [];
  let workChange: FinishObservationResult | undefined;
  /** A turn end arrived from the stream; the initial wait can only repeat it. */
  let ended = false;
  let failure: unknown;
  let wake: (() => void) | undefined;
  const abort = () => {
    failure = signal.reason;
    wake?.();
  };
  signal.addEventListener("abort", abort, { once: true });
  function push(result: FinishObservationResult): void {
    if (result.status === "timeout") return;
    if (result.status === "permission") {
      for (const request of result.final?.pendingPermissions ?? [])
        if (!delivered.has(request.id)) permissions.set(request.id, result);
    } else if (result.workChanged) {
      workChange = result;
    } else {
      if (
        !result.turnId ||
        !terminals.some(
          (item) => item.turnId === result.turnId && item.sessionId === result.sessionId,
        )
      )
        terminals.push(result);
      ended = true;
    }
    wake?.();
  }
  return {
    pushInitial(result: FinishObservationResult) {
      initialPending = false;
      if (result.status === "permission" && result.final) {
        const pendingPermissions = result.final.pendingPermissions.filter(
          (request) => !resolvedBeforeInitial.has(request.id),
        );
        if (pendingPermissions.length)
          push({ ...result, final: { ...result.final, pendingPermissions } });
      } else if (
        !ended &&
        result.final?.status !== "running" &&
        result.final?.status !== "initializing"
      )
        push({ ...result, initial: true });
      resolvedBeforeInitial.clear();
    },
    push,
    resolved(id: string) {
      if (initialPending) resolvedBeforeInitial.add(id);
      delivered.delete(id);
      permissions.delete(id);
    },
    fail(error: unknown) {
      failure = error;
      wake?.();
    },
    async next(): Promise<FinishObservationResult> {
      while (true) {
        signal.throwIfAborted();
        const first = permissions.entries().next().value;
        if (first) {
          for (const request of first[1].final?.pendingPermissions ?? []) {
            delivered.add(request.id);
            permissions.delete(request.id);
          }
          return first[1];
        }
        const terminal = terminals.shift();
        if (terminal) return terminal;
        if (workChange) {
          const result = workChange;
          workChange = undefined;
          return result;
        }
        if (failure) throw failure;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    },
    dispose() {
      signal.removeEventListener("abort", abort);
    },
  };
}
