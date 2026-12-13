import { getDisplayPlatform, type KeyboardInputEvent, useKeybindings } from "@/keyboard";
import { useKeyboardShortcuts } from "@/keyboard/use-shortcuts";
import {
  cancelWorkspaceSwitcherIfPending,
  handleWorkspaceSwitcherBlur,
  handleWorkspaceSwitcherKeyUp,
} from "@/workspace-switcher";
import { getWorkspaceIndexJumpModifierKey } from "./workspace-keys";

const SIDEBAR_ACTION_PREFIX = "paseo/sidebar.";

function isEscape(event: KeyboardInputEvent): boolean {
  return event.key === "Escape" || event.code === "Escape";
}

/**
 * Runs the app's keyboard shortcuts with the core actions' key policy: Escape
 * cancels a pending workspace switch, the switcher commits on modifier release,
 * and a sidebar shortcut leaves focus mode.
 */
export function useCoreKeyboardShortcuts(input: {
  enabled: boolean;
  isMobile: boolean;
  isWorkspaceFocusModeEnabled: boolean;
  exitFocusMode: () => void;
}): void {
  const bindings = useKeybindings();
  useKeyboardShortcuts({
    enabled: input.enabled,
    isMobile: input.isMobile,
    // Only the modifier that performs the workspace-index jump on this runtime
    // reveals the sidebar number badges. `null` when the user unassigned or
    // rebound the jump, so the badges never appear.
    badgeModifierKey: getWorkspaceIndexJumpModifierKey(getDisplayPlatform(), bindings),
    claimKeyDown: (event) => isEscape(event) && cancelWorkspaceSwitcherIfPending(),
    keyUp: handleWorkspaceSwitcherKeyUp,
    blur: handleWorkspaceSwitcherBlur,
    handled: (result) => {
      if (
        input.isWorkspaceFocusModeEnabled &&
        result.binding?.actionId.startsWith(SIDEBAR_ACTION_PREFIX)
      ) {
        input.exitFocusMode();
      }
    },
  });
}
