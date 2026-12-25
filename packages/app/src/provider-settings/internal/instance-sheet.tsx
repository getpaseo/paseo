import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { useDuplicateForm } from "./duplicate-form";
import { useProviderConfigActions, type ProviderConfigActions } from "./provider-config";
import { OVERLAY_SHEET_FRAME, type ProviderSheetFrame } from "./sheet-frame";
import { useCreationVisit } from "./use-creation-visit";

export interface InstanceSheetProps {
  serverId: string;
  visible: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  /** The provider to copy when the sheet opens. The first registered one when absent. */
  initialBaseId?: string;
  onClose: () => void;
  /** The instance is in config and listed; open its detail. */
  onCreated: (providerId: string) => void;
  frame?: ProviderSheetFrame;
}

/** Duplicates the provider whose menu asked, without first asking what to add. */
export function InstanceSheet(props: InstanceSheetProps) {
  const actions = useProviderConfigActions(props.serverId);
  if (props.opening === 0) return null;
  return <Opening key={props.opening} {...props} actions={actions} />;
}

function Opening({
  serverId,
  visible,
  initialBaseId,
  onClose,
  onCreated,
  frame = OVERLAY_SHEET_FRAME,
  actions,
}: InstanceSheetProps & { actions: ProviderConfigActions }) {
  const { t } = useTranslation();
  const { openWhenCreated, leave } = useCreationVisit(onCreated);
  const close = useCallback(() => {
    leave();
    onClose();
  }, [leave, onClose]);
  const duplicate = useDuplicateForm({
    serverId,
    initialBaseId,
    actions,
    openWhenCreated,
    onCancel: close,
  });

  const header = useMemo<SheetHeader>(
    () => ({
      title: t("settings.providers.instance.duplicateProvider"),
      back: frame.returns
        ? {
            onPress: close,
            accessibilityLabel: t("settings.providers.detail.backToProviders"),
          }
        : undefined,
    }),
    [frame.returns, close, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      footer={duplicate.footer}
      visible={visible}
      onClose={close}
      showCloseButton={!frame.returns}
      desktopMaxWidth={frame.desktopMaxWidth}
      desktopHeight={frame.desktopHeight}
      snapPoints={frame.snapPoints}
      testID="provider-instance-sheet"
    >
      {duplicate.body}
    </AdaptiveModalSheet>
  );
}
