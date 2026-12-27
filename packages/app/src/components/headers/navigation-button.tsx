import type { ReactElement } from "react";

export interface NavigationButtonProps {
  kind: "menu" | "back";
  label: string;
  onPress: () => void;
  testID: string;
  children: ReactElement;
}

export function NavigationButton({ children }: NavigationButtonProps) {
  return children;
}
