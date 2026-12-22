import type { ReactNode } from "react";
import { selectPresentedMobilePanel, usePanelStore } from "@/stores/panel-store";
import { WindowLayoutActions } from "@/window-layout";

// Panel changes only affect the portaled controls. Keep their subscription below the
// workspace and header so opening a sidebar does not render the chat or rebuild its actions.
export function WorkspaceWindowActions({
  isFocused,
  isCompact,
  children,
}: {
  isFocused: boolean;
  isCompact: boolean;
  children: ReactNode;
}) {
  const active = usePanelStore(
    (state) => isFocused && (!isCompact || selectPresentedMobilePanel(state) === "agent"),
  );
  return <WindowLayoutActions active={active}>{children}</WindowLayoutActions>;
}
