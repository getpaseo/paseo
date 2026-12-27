import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { withUnistyles } from "react-native-unistyles";
import { SettingsDetailHeader } from "@/components/settings";
import {
  useLeaveAfterOwnAction,
  useSettingsLeave,
  useSettingsUnsavedChanges,
} from "@/components/settings/unsaved-changes";
import { useIsCompactFormFactor } from "@/constants/layout";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { ProviderDetail, useProviderDetail } from "./provider-detail";
import { ProviderGlyph } from "./provider-glyph";
import {
  ProviderHeaderActions,
  ProviderHeaderRename,
  ProviderHeaderStatus,
} from "./provider-header";

/**
 * A provider's detail as a Settings page, shaped like a project's. On wide layouts the page is
 * titled "Providers > name" and "Providers" goes back. On compact layouts the screen titles it
 * "Providers" and the page names the provider.
 */
export function ProviderDetailPage(props: ProviderDetailPageProps) {
  // The route stays mounted while it moves between providers.
  return <AccountPage key={`${props.serverId}:${props.provider}`} {...props} />;
}

interface ProviderDetailPageProps {
  serverId: string;
  provider: string;
  onBack: () => void;
  onOpenProvider: (providerId: string) => void;
}

function AccountPage({ serverId, provider, onBack, onOpenProvider }: ProviderDetailPageProps) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const leaveAfterOwnAction = useLeaveAfterOwnAction();
  const { confirmAction } = useSettingsLeave();
  const [settingsDirty, setSettingsDirty] = useState(false);
  useSettingsUnsavedChanges({
    isDirty: settingsDirty,
    title: t("settings.providers.instance.discardTitle"),
    message: t("settings.providers.instance.discardMessage"),
    confirmLabel: t("settings.providers.instance.discardConfirm"),
  });
  const leaveRemoved = useCallback(
    () => leaveAfterOwnAction(onBack),
    [leaveAfterOwnAction, onBack],
  );
  const openDuplicated = useCallback(
    (providerId: string) => leaveAfterOwnAction(() => onOpenProvider(providerId)),
    [leaveAfterOwnAction, onOpenProvider],
  );
  const detail = useProviderDetail({ serverId, provider, onRemoved: leaveRemoved });
  const parent = useMemo(
    () => ({
      label: t("settings.hostSections.providers"),
      accessibilityLabel: t("settings.providers.detail.backToProviders"),
      onPress: onBack,
      testID: "provider-detail-back",
    }),
    [onBack, t],
  );
  const icon = useMemo(
    () => (
      <ThemedProviderGlyph
        serverId={serverId}
        provider={provider}
        uniProps={isCompact ? rowTitleSize : pageTitleSize}
      />
    ),
    [isCompact, provider, serverId],
  );
  const entry = detail.presence.kind === "found" ? detail.presence.entry : null;
  const rename = useMemo(
    () =>
      entry ? (
        <ProviderHeaderRename serverId={serverId} detail={detail} entry={entry} />
      ) : undefined,
    [detail, entry, serverId],
  );
  const status = useMemo(
    () =>
      entry ? (
        <ProviderHeaderStatus serverId={serverId} detail={detail} entry={entry} />
      ) : undefined,
    [detail, entry, serverId],
  );
  const actions = useMemo(
    () =>
      entry ? (
        <ProviderHeaderActions
          serverId={serverId}
          detail={detail}
          entry={entry}
          frame="page"
          onOpenProvider={openDuplicated}
          confirmDuplicate={confirmAction}
        />
      ) : undefined,
    [confirmAction, detail, entry, openDuplicated, serverId],
  );
  return (
    <View testID="provider-detail-page">
      <SettingsDetailHeader
        parent={parent}
        icon={icon}
        title={detail.label}
        titleTestID="provider-detail-title"
        trailing={rename}
        status={status}
        actions={actions}
      />
      <ProviderDetail
        serverId={serverId}
        detail={detail}
        onSettingsDirtyChange={setSettingsDirty}
      />
    </View>
  );
}

// The glyph is as large as the name beside it. The page title scales with the interface size.
const ThemedProviderGlyph = withUnistyles(ProviderGlyph);
const pageTitleSize = (theme: Theme) => ({ size: theme.fontSize["4xl"] });
const rowTitleSize = () => ({ size: ICON_SIZE.md });
