import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";
import { toErrorMessage } from "@/utils/error-messages";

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
  /** The host changed nothing: the sheet has to show whom the change disconnects first. */
  | { status: "confirmation_required" }
  /** The host may or may not have made the change. */
  | { status: "connection_lost" }
  | { status: "failed"; message: string };

export async function runFromSheet<Answer>(
  exclusive: Exclusive,
  change: () => Promise<Answer>,
  /** Reads a host's answer that is not simply "done". */
  outcomeOf: (answer: Answer) => SheetOutcome = () => ({ status: "done" }),
): Promise<SheetOutcome> {
  try {
    const run = await exclusive(change);
    return run.status === "busy" ? run : outcomeOf(run.value);
  } catch (error) {
    if (isDaemonConnectionLostError(error)) {
      return { status: "connection_lost" };
    }
    return { status: "failed", message: toErrorMessage(error) };
  }
}
