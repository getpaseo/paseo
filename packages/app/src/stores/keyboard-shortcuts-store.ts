import { create } from "zustand";
import type { CommandCenterActiveSublist } from "@/command-center/sublist";
import type { CommandCenterTab } from "@/command-center/tabs";
import type { SidebarShortcutWorkspaceTarget } from "@/utils/sidebar-shortcuts";

const SHORTCUT_BADGE_DELAY_MS = 150;

export interface CommandCenterOpenOptions {
  tab?: CommandCenterTab;
  sublistId?: string;
  /** Archived lists every archived agent of the workspace, not only the latest few. */
  archivedAgentsExpanded?: boolean;
}

interface KeyboardShortcutsState {
  commandCenterOpen: boolean;
  /** The root tab the open command center shows. Every opening starts on the tab it asks for. */
  commandCenterTab: CommandCenterTab;
  /** Active drill-down sub-list, or null at the root view. Cleared on close. */
  commandCenterSublist: CommandCenterActiveSublist | null;
  /** Archived lists every archived agent, not only the latest few. Cleared on close. */
  commandCenterArchivedAgentsExpanded: boolean;
  shortcutsDialogOpen: boolean;
  capturingShortcut: boolean;
  altDown: boolean;
  cmdOrCtrlDown: boolean;
  showShortcutBadges: boolean;
  /** Sidebar-visible workspace targets (up to 9), in top-to-bottom visual order. */
  sidebarShortcutWorkspaceTargets: SidebarShortcutWorkspaceTarget[];

  setCommandCenterOpen: (open: boolean, options?: CommandCenterOpenOptions) => void;
  setCommandCenterTab: (tab: CommandCenterTab) => void;
  /** Opens Command Center on `tab`, or shows `tab` at the root of the open one. */
  showCommandCenterTab: (tab: CommandCenterTab) => void;
  expandCommandCenterArchivedAgents: () => void;
  setCommandCenterSublist: (sublist: CommandCenterActiveSublist | null) => void;
  setShortcutsDialogOpen: (open: boolean) => void;
  setCapturingShortcut: (capturing: boolean) => void;
  setAltDown: (down: boolean) => void;
  setCmdOrCtrlDown: (down: boolean) => void;
  setSidebarShortcutWorkspaceTargets: (targets: SidebarShortcutWorkspaceTarget[]) => void;
  resetModifiers: () => void;
}

let badgeTimer: ReturnType<typeof setTimeout> | null = null;

function updateBadgeTimer(
  set: (partial: Partial<KeyboardShortcutsState>) => void,
  get: () => KeyboardShortcutsState,
) {
  const { altDown, cmdOrCtrlDown } = get();
  const modifierDown = altDown || cmdOrCtrlDown;

  if (badgeTimer) {
    clearTimeout(badgeTimer);
    badgeTimer = null;
  }

  if (modifierDown) {
    badgeTimer = setTimeout(() => {
      set({ showShortcutBadges: true });
    }, SHORTCUT_BADGE_DELAY_MS);
  } else {
    set({ showShortcutBadges: false });
  }
}

export const useKeyboardShortcutsStore = create<KeyboardShortcutsState>((set, get) => ({
  commandCenterOpen: false,
  commandCenterTab: "all",
  commandCenterSublist: null,
  commandCenterArchivedAgentsExpanded: false,
  shortcutsDialogOpen: false,
  capturingShortcut: false,
  altDown: false,
  cmdOrCtrlDown: false,
  showShortcutBadges: false,
  sidebarShortcutWorkspaceTargets: [],

  setCommandCenterOpen: (open, options) =>
    set({
      commandCenterOpen: open,
      commandCenterTab: open ? (options?.tab ?? "all") : "all",
      commandCenterSublist:
        open && options?.sublistId ? { id: options.sublistId, openedDirectly: true } : null,
      commandCenterArchivedAgentsExpanded: open && options?.archivedAgentsExpanded === true,
    }),
  setCommandCenterTab: (tab) => set({ commandCenterTab: tab }),
  showCommandCenterTab: (tab) => {
    if (!get().commandCenterOpen) {
      get().setCommandCenterOpen(true, { tab });
      return;
    }
    set({ commandCenterTab: tab, commandCenterSublist: null });
  },
  expandCommandCenterArchivedAgents: () => set({ commandCenterArchivedAgentsExpanded: true }),
  setCommandCenterSublist: (sublist) => set({ commandCenterSublist: sublist }),
  setShortcutsDialogOpen: (open) => set({ shortcutsDialogOpen: open }),
  setCapturingShortcut: (capturing) => set({ capturingShortcut: capturing }),
  setAltDown: (down) => {
    set({ altDown: down });
    updateBadgeTimer(set, get);
  },
  setCmdOrCtrlDown: (down) => {
    set({ cmdOrCtrlDown: down });
    updateBadgeTimer(set, get);
  },
  setSidebarShortcutWorkspaceTargets: (targets) =>
    set({ sidebarShortcutWorkspaceTargets: targets }),
  resetModifiers: () => {
    set({ altDown: false, cmdOrCtrlDown: false });
    updateBadgeTimer(set, get);
  },
}));
