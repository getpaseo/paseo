import { useState } from "react";
import equal from "fast-deep-equal";

/**
 * For a value that is rebuilt more often than it changes: returns the one already held until a
 * different value replaces it, so it can key a memo.
 */
export function useUnchangedValue<T>(next: T, isSame: (a: T, b: T) => boolean = equal): T {
  const [held, setHeld] = useState(() => next);
  if (held !== next && !isSame(held, next)) {
    setHeld(() => next);
    return next;
  }
  return held;
}
