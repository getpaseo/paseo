import { useCallback, type Ref } from "react";
import type { View } from "react-native";
import { useTranslation } from "react-i18next";
import { isHostPageAvailable } from "@/navigation/settings-presentation/settings-place";
import type { HostSectionSlug, SettingsSectionSlug } from "@/utils/host-routes";
import { NavRow } from "./nav-row";
import { APP_PAGE_LABEL_KEYS, HOST_PAGE_LABEL_KEYS, type NavIcon } from "./pages";

interface PageRowProps<Id> {
  page: { id: Id; icon: NavIcon };
  onOpen: (id: Id) => void;
  selected?: boolean;
  frame: "rail" | "tile";
  ref?: Ref<View>;
}

export function AppPageRow({ page, onOpen, ...row }: PageRowProps<SettingsSectionSlug>) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onOpen(page.id), [onOpen, page.id]);
  return (
    <NavRow
      {...row}
      label={t(APP_PAGE_LABEL_KEYS[page.id])}
      icon={page.icon}
      onPress={handlePress}
      testID={`settings-section-${page.id}`}
    />
  );
}

export function HostPageRow({
  page,
  onOpen,
  isOffline,
  ...row
}: PageRowProps<HostSectionSlug> & { isOffline: boolean }) {
  const { t } = useTranslation();
  const handlePress = useCallback(() => onOpen(page.id), [onOpen, page.id]);
  return (
    <NavRow
      {...row}
      disabled={!isHostPageAvailable(page.id, isOffline)}
      label={t(HOST_PAGE_LABEL_KEYS[page.id])}
      icon={page.icon}
      onPress={handlePress}
      testID={`settings-host-section-${page.id}`}
    />
  );
}
