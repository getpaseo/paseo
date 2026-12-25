import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useFocusEffect, useNavigation, usePreventRemove } from "expo-router/react-navigation";
import { useTranslation } from "react-i18next";
import { registerRouteLeaveGuard } from "@/navigation/route-leave-guard";
import { confirmDialog } from "@/utils/confirm-dialog";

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

interface LeaveGuard {
  leave: SettingsLeave;
  declare: (changes: SettingsUnsavedChanges) => () => void;
}

const LeaveGuardContext = createContext<LeaveGuard | null>(null);

/** How long an approved leave that removes nothing keeps browser and native Back from asking. */
const APPROVAL_BACKSTOP_MS = 2_000;

/**
 * One "yes, discard", waiting for the navigation it was given to. Expo Router queues `router.push`,
 * `replace` and `back` and dispatches them after a later render, which may be many tasks away, so
 * the approval ends on what happens to the page: the navigator asks to remove it, it becomes clean
 * or goes away, or it loses focus. The timer is only for a leave that does none of these.
 */
function useLeaveApproval() {
  const backstopRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  return useMemo(() => {
    const withdraw = () => {
      if (backstopRef.current !== null) clearTimeout(backstopRef.current);
      backstopRef.current = null;
    };
    return {
      grant: () => {
        withdraw();
        backstopRef.current = setTimeout(withdraw, APPROVAL_BACKSTOP_MS);
      },
      withdraw,
      isGranted: () => backstopRef.current !== null,
    };
  }, []);
}

function useLeaveGuard(): LeaveGuard {
  const guard = useContext(LeaveGuardContext);
  if (!guard) throw new Error("This needs a SettingsLeaveGuard above it");
  return guard;
}

/**
 * Wraps a Settings screen and owns every way out of its open item page: the leaves started inside
 * Settings, the navigator removing the route (native Back, swipe back) and browser Back. A page
 * declares its unsaved edits and keeps them; leaving unmounts it.
 */
export function SettingsLeaveGuard({ children }: { children: ReactNode }): ReactElement {
  const { t } = useTranslation();
  const navigation = useNavigation();
  const changesRef = useRef<SettingsUnsavedChanges | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const isAskingRef = useRef(false);
  const approval = useLeaveApproval();

  const declare = useCallback((changes: SettingsUnsavedChanges) => {
    changesRef.current = changes;
    setIsDirty(changes.isDirty);
    return () => {
      if (changesRef.current !== changes) return;
      changesRef.current = null;
      setIsDirty(false);
    };
  }, []);

  const wouldLoseEdits = useCallback(
    () => Boolean(changesRef.current?.isDirty) && !approval.isGranted(),
    [approval],
  );

  // The page became clean, became dirty again, or is gone.
  useLayoutEffect(() => approval.withdraw, [approval, isDirty]);

  /** Resolves true when the user discards. While one question is open, another resolves false. */
  const ask = useCallback(async (): Promise<boolean> => {
    const changes = changesRef.current;
    if (!changes || isAskingRef.current) return false;
    isAskingRef.current = true;
    try {
      return await confirmDialog({
        title: changes.title,
        message: changes.message,
        confirmLabel: changes.confirmLabel,
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      });
    } finally {
      isAskingRef.current = false;
    }
  }, [t]);

  const confirmAction = useCallback(
    (action: () => void) => {
      if (isAskingRef.current) return;
      if (!wouldLoseEdits()) {
        action();
        return;
      }
      void ask().then((discard) => {
        if (discard) action();
        return discard;
      });
    },
    [ask, wouldLoseEdits],
  );

  const leaveWithoutAsking = useCallback(
    (leave: () => void) => {
      approval.grant();
      leave();
    },
    [approval],
  );

  const confirmLeave = useCallback(
    (leave: () => void) => confirmAction(() => leaveWithoutAsking(leave)),
    [confirmAction, leaveWithoutAsking],
  );

  // A native stack refuses the swipe itself while this is on, ahead of the question.
  usePreventRemove(isDirty, ({ data }) => {
    confirmLeave(() => {
      approval.withdraw();
      // The action remembers this route allowed it, so it is not asked about again.
      navigation.dispatch(data.action);
    });
  });

  // Screens stay mounted under the ones pushed over them; browser Back asks the one in front.
  useFocusEffect(
    useCallback(() => {
      const unregister = registerRouteLeaveGuard({
        isDirty: wouldLoseEdits,
        confirmDiscard: async () => {
          const discard = await ask();
          // The traversal is replayed as soon as this resolves, and removes the route.
          if (discard) approval.grant();
          return discard;
        },
      });
      return () => {
        unregister();
        approval.withdraw();
      };
    }, [approval, ask, wouldLoseEdits]),
  );

  const guard = useMemo(
    () => ({ leave: { confirmLeave, confirmAction, leaveWithoutAsking }, declare }),
    [confirmAction, confirmLeave, declare, leaveWithoutAsking],
  );

  return <LeaveGuardContext.Provider value={guard}>{children}</LeaveGuardContext.Provider>;
}

/** For whatever leaves or replaces the open page: the screen's own navigation and page actions. */
export function useSettingsLeave(): SettingsLeave {
  return useLeaveGuard().leave;
}

/** An item page declares its unsaved edits to the Settings screen around it. */
export function useSettingsUnsavedChanges(changes: SettingsUnsavedChanges): void {
  const { declare } = useLeaveGuard();
  const { isDirty, title, message, confirmLabel } = changes;
  useLayoutEffect(
    () => declare({ isDirty, title, message, confirmLabel }),
    [confirmLabel, declare, isDirty, message, title],
  );
}
