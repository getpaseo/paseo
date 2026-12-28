import { validateOpenCodeResponse } from "./http-response.js";

const noop = () => undefined;

function isNullBodyStatus(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

function trackResponseBody(response: Response, finish: () => void): Response {
  const body = response.body;
  if (!body || isNullBodyStatus(response.status)) {
    finish();
    return response;
  }
  const reader = body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason).catch(noop);
    },
  });
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Tracks in-flight requests for a server generation with a fresh per-request AbortController.
 * Avoids passing a long-lived AbortSignal to Node 22 fetch() (undici keeps abort listeners until
 * major GC) and avoids AbortSignal.any() (Node 22 retains dependant signals until source abort).
 */
export class AbortGroup {
  private aborted = false;
  private reason: unknown;
  private readonly entries = new Set<(reason: unknown) => void>();

  get isAborted(): boolean {
    return this.aborted;
  }

  abort(reason?: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason;
    const active = [...this.entries];
    this.entries.clear();
    for (const cancel of active) cancel(reason);
  }

  private begin(callerSignal?: AbortSignal): { signal: AbortSignal; finish: () => void } {
    const controller = new AbortController();
    if (this.aborted) {
      controller.abort(this.reason);
      return { signal: controller.signal, finish: noop };
    }
    if (callerSignal?.aborted) {
      controller.abort(callerSignal.reason);
      return { signal: controller.signal, finish: noop };
    }
    let done = false;
    const onCallerAbort = () => {
      finish();
      controller.abort(callerSignal?.reason);
    };
    const onGroupAbort = (reason: unknown) => {
      finish();
      controller.abort(reason);
    };
    const finish = () => {
      if (done) return;
      done = true;
      this.entries.delete(onGroupAbort);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    };
    this.entries.add(onGroupAbort);
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    return { signal: controller.signal, finish };
  }

  createFetch(options?: {
    onFetchError?: (error: unknown) => void;
  }): (request: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
    return async (request, init) => {
      const { signal, finish } = this.begin(init?.signal ?? undefined);
      let response: Response;
      try {
        response = await fetch(request, { ...init, signal });
      } catch (error) {
        finish();
        options?.onFetchError?.(error);
        throw error;
      }
      try {
        const validated = await validateOpenCodeResponse(request, response);
        return trackResponseBody(validated, finish);
      } catch (error) {
        finish();
        await response.body?.cancel().catch(noop);
        throw error;
      }
    };
  }
}

export interface LinkedAbort {
  readonly signal: AbortSignal;
  readonly timedOut: () => boolean;
  readonly abort: (reason?: unknown) => void;
  readonly dispose: () => void;
}

/**
 * Combines parent AbortSignals and an optional timeout without AbortSignal.any(),
 * removing every listener and timer deterministically on dispose().
 */
export function createLinkedAbort(
  signals: readonly (AbortSignal | undefined)[],
  timeoutMs?: number,
): LinkedAbort {
  const controller = new AbortController();
  let didTimeout = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cleanups: Array<() => void> = [];

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const cleanup of cleanups) cleanup();
    cleanups.length = 0;
  };

  for (const parent of signals) {
    if (parent?.aborted) {
      controller.abort(parent.reason);
      return {
        signal: controller.signal,
        timedOut: () => false,
        abort: noop,
        dispose: noop,
      };
    }
  }

  for (const parent of signals) {
    if (!parent) continue;
    const onAbort = () => {
      dispose();
      controller.abort(parent.reason);
    };
    parent.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => parent.removeEventListener("abort", onAbort));
  }

  if (timeoutMs !== undefined) {
    timer = setTimeout(
      () => {
        didTimeout = true;
        dispose();
        controller.abort(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        );
      },
      Math.max(0, timeoutMs),
    );
    timer.unref();
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    abort: (reason?: unknown) => {
      dispose();
      controller.abort(reason);
    },
    dispose,
  };
}
