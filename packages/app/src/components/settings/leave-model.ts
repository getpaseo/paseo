import type { RouteLeaveGuard } from "@/navigation/route-leave-guard";

/** What an item page says about the edits that leaving it would lose. */
export interface SettingsUnsavedChanges {
  isDirty: boolean;
  /** The question asked before the edits are lost. */
  title: string;
  message: string;
  confirmLabel: string;
}

export interface SettingsLeave {
  /**
   * Runs `leave`, a navigation away from the page, first asking the page's question when it has
   * unsaved edits.
   */
  confirmLeave: (leave: () => void) => void;
  /**
   * The same question before an `action` that replaces the draft without navigating, such as
   * opening a copy. If the action fails, the edits are still there and leaving still asks.
   */
  confirmAction: (action: () => void) => void;
}

/** One open item page, for leaving once its own Save or Remove has succeeded. */
export interface SettingsPage {
  /**
   * Runs `leave` once, without asking: the page's edits are saved, or have nothing left to be saved
   * to. It runs while the page's screen is in front with no question open, so it waits for the user
   * to come back or to answer Cancel. Discard takes them where they were going instead.
   */
  leaveAfterOwnAction: (leave: () => void) => void;
  /** The page is gone, and so is anything it was waiting to do. */
  close: () => void;
}

export interface LeaveModel extends SettingsLeave {
  /** What the open page says now, or null once it is gone. */
  declare: (changes: SettingsUnsavedChanges | null) => void;
  /** Whether the open page has edits, and a way to hear when that changes. */
  isDirty: () => boolean;
  subscribe: (listener: () => void) => () => void;
  /** The navigator asks to remove the page's route; `replay` lets the removal happen. */
  removalRequested: (replay: () => void) => void;
  /** Answers browser Back and Forward while the page is in front. */
  browserBack: RouteLeaveGuard;
  /** The page's screen is in front, at first or again. */
  cameToFront: () => void;
  /** Another screen came in front of the page's screen. */
  leftFront: () => void;
  openPage: () => SettingsPage;
}

/** How long an approved leave that removes nothing keeps browser and native Back from asking. */
const APPROVAL_BACKSTOP_MS = 2_000;

/**
 * One Settings screen's open question, the answer to it, and a page waiting to leave after its own
 * action.
 *
 * A "yes, discard" is an approval that waits for the navigation it was given to. Expo Router queues
 * `router.push`, `replace` and `back` and dispatches them after a later render, which may be many
 * tasks away, so the approval ends on what happens to the page: the navigator asks to remove it, it
 * becomes clean or goes away, or it leaves the front. The timer is only for a leave that does none
 * of these.
 */
export function createLeaveModel(
  confirm: (question: Omit<SettingsUnsavedChanges, "isDirty">) => Promise<boolean>,
): LeaveModel {
  let changes: SettingsUnsavedChanges | null = null;
  let isAsking = false;
  /** Browser Back was canceled, and the history entry it left is still being restored. */
  let isRestoringHistory = false;
  let isApproved = false;
  let isInFront = false;
  let ownLeave: { page: SettingsPage; leave: () => void } | null = null;
  let backstop: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  const isDirty = () => Boolean(changes?.isDirty);
  // A page waiting to leave has already saved or removed what it was editing.
  const wouldLoseEdits = () => isDirty() && !isApproved && !ownLeave;

  const endApproval = () => {
    clearTimeout(backstop);
    isApproved = false;
  };
  const approve = () => {
    endApproval();
    isApproved = true;
    backstop = setTimeout(endApproval, APPROVAL_BACKSTOP_MS);
  };

  /** Resolves true when the user discards. While one question is open, another resolves false. */
  const ask = async (): Promise<boolean> => {
    if (!changes || isAsking) return false;
    isAsking = true;
    try {
      const { title, message, confirmLabel } = changes;
      return await confirm({ title, message, confirmLabel });
    } finally {
      isAsking = false;
    }
  };

  const leaveApproved = (leave: () => void) => {
    approve();
    leave();
  };
  const runOwnLeave = () => {
    if (!ownLeave || !isInFront || isAsking || isRestoringHistory) return;
    const { leave } = ownLeave;
    ownLeave = null;
    leaveApproved(leave);
  };

  const confirmAction = (action: () => void) => {
    if (isAsking) return;
    if (!wouldLoseEdits()) {
      action();
      return;
    }
    void ask().then((discard) => {
      if (discard) action();
      else runOwnLeave();
      return discard;
    });
  };

  const openPage = (): SettingsPage => {
    let isGone = false;
    const page: SettingsPage = {
      leaveAfterOwnAction: (leave) => {
        if (isGone) return;
        ownLeave = { page, leave };
        runOwnLeave();
      },
      close: () => {
        isGone = true;
        if (ownLeave?.page === page) ownLeave = null;
      },
    };
    return page;
  };

  return {
    confirmAction,
    openPage,
    confirmLeave: (leave) => confirmAction(() => leaveApproved(leave)),
    declare: (next) => {
      const wasDirty = isDirty();
      changes = next;
      if (isDirty() === wasDirty) return;
      endApproval();
      for (const listener of listeners) listener();
    },
    isDirty,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    removalRequested: (replay) =>
      confirmAction(() => {
        endApproval();
        replay();
      }),
    browserBack: {
      isDirty: wouldLoseEdits,
      confirmDiscard: async () => {
        const discard = await ask();
        // The traversal is replayed as soon as this resolves, and removes the route.
        if (discard) approve();
        // Unlike the other questions, this Cancel is over only once history is back.
        else isRestoringHistory = true;
        return discard;
      },
      onStayed: () => {
        isRestoringHistory = false;
        runOwnLeave();
      },
    },
    cameToFront: () => {
      isInFront = true;
      runOwnLeave();
    },
    leftFront: () => {
      isInFront = false;
      endApproval();
    },
  };
}
