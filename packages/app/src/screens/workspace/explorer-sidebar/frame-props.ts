import type { ReactNode } from "react";

export interface ExplorerFrameProps {
  children: ReactNode;
  persistenceKey: string;
  isWorkspaceActive: boolean;
  surfaceColor?: string;
}
