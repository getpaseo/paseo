import type { ReactElement } from "react";

export interface RowActionsProps {
  rowId: string;
  displayLabel: string;
  onDetachPress?: () => void;
  onArchivePress: () => void;
  children: ReactElement;
}

export function RowActions({ children }: RowActionsProps) {
  return children;
}
