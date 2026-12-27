import type { ComponentType } from "react";
import { DensityIcon } from "@/components/ui/density-icon";
import type { HostSectionSlug, SettingsSectionSlug } from "@/utils/host-routes";

export interface SettingsNavigationIconProps {
  section: SettingsSectionSlug | HostSectionSlug;
  icon: ComponentType<{ size: number; color: string }>;
  selected: boolean;
}

export function SettingsNavigationIcon({ icon, selected }: SettingsNavigationIconProps) {
  return <DensityIcon icon={icon} size="md" color={selected ? "foreground" : "foregroundMuted"} />;
}
