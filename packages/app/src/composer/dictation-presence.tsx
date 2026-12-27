import { useLayoutEffect } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { dictationStore } from "@/dictation";
import { useSettingsCoversWorkspace } from "@/navigation/settings-presentation/covers-workspace";
import { useEnclosingPaneFocus } from "@/panels/pane-context";

/**
 * Tells the dictation store while this composer is in front of the user. A composer stays mounted
 * in a hidden tab, in a workspace the user left and beneath desktop Settings.
 */
export function ComposerDictationPresence({
  targetKey,
  isPaneFocused,
}: {
  targetKey: string;
  isPaneFocused: boolean;
}): null {
  const isPanelActive = useRetainedPanelActive();
  const isCoveredBySettings = useSettingsCoversWorkspace();
  // A split shows several composers and only one has pane focus.
  const isSurfaceShown = useEnclosingPaneFocus()?.isWorkspaceFocused ?? isPaneFocused;
  const isOnScreen = isPanelActive && !isCoveredBySettings && isSurfaceShown;
  useLayoutEffect(
    () => (isOnScreen ? dictationStore.showComposer(targetKey) : undefined),
    [isOnScreen, targetKey],
  );
  return null;
}
