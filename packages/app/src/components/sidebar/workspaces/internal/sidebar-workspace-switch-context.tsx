import { createContext, useContext, type ReactNode } from "react";
import {
  useWorkspaceSwitchCommand,
  type WorkspaceSwitchCommand,
} from "@/mobile-panels/switch-cover";

const SidebarWorkspaceSwitchContext = createContext<WorkspaceSwitchCommand | null>(null);

function DefaultSidebarWorkspaceSwitchProvider({ children }: { children: ReactNode }) {
  const command = useWorkspaceSwitchCommand();
  return <SidebarWorkspaceSwitchContext value={command}>{children}</SidebarWorkspaceSwitchContext>;
}

/**
 * Binds the single `openWorkspace(destination)` command at the sidebar boundary.
 * Tests can supply a `value` directly through this provider without mocking module imports.
 */
export function SidebarWorkspaceSwitchProvider({
  value,
  children,
}: {
  value?: WorkspaceSwitchCommand;
  children: ReactNode;
}) {
  const inherited = useContext(SidebarWorkspaceSwitchContext);
  if (value) {
    return <SidebarWorkspaceSwitchContext value={value}>{children}</SidebarWorkspaceSwitchContext>;
  }
  if (inherited) {
    return children;
  }
  return <DefaultSidebarWorkspaceSwitchProvider>{children}</DefaultSidebarWorkspaceSwitchProvider>;
}

export function useSidebarWorkspaceSwitch(): WorkspaceSwitchCommand {
  const command = useContext(SidebarWorkspaceSwitchContext);
  if (!command) {
    throw new Error("useSidebarWorkspaceSwitch must be used inside SidebarWorkspaceSwitchProvider");
  }
  return command;
}
