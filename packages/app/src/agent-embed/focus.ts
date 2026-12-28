import { useCallback, useContext, useEffect, useSyncExternalStore } from "react";
import { NavigationContext } from "expo-router/react-navigation";
import { useEnclosingPaneFocus } from "@/panels/pane-context";

/**
 * Which embed owns the composer's key handlers (Escape interrupts, send, mode cycling). Embeds
 * follow the workspace's pane rule: the embed the user last pressed or focused owns them until
 * the user presses another embed. A press elsewhere, such as in the plugin's own UI or in a
 * picker the embed opened, leaves the owner as it is.
 */
let focusedEmbedId: string | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setFocusedEmbed(next: string | null): void {
  if (focusedEmbedId === next) return;
  focusedEmbedId = next;
  for (const listener of listeners) listener();
}

/** The embed's key focus, and the claim its root calls on a press or focus move inside it. */
export function useEmbedFocus(embedId: string): { isFocused: boolean; claim: () => void } {
  const read = useCallback(() => focusedEmbedId === embedId, [embedId]);
  const isFocused = useSyncExternalStore(subscribe, read, read);
  const claim = useCallback(() => setFocusedEmbed(embedId), [embedId]);
  useEffect(
    () => () => {
      if (focusedEmbedId === embedId) setFocusedEmbed(null);
    },
    [embedId],
  );
  return { isFocused, claim };
}

/**
 * Whether the surface around the embed is the one the user is on: the pane it sits in, or else
 * the screen. A plugin screen stays mounted under the next one, and its embeds must not keep the
 * keys there. Outside any screen (a modal at the app root) the surface counts as shown.
 */
export function useEmbedSurfaceActive(): boolean {
  const pane = useEnclosingPaneFocus();
  const navigation = useContext(NavigationContext);
  const subscribeToRoute = useCallback(
    (listener: () => void) => {
      if (!navigation) return () => {};
      const removeFocus = navigation.addListener("focus", listener);
      const removeBlur = navigation.addListener("blur", listener);
      return () => {
        removeFocus();
        removeBlur();
      };
    },
    [navigation],
  );
  const readRoute = useCallback(() => navigation?.isFocused() ?? true, [navigation]);
  const isRouteFocused = useSyncExternalStore(subscribeToRoute, readRoute, readRoute);
  return pane ? pane.isInteractive : isRouteFocused;
}
