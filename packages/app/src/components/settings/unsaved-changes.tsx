import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { useFocusEffect, useNavigation, usePreventRemove } from "expo-router/react-navigation";
import { useTranslation } from "react-i18next";
import { registerRouteLeaveGuard } from "@/navigation/route-leave-guard";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  createLeaveModel,
  type LeaveModel,
  type SettingsLeave,
  type SettingsPage,
  type SettingsUnsavedChanges,
} from "./leave-model";

export type { SettingsLeave, SettingsUnsavedChanges };

const LeaveModelContext = createContext<LeaveModel | null>(null);

function useLeaveModel(): LeaveModel {
  const model = useContext(LeaveModelContext);
  if (!model) throw new Error("This needs a SettingsLeaveGuard above it");
  return model;
}

/**
 * Wraps a Settings screen and owns every way out of its open item page: the leaves started inside
 * Settings, the navigator removing the route (native Back, swipe back) and browser Back. A page
 * declares its unsaved edits and keeps them; leaving unmounts it.
 */
export function SettingsLeaveGuard({ children }: { children: ReactNode }): ReactElement {
  const { i18n } = useTranslation();
  const navigation = useNavigation();
  const [model] = useState(() =>
    createLeaveModel((question) =>
      confirmDialog({
        ...question,
        cancelLabel: i18n.t("common.actions.cancel"),
        destructive: true,
      }),
    ),
  );
  const isDirty = useSyncExternalStore(model.subscribe, model.isDirty, model.isDirty);

  // A native stack refuses the swipe itself while this is on, ahead of the question.
  usePreventRemove(isDirty, ({ data }) => {
    // The action remembers this route allowed it, so it is not asked about again.
    model.removalRequested(() => navigation.dispatch(data.action));
  });

  // Screens stay mounted under the ones pushed over them; browser Back asks the one in front.
  useFocusEffect(
    useCallback(() => {
      const unregister = registerRouteLeaveGuard(model.browserBack);
      model.cameToFront();
      return () => {
        unregister();
        model.leftFront();
      };
    }, [model]),
  );

  return <LeaveModelContext.Provider value={model}>{children}</LeaveModelContext.Provider>;
}

/** For whatever leaves or replaces the open page: the screen's own navigation and page actions. */
export function useSettingsLeave(): SettingsLeave {
  return useLeaveModel();
}

/**
 * For a page that leaves once its own Save or Remove has succeeded. Call the result with the page's
 * way back, however late the action finishes: the module decides when it runs, and drops it once
 * the page is gone.
 */
export function useLeaveAfterOwnAction(): SettingsPage["leaveAfterOwnAction"] {
  const { openPage } = useLeaveModel();
  const page = useRef<SettingsPage | null>(null);
  useLayoutEffect(() => {
    const opened = openPage();
    page.current = opened;
    return opened.close;
  }, [openPage]);
  return useCallback((leave: () => void) => page.current?.leaveAfterOwnAction(leave), []);
}

/** An item page declares its unsaved edits to the Settings screen around it. */
export function useSettingsUnsavedChanges(changes: SettingsUnsavedChanges): void {
  const { declare } = useLeaveModel();
  const { isDirty, title, message, confirmLabel } = changes;
  useLayoutEffect(() => {
    declare({ isDirty, title, message, confirmLabel });
  }, [confirmLabel, declare, isDirty, message, title]);
  useLayoutEffect(() => () => declare(null), [declare]);
}
