import type { ChatFindProps } from "./types";

type Bindings = Pick<ChatFindProps, "viewportRef" | "revealLoadedMessage" | "visibleMessageIds">;

interface RevealInput<T> {
  messageId: string;
  signal: AbortSignal;
  getBindings(): Bindings;
  nextFrame(callback: () => void): void;
  now(): number;
  /** Whether to try before the first frame. */
  immediately: boolean;
  /** Puts the match on screen, or returns null to be asked again on the next frame. */
  attempt(bindings: Bindings): T | null;
}

/**
 * Opens a message's folded turn, then tries once per frame until its match is on screen. Gives up
 * when the search is cancelled or the message takes too long to draw.
 */
export function revealWhenDrawn<T>({
  messageId,
  signal,
  getBindings,
  nextFrame,
  now,
  immediately,
  attempt,
}: RevealInput<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const deadline = now() + 5000;
    let done = false;
    const finish = () => {
      done = true;
      signal.removeEventListener("abort", cancelled);
    };
    const cancelled = () => {
      finish();
      reject(new Error("Search cancelled"));
    };
    const poll = () => {
      if (done) return;
      if (now() >= deadline) {
        finish();
        reject(new Error("Could not reveal this match; retry"));
        return;
      }
      const bindings = getBindings();
      if (!bindings.visibleMessageIds.has(messageId)) {
        bindings.revealLoadedMessage(messageId);
        nextFrame(poll);
        return;
      }
      const result = attempt(bindings);
      if (result === null) {
        nextFrame(poll);
        return;
      }
      finish();
      resolve(result);
    };
    if (signal.aborted) {
      cancelled();
      return;
    }
    signal.addEventListener("abort", cancelled, { once: true });
    if (immediately) poll();
    else nextFrame(poll);
  });
}

/** The occurrence to land on in a message with `count` of them; a negative one asks for the last. */
export function occurrenceWithin(occurrence: number, count: number): number {
  return occurrence < 0 ? count - 1 : Math.min(occurrence, count - 1);
}
