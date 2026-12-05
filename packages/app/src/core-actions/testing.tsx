import { type ReactNode, useState } from "react";
import { ActionRegistryProvider } from "@/actions";
import { KeybindingRegistryProvider } from "@/keyboard";
import type { ShortcutOverrides } from "@/keyboard/shortcut-override-store";
import { createCoreRegistries, type CoreRegistries } from "./internal/provider";

export interface RecordedDispatch {
  actionId: string;
  index?: number;
}

/**
 * The core registries with a handler on every action that records what ran,
 * for tests that drive real keys through the real binding table.
 */
export function createRecordingCoreRegistries(overrides: ShortcutOverrides = {}): CoreRegistries & {
  ran: RecordedDispatch[];
  /** The action ids that ran, in order. */
  ranIds(): string[];
} {
  const core = createCoreRegistries();
  core.keybindings.setOverrides(overrides);
  const ran: RecordedDispatch[] = [];
  for (const action of core.actions.listActions()) {
    core.actions.registerHandler(action.id, ({ actionId, index }) => {
      ran.push(index === undefined ? { actionId } : { actionId, index });
    });
  }
  return { ...core, ran, ranIds: () => ran.map((entry) => entry.actionId) };
}

/**
 * The app's registries for a component test, without the override storage
 * `CoreActionsProvider` reads. Every menu, dialog and the Command Center needs
 * them to hide the scopes beneath while open.
 */
export function CoreRegistriesProvider({
  registries,
  children,
}: {
  registries?: CoreRegistries;
  children: ReactNode;
}) {
  const [core] = useState(() => registries ?? createCoreRegistries());
  return (
    <ActionRegistryProvider actions={core.actions} scopes={core.scopes}>
      <KeybindingRegistryProvider keybindings={core.keybindings}>
        {children}
      </KeybindingRegistryProvider>
    </ActionRegistryProvider>
  );
}
