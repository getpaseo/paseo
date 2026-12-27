import type { ReactElement } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { ICON_SIZE } from "@/styles/theme";

export function menuSymbol(name: IconName, _fallback: ReactElement) {
  return <Icon name={name} size={ICON_SIZE.lg} tone="foreground" />;
}
