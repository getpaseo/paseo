import { useCallback, useRef, useState } from "react";

/**
 * One opening of a sheet that stays mounted while closed, for its exit animation. `reset` clears
 * the draft, and `session` keys the fields that hold their own text.
 */
export function useSheetSession({ onClose, reset }: { onClose: () => void; reset: () => void }) {
  const [session, setSession] = useState(0);
  // Read when work finishes, to tell whether the opening that started it is still on screen.
  const current = useRef(0);
  const end = useCallback(() => {
    reset();
    current.current += 1;
    setSession(current.current);
  }, [reset]);
  const close = useCallback(() => {
    end();
    onClose();
  }, [end, onClose]);
  /** Calls `then` once `work` succeeds, unless the user closed the sheet before it did. */
  const finish = useCallback(
    (work: Promise<boolean>, then: () => void) => {
      const startedIn = current.current;
      void work.then((done) => {
        if (done && current.current === startedIn) {
          end();
          then();
        }
        return done;
      });
    },
    [end],
  );
  return { session, close, finish };
}
