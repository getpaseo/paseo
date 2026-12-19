import { messageOf } from "./use-daemon-access";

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

/** What turning protection on came to, so the sheet that asked renders it without inferring. */
export type TurnOnOutcome =
  | { status: "done" }
  | { status: "busy" }
  | { status: "failed"; message: string };

export async function turnOnProtection(
  exclusive: Exclusive,
  setProtected: () => Promise<unknown>,
): Promise<TurnOnOutcome> {
  try {
    const run = await exclusive(setProtected);
    return run.status === "busy" ? run : { status: "done" };
  } catch (error) {
    return { status: "failed", message: messageOf(error) };
  }
}
