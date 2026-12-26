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
  /**
   * Runs `leave` without asking, for a page whose Save or Remove just succeeded and that has not
   * rendered as clean yet. Navigation that `leave` starts is not asked about.
   */
  leaveWithoutAsking: (leave: () => void) => void;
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
  /** Another screen came in front of the page's screen. */
  leftFront: () => void;
}

/** How long an approved leave that removes nothing keeps browser and native Back from asking. */
const APPROVAL_BACKSTOP_MS = 2_000;

/**
 * One Settings screen's open question and the answer to it.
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
  let isApproved = false;
  let backstop: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  const isDirty = () => Boolean(changes?.isDirty);
  const wouldLoseEdits = () => isDirty() && !isApproved;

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

  const confirmAction = (action: () => void) => {
    if (isAsking) return;
    if (!wouldLoseEdits()) {
      action();
      return;
    }
    void ask().then((discard) => {
      if (discard) action();
      return discard;
    });
  };
  const leaveWithoutAsking = (leave: () => void) => {
    approve();
    leave();
  };

  return {
    confirmAction,
    leaveWithoutAsking,
    confirmLeave: (leave) => confirmAction(() => leaveWithoutAsking(leave)),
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
        return discard;
      },
    },
    leftFront: endApproval,
  };
}
