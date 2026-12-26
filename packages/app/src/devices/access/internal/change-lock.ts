import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { messageOf } from "@/utils/message-of";

/** One change to the host's access settings runs at a time; a second one is told, not queued. */
export type Exclusive = <T>(
  work: () => Promise<T>,
) => Promise<{ status: "busy" } | { status: "done"; value: T }>;

export function createChangeLock(): Exclusive {
  let running = false;
  return async (work) => {
    if (running) return { status: "busy" };
    running = true;
    try {
      return { status: "done", value: await work() };
    } finally {
      running = false;
    }
  };
}

/**
 * A change the owner confirms first. Declining ends it without sending anything and frees the lock,
 * so the next change runs.
 */
export async function runConfirmed(
  exclusive: Exclusive,
  confirm: () => Promise<boolean>,
  mutate: () => Promise<void>,
): Promise<void> {
  await exclusive(async () => {
    if (await confirm()) await mutate();
  });
}

/** What a change came to, so the sheet that asked renders it without inferring. */
export type SheetOutcome =
  | { status: "done" }
  | { status: "busy" }
  /** The host may or may not have made the change. */
  | { status: "connection_lost" }
  | { status: "failed"; message: string };

export async function runFromSheet(
  exclusive: Exclusive,
  change: () => Promise<unknown>,
): Promise<SheetOutcome> {
  try {
    const run = await exclusive(change);
    return run.status === "busy" ? run : { status: "done" };
  } catch (error) {
    if (error instanceof DaemonConnectionError && error.code === "DAEMON_CONNECTION_LOST") {
      return { status: "connection_lost" };
    }
    return { status: "failed", message: messageOf(error) };
  }
}
