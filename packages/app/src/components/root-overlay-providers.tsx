import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import type { ReactNode } from "react";
import { CommandCenterProvider } from "@/command-center/provider";
import { ToastProvider } from "@/contexts/toast-context";
import { DragProvider } from "@/dnd";

// PortalProvider must stay inside normal app-wide context providers.
// `@gorhom/portal` renders portaled children at the host's location in the
// tree, so any context a portaled sheet might consume (QueryClient, theme,
// auth, settings, ...) must wrap PortalProvider, not be wrapped by it.
// CommandCenterProvider is one: a plugin modal can hold an agent chat, which registers commands.
// BottomSheetModalProvider is the exception: Gorhom modals consume portal
// context and need one shared provider for sibling sheets to stack.
export function RootOverlayProviders({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <CommandCenterProvider>
        <PortalProvider shouldAddRootHost={false}>
          <DragProvider>
            <BottomSheetModalProvider>{children}</BottomSheetModalProvider>
            <PortalHost name="root" />
          </DragProvider>
        </PortalProvider>
      </CommandCenterProvider>
    </ToastProvider>
  );
}
