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
