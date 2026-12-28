export { CoreActionsProvider, createCoreRegistries } from "./internal/provider";
export type { CoreRegistries } from "./internal/provider";
export { useAppShellActions } from "./internal/app-shell-actions";
export { useCoreKeyboardShortcuts } from "./internal/keyboard-shortcuts";
export { buildShortcutSections } from "./internal/sections";
export { filterShortcutHelpSections } from "./internal/help-search";
export type { ShortcutRow, ShortcutSection, ShortcutSectionInput } from "./internal/sections";
export {
  getWorkspaceSwitcherCycleKey,
  getWorkspaceSwitcherReleaseModifier,
} from "./internal/workspace-keys";
