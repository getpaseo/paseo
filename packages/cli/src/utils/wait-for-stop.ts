import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { CommandError } from "../output/index.js";

export interface WaitForStopOptions {
  signal?: AbortSignal;
  client?: Pick<DaemonClient, "subscribeConnectionStatus">;
}

export interface StopWatcher {
  stopped: Promise<void>;
  dispose: () => void;
  isSettled: () => boolean;
}

/** Build a plain CommandError for terminal daemon disconnection (no Error subclass leakage). */
export function createDaemonConnectionLostError(): CommandError {
  return {
    code: "DAEMON_CONNECTION_LOST",
    message: "Lost connection to the daemon.",
    details: "Check that the daemon is running and run the command again.",
  };
}

/** Check whether an error represents a lost daemon connection. */
export function isDaemonConnectionLostError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "DAEMON_CONNECTION_LOST"
  );
}

/** Rethrow disconnect errors as plain CommandError and pass existing CommandErrors through. */
export function rethrowCommandOrDisconnectError(error: unknown): void {
  if (isDaemonConnectionLostError(error)) {
    throw createDaemonConnectionLostError();
  }
  if (error && typeof error === "object" && "code" in error) {
    throw error;
  }
}

/**
 * Race subscription readiness against stop/disconnect, normalizing any
 * DAEMON_CONNECTION_LOST rejection into a plain CommandError.
 */
export async function awaitSubscriptionReadyOrStop(
  ready: Promise<void>,
  stopped: Promise<void>,
): Promise<boolean> {
  const result = await Promise.race([
    ready.then(
      () => true,
      (error: unknown) => {
        if (isDaemonConnectionLostError(error)) {
          throw createDaemonConnectionLostError();
        }
        throw error;
      },
    ),
    stopped,
  ]);
  return result === true;
}

// Commands that stream until stopped (`paseo agent logs --follow`, `paseo agent
// attach`) stop on Ctrl+C, a termination signal, when the program reading
// their output closes its end (as `| head` does, surfacing as EPIPE on stdout),
// or when the daemon connection terminates without a scheduled reconnect.
export function createStopWatcher(options: WaitForStopOptions = {}): StopWatcher {
  const { signal, client } = options;
  let settled = false;
  let stopFn: () => void = () => {};

  const stopped = new Promise<void>((resolve, reject) => {
    let stopWatchingConnection: (() => void) | undefined;

    const cleanup = () => {
      signal?.removeEventListener("abort", stop);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      process.stdout.off("error", stopOnClosedStdout);
      stopWatchingConnection?.();
      stopWatchingConnection = undefined;
    };

    const stop = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    stopFn = stop;

    const fail = (error: CommandError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const stopOnClosedStdout = (error: NodeJS.ErrnoException) => {
      if (error.code === "EPIPE") {
        stop();
      }
    };

    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    process.stdout.on("error", stopOnClosedStdout);
    signal?.addEventListener("abort", stop, { once: true });

    if (signal?.aborted) {
      stop();
      return;
    }

    if (client) {
      let subscribed = false;
      const unsubscribe = client.subscribeConnectionStatus((state) => {
        if (state.status === "disconnected" && !state.nextRetryAt) {
          if (subscribed) unsubscribe();
          fail(createDaemonConnectionLostError());
        }
      });
      subscribed = true;
      if (settled) {
        unsubscribe();
      } else {
        stopWatchingConnection = unsubscribe;
      }
    }
  });

  // Prevent unhandled rejection warnings if the client is already disconnected before await.
  stopped.catch(() => {});

  return {
    stopped,
    dispose: stopFn,
    isSettled: () => settled,
  };
}

export function waitForStop(options: WaitForStopOptions = {}): Promise<void> {
  return createStopWatcher(options).stopped;
}
