import type { ReactNode } from "react";

export interface ExplorerFrameProps {
  children: ReactNode;
  persistenceKey: string;
  isWorkspaceActive: boolean;
  surfaceSidebarColor?: string;
  surface0Color?: string;
}
