import { useLayoutEffect } from "react";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useComposerKeyboardScope } from "@/composer/keyboard-scope";
import { dictationStore, type DictationTarget } from "@/dictation";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useSettingsCoversWorkspace } from "@/navigation/settings-presentation/covers-workspace";
import { useEnclosingPaneFocus } from "@/panels/pane-context";

/**
 * Takes the transcripts of what is dictated to this composer, and says whether the composer is in
 * front of the user: it stays mounted in a hidden tab, in a workspace the user left and beneath
 * desktop Settings. It renders nothing so that hiding a composer does not render the composer.
 */
export function DictationRecipient({
  target,
  takesText,
  onTranscript,
}: {
  target: DictationTarget;
  /** False while the composer shows read-only content in place of the target's input. */
  takesText: boolean;
  onTranscript: (text: string, options: { autoSend: boolean }) => void;
}): null {
  const { isPaneFocused } = useComposerKeyboardScope();
  const isPanelActive = useRetainedPanelActive();
  const isCoveredBySettings = useSettingsCoversWorkspace();
  // A split shows several composers and only one has pane focus.
  const isSurfaceShown = useEnclosingPaneFocus()?.isWorkspaceFocused ?? isPaneFocused;
  const isOnScreen = isPanelActive && !isCoveredBySettings && isSurfaceShown;
  const receiveTranscript = useStableEvent(onTranscript);
  useLayoutEffect(
    () =>
      takesText
        ? dictationStore.attachComposer(target, { isOnScreen, receiveTranscript })
        : undefined,
    [isOnScreen, receiveTranscript, takesText, target],
  );
  return null;
}
