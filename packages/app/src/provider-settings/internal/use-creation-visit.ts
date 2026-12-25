import { useCallback, useRef } from "react";

/**
 * Whether the user is still where they asked for a provider. Back, Cancel and closing the sheet
 * leave; a creation that lands after that still adds its provider and opens nothing.
 */
export function useCreationVisit(onCreated: (providerId: string) => void) {
  const visit = useRef(0);
  const leave = useCallback(() => {
    visit.current += 1;
  }, []);
  const openWhenCreated = useCallback(
    (creation: Promise<string | null>) => {
      const startedIn = visit.current;
      void creation.then((providerId) => {
        if (providerId !== null && visit.current === startedIn) onCreated(providerId);
        return providerId;
      });
    },
    [onCreated],
  );
  return { openWhenCreated, leave };
}
