import type { WaitForFinishResult } from "@getpaseo/client/internal/daemon-client";

export type FinishObservationResult = WaitForFinishResult & {
  reason?: "was canceled" | "host unreachable" | "host removed";
  /** The idle child's background work changed without a turn ending. */
  workChanged?: true;
  /** The child already reported to its caller at the end of this turn with no further tool work. */
  reportedToCaller?: boolean;
  /** The completed turn was started and run solely from finish/status notifications. */
  notificationOnly?: true;
};

/** How long a child's permission request is held back while a plugin may answer it. */
export const PERMISSION_NOTICE_GRACE_MS = 20_000;

/** Coalesces duplicate checkpoints and retains one terminal result while delivery is pending. */
export function createObservationBuffer(
  signal: AbortSignal,
  holdPermissionNotices?: () => boolean,
) {
  const holdUntil = new Map<string, number>();
  const delivered = new Set<string>();
  const permissions = new Map<string, FinishObservationResult>();
  const resolvedBeforeInitial = new Set<string>();
  let initialPending = true;
  let terminal: FinishObservationResult | undefined;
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
      for (const request of result.final?.pendingPermissions ?? []) {
        if (delivered.has(request.id)) continue;
        permissions.set(request.id, result);
        if (!holdUntil.has(request.id))
          holdUntil.set(request.id, Date.now() + PERMISSION_NOTICE_GRACE_MS);
      }
    } else if (!result.workChanged || !terminal || terminal.workChanged) {
      terminal = result;
      if (!result.workChanged) ended = true;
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
        push(result);
      resolvedBeforeInitial.clear();
    },
    push,
    resolved(id: string) {
      if (initialPending) resolvedBeforeInitial.add(id);
      delivered.delete(id);
      permissions.delete(id);
      holdUntil.delete(id);
      wake?.();
    },
    fail(error: unknown) {
      failure = error;
      wake?.();
    },
    async next(): Promise<FinishObservationResult> {
      while (true) {
        signal.throwIfAborted();
        const first = permissions.entries().next().value;
        if (first && holdPermissionNotices?.()) {
          const remaining = (holdUntil.get(first[0]) ?? 0) - Date.now();
          if (remaining > 0) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            await new Promise<void>((resolve) => {
              wake = resolve;
              timer = setTimeout(resolve, remaining);
            });
            clearTimeout(timer);
            wake = undefined;
            continue;
          }
        }
        if (first) {
          for (const request of first[1].final?.pendingPermissions ?? []) {
            delivered.add(request.id);
            permissions.delete(request.id);
            holdUntil.delete(request.id);
          }
          return first[1];
        }
        if (terminal) {
          const result = terminal;
          terminal = undefined;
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
