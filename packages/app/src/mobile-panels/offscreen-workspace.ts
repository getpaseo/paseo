import { useCallback, useSyncExternalStore } from "react";
import { useRouteLocationStore } from "@/navigation/route-location";
import { useRunAfterWorkspaceSwitch } from "./switch-cover";

type Subscribe = (notify: () => void) => () => void;

// Only defer the notification. Opening a surface during a switch still reads the live snapshot.
export function useOffscreenSubscription(subscribe: Subscribe): Subscribe {
  const runAfterSwitch = useRunAfterWorkspaceSwitch();
  return useCallback(
    (notify) => {
      let cancel: (() => void) | undefined;
      const unsubscribe = subscribe(() => {
        cancel?.();
        cancel = runAfterSwitch(notify);
      });
      return () => {
        unsubscribe();
        cancel?.();
      };
    },
    [runAfterSwitch, subscribe],
  );
}

export function useOffscreenWorkspaceSelection() {
  const store = useRouteLocationStore();
  const subscribe = useOffscreenSubscription(store.subscribe);
  const read = useCallback(() => store.getSnapshot().activeWorkspace, [store]);
  return useSyncExternalStore(subscribe, read, read);
}
