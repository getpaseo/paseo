import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useNavigation } from "expo-router";
import { useFocusEffect, usePreventRemove } from "expo-router/react-navigation";
import { useTranslation } from "react-i18next";
import { registerRouteLeaveGuard } from "@/navigation/route-leave-guard";
import { confirmDialog } from "@/utils/confirm-dialog";

/** What an item page says about the edits that leaving it would lose. */
export interface SettingsUnsavedChanges {
  /**
   * Read at the moment of leaving. The page must also render again when the answer changes, so a
   * native screen knows before a swipe starts whether it may be dismissed.
   */
  hasUnsavedChanges: () => boolean;
  /** Drops the edits. `hasUnsavedChanges` is false as soon as this returns. */
  discard: () => void;
  title: string;
  message: string;
  confirmLabel: string;
}

/** Runs `leave`, first asking the open page's question when it has unsaved edits. */
export type ConfirmSettingsLeave = (leave: () => void) => void;

export interface SettingsLeaveGuard {
  confirmLeave: ConfirmSettingsLeave;
  /** Whether leaving the open page would lose edits, as of now. */
  hasUnsavedChanges: () => boolean;
  /** Resolves true once nothing unsaved stands in the way. */
  ask: () => Promise<boolean>;
  declare: (page: RefObject<SettingsUnsavedChanges>) => () => void;
  /** Reads the open page's answer again. */
  sync: () => void;
}

const LeaveGuardContext = createContext<SettingsLeaveGuard | null>(null);

export const SettingsLeaveGuardProvider = LeaveGuardContext.Provider;

/**
 * The one place a Settings screen asks before losing edits. The screen sends its own navigation
 * through `confirmLeave`; leaving the route itself (browser Back, swipe-back, hardware Back) asks
 * the same question.
 */
export function useSettingsLeaveGuard(): SettingsLeaveGuard {
  const { t } = useTranslation();
  const navigation = useNavigation();
  const openPageRef = useRef<RefObject<SettingsUnsavedChanges> | null>(null);
  const [preventRemove, setPreventRemove] = useState(false);

  const hasUnsavedChanges = useCallback(
    () => Boolean(openPageRef.current?.current.hasUnsavedChanges()),
    [],
  );

  const sync = useCallback(() => setPreventRemove(hasUnsavedChanges()), [hasUnsavedChanges]);

  const ask = useCallback(async (): Promise<boolean> => {
    const page = openPageRef.current?.current;
    if (!page?.hasUnsavedChanges()) return true;
    const confirmed = await confirmDialog({
      title: page.title,
      message: page.message,
      confirmLabel: page.confirmLabel,
      cancelLabel: t("common.actions.cancel"),
      destructive: true,
    });
    if (confirmed) page.discard();
    return confirmed;
  }, [t]);

  const confirmLeave = useCallback(
    (leave: () => void) => {
      if (!hasUnsavedChanges()) {
        leave();
        return;
      }
      void ask().then((confirmed) => {
        if (confirmed) leave();
        return confirmed;
      });
    },
    [ask, hasUnsavedChanges],
  );

  const declare = useCallback(
    (page: RefObject<SettingsUnsavedChanges>) => {
      openPageRef.current = page;
      sync();
      return () => {
        if (openPageRef.current === page) openPageRef.current = null;
        sync();
      };
    },
    [sync],
  );

  // `usePreventRemove` makes a native stack refuse the swipe itself, ahead of the question.
  usePreventRemove(preventRemove, ({ data }) => {
    confirmLeave(() => navigation.dispatch(data.action));
  });

  return useMemo(
    () => ({ confirmLeave, hasUnsavedChanges, ask, declare, sync }),
    [ask, confirmLeave, declare, hasUnsavedChanges, sync],
  );
}

/**
 * The screen's guard, for something beside the open page, such as a list row whose action replaces
 * that page.
 */
export function useSettingsLeave(): Pick<SettingsLeaveGuard, "confirmLeave" | "hasUnsavedChanges"> {
  const guard = useContext(LeaveGuardContext);
  if (!guard) throw new Error("A settings screen needs SettingsLeaveGuardProvider");
  return guard;
}

/** Declares an item page's unsaved edits to the screen around it. */
export function useSettingsUnsavedChanges(changes: SettingsUnsavedChanges): void {
  const guard = useContext(LeaveGuardContext);
  if (!guard) throw new Error("A settings item page needs SettingsLeaveGuardProvider");
  const latest = useRef(changes);
  useLayoutEffect(() => {
    latest.current = changes;
  });
  useEffect(() => guard.declare(latest), [guard]);
  useEffect(() => guard.sync());
  // Screens stay mounted under the ones pushed over them; browser Back asks the one in front.
  useFocusEffect(
    useCallback(
      () =>
        registerRouteLeaveGuard({
          isDirty: () => latest.current.hasUnsavedChanges(),
          confirmDiscard: guard.ask,
        }),
      [guard],
    ),
  );
}
