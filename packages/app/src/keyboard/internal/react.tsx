import { createContext, type ReactNode, useContext, useMemo, useSyncExternalStore } from "react";
import type { ShortcutKey } from "@/utils/format-shortcut";
import { getShortcutOs } from "@/utils/shortcut-platform";
import { usesDesktopBindings } from "./conventions";
import {
  type DisplayPlatform,
  displayKeysFor,
  type EffectiveKeybinding,
  type KeybindingRegistry,
} from "./keybinding-registry";

const KeybindingRegistryContext = createContext<KeybindingRegistry | null>(null);

export function KeybindingRegistryProvider({
  keybindings,
  children,
}: {
  keybindings: KeybindingRegistry;
  children: ReactNode;
}) {
  return (
    <KeybindingRegistryContext.Provider value={keybindings}>
      {children}
    </KeybindingRegistryContext.Provider>
  );
}

export function useKeybindingRegistry(): KeybindingRegistry {
  const keybindings = useContext(KeybindingRegistryContext);
  if (!keybindings) {
    throw new Error("Keybinding hooks must be used within KeybindingRegistryProvider");
  }
  return keybindings;
}

/** The effective bindings, with user overrides applied, in resolution order. */
export function useKeybindings(): readonly EffectiveKeybinding[] {
  const keybindings = useKeybindingRegistry();
  return useSyncExternalStore(keybindings.subscribe, keybindings.getBindings);
}

/** The platform the app shows shortcut keys for. */
export function getDisplayPlatform(): DisplayPlatform {
  return { isMac: getShortcutOs() === "mac", usesDesktopBindings };
}

/**
 * The keys a badge shows for `actionId` on this platform, or `null` when it has
 * none. `null` ids are accepted so callers can keep the hook unconditional.
 */
export function useShortcutKeys(actionId: string | null): ShortcutKey[][] | null {
  const bindings = useKeybindings();
  return useMemo(
    () => (actionId === null ? null : displayKeysFor(bindings, actionId, getDisplayPlatform())),
    [actionId, bindings],
  );
}
