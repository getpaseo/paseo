import type { PasswordRemoval } from "@/devices/daemon-password-form-model";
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
  | { status: "failed"; message: string };

export async function runFromSheet(
  exclusive: Exclusive,
  change: () => Promise<unknown>,
): Promise<SheetOutcome> {
  try {
    const run = await exclusive(change);
    return run.status === "busy" ? run : { status: "done" };
  } catch (error) {
    return { status: "failed", message: messageOf(error) };
  }
}

/**
 * Disabling access control takes the daemon password with it, as one change. A removed password is
 * forgotten even when disabling then fails. A failure throws to the password form, which knows the
 * daemon's password errors.
 */
export async function removePasswordAndDisable(
  exclusive: Exclusive,
  password: PasswordRemoval,
  disable: () => Promise<unknown>,
): Promise<"done" | "busy"> {
  const run = await exclusive(async () => {
    await password.remove();
    try {
      await disable();
    } finally {
      await password.forget();
    }
  });
  return run.status;
}
