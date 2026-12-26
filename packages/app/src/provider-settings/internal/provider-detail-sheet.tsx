import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { confirmDialog } from "@/utils/confirm-dialog";
import { ProviderDetail, useProviderDetail } from "./provider-detail";
import { ProviderGlyph } from "./provider-glyph";
import {
  ProviderHeaderActions,
  ProviderHeaderRename,
  ProviderHeaderStatus,
} from "./provider-header";
import { DETAIL_SHEET_FRAME, type ProviderSheetFrame } from "./sheet-frame";

/** A provider's detail as a sheet, for surfaces with no Settings route to push. */
export function ProviderDetailSheet({
  serverId,
  provider,
  visible,
  onClose,
  onOpenProvider,
  frame = DETAIL_SHEET_FRAME,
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
  const [settingsDirty, setSettingsDirty] = useState(false);
  const askingRef = useRef(false);

  const confirmDiscard = useCallback(
    (action: () => void) => {
      if (!settingsDirty) return action();
      if (askingRef.current) return;
      askingRef.current = true;
      void confirmDialog({
        title: t("settings.providers.instance.discardTitle"),
        message: t("settings.providers.instance.discardMessage"),
        confirmLabel: t("settings.providers.instance.discardConfirm"),
        cancelLabel: t("common.actions.cancel"),
        destructive: true,
      })
        .then((discard) => void (discard && action()))
        .finally(() => void (askingRef.current = false));
    },
    [settingsDirty, t],
  );

  const guardedClose = useCallback(() => confirmDiscard(onClose), [confirmDiscard, onClose]);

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
          confirmDuplicate={confirmDiscard}
        />
      ) : undefined,
      back: frame.returns
        ? {
            onPress: guardedClose,
            accessibilityLabel: t("settings.providers.detail.backToProviders"),
          }
        : undefined,
    }),
    [
      confirmDiscard,
      detail,
      entry,
      frame.returns,
      guardedClose,
      label,
      onOpenProvider,
      provider,
      serverId,
      t,
    ],
  );
  return (
    <AdaptiveModalSheet
      header={header}
      showCloseButton={!frame.returns}
      visible={visible}
      onClose={guardedClose}
      preventAutoDismiss={settingsDirty}
      snapPoints={frame.snapPoints}
      desktopMaxWidth={frame.desktopMaxWidth}
      desktopHeight={frame.desktopHeight}
      testID="provider-settings-sheet"
    >
      <ProviderDetail
        serverId={serverId}
        detail={detail}
        onSettingsDirtyChange={setSettingsDirty}
      />
    </AdaptiveModalSheet>
  );
}
