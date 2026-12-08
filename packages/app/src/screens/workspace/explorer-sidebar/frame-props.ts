import type { ReactNode } from "react";
export interface ExplorerFrameProps {
  children: ReactNode;
  presentation: "overlay" | "dock";
  persistenceKey: string;
  isOpen: boolean;
  isWorkspaceActive: boolean;
  minWidth?: number;
  surfaceColor?: string;
  workspaceFill?: string;
  borderColor?: string;
  gripColor?: string;
}
