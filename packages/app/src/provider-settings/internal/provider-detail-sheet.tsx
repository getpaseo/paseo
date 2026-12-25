import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { ProviderDetail, useProviderDetail } from "./provider-detail";
import { ProviderGlyph } from "./provider-glyph";
import {
  ProviderHeaderActions,
  ProviderHeaderRename,
  ProviderHeaderStatus,
} from "./provider-header";
import { OVERLAY_SHEET_FRAME, type ProviderSheetFrame } from "./sheet-frame";

/** A provider's detail as a sheet, for surfaces with no Settings route to push. */
export function ProviderDetailSheet({
  serverId,
  provider,
  visible,
  onClose,
  onOpenProvider,
  frame = OVERLAY_SHEET_FRAME,
}: {
  serverId: string;
  provider: string;
  visible: boolean;
  onClose: () => void;
  onOpenProvider: (providerId: string) => void;
  frame?: ProviderSheetFrame;
}) {
  const { t } = useTranslation();
  const detail = useProviderDetail({ serverId, provider, onRemoved: onClose });
  const label = detail.label;
  const entry = detail.presence.kind === "found" ? detail.presence.entry : null;
  const header = useMemo<SheetHeader>(
    () => ({
      title: label,
      titleAccessory: entry ? (
        <ProviderHeaderRename serverId={serverId} detail={detail} entry={entry} />
      ) : undefined,
      leading: <ProviderGlyph serverId={serverId} provider={provider} />,
      subtitle: entry ? (
        <ProviderHeaderStatus serverId={serverId} detail={detail} entry={entry} />
      ) : undefined,
      actions: entry ? (
        <ProviderHeaderActions
          serverId={serverId}
          detail={detail}
          entry={entry}
          frame="sheet"
          onOpenProvider={onOpenProvider}
        />
      ) : undefined,
      back: frame.returns
        ? { onPress: onClose, accessibilityLabel: t("settings.providers.detail.backToProviders") }
        : undefined,
    }),
    [detail, entry, frame.returns, label, onClose, onOpenProvider, provider, serverId, t],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      showCloseButton={!frame.returns}
      visible={visible}
      onClose={onClose}
      snapPoints={frame.snapPoints}
      desktopMaxWidth={frame.desktopMaxWidth}
      desktopHeight={frame.desktopHeight}
      testID="provider-settings-sheet"
    >
      <ProviderDetail serverId={serverId} detail={detail} />
    </AdaptiveModalSheet>
  );
}
