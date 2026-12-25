import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsDetailRow } from "@/components/settings";
import { useHostFeature } from "@/runtime/host-features";
import type { AddProviderStep } from "./add-provider-step";
import { useDuplicateStep } from "./duplicate-form";
import { useProviderConfigActions, type ProviderConfigActions } from "./provider-config";
import { useRegistryStep } from "./registry-step";
import { OVERLAY_SHEET_FRAME, type ProviderSheetFrame } from "./sheet-frame";
import { useCreationVisit } from "./use-creation-visit";

export interface AddProviderSheetProps {
  serverId: string;
  visible: boolean;
  /** How many times the sheet has been opened. */
  opening: number;
  onClose: () => void;
  /** The provider is in config and listed; open its detail. */
  onAdded: (providerId: string) => void;
  frame?: ProviderSheetFrame;
}

/** Asks what kind of provider to add, then runs that kind's step. */
export function AddProviderSheet(props: AddProviderSheetProps) {
  // Held outside the openings, so one creation runs at a time across steps and reopenings.
  const actions = useProviderConfigActions(props.serverId);
  if (props.opening === 0) return null;
  return <Opening key={props.opening} {...props} actions={actions} />;
}

function Opening({
  serverId,
  visible,
  onClose,
  onAdded,
  frame = OVERLAY_SHEET_FRAME,
  actions,
}: AddProviderSheetProps & { actions: ProviderConfigActions }) {
  const { t } = useTranslation();
  const instances = useHostFeature(serverId, "providerInstances");
  const { openWhenCreated, leave } = useCreationVisit(onAdded);
  const handleClose = useCallback(() => {
    leave();
    onClose();
  }, [leave, onClose]);
  const registry = useRegistryStep({ serverId, actions, openWhenCreated });
  const duplicate = useDuplicateStep({
    serverId,
    actions,
    openWhenCreated,
    onCancel: handleClose,
  });
  // The first step's rows, in order.
  const steps = instances ? [registry, duplicate] : [registry];
  const [chosen, setChosen] = useState<number | null>(null);
  const step = chosen === null ? undefined : steps[chosen];
  const restart = step?.restart;

  const leaveStep = useCallback(() => {
    leave();
    restart?.();
    setChosen(null);
  }, [leave, restart]);

  const stepTitle = step?.label;
  const stepSearch = step?.search;
  const header = useMemo<SheetHeader>(() => {
    if (stepTitle) {
      return { title: stepTitle, back: { onPress: leaveStep }, search: stepSearch };
    }
    return {
      title: t("settings.providers.addProvider"),
      back: frame.returns
        ? {
            onPress: handleClose,
            accessibilityLabel: t("settings.providers.detail.backToProviders"),
          }
        : undefined,
    };
  }, [frame.returns, handleClose, leaveStep, stepSearch, stepTitle, t]);

  return (
    <AdaptiveModalSheet
      header={header}
      footer={step?.footer}
      visible={visible}
      onClose={handleClose}
      showCloseButton={!frame.returns}
      desktopMaxWidth={frame.desktopMaxWidth}
      desktopHeight={frame.desktopHeight}
      snapPoints={frame.snapPoints}
      testID="add-provider-sheet"
    >
      {step ? (
        step.body
      ) : (
        <SettingsCard testID="add-provider-kinds">
          {steps.map((kind, index) => (
            <KindRow key={kind.label} index={index} kind={kind} onChoose={setChosen} />
          ))}
        </SettingsCard>
      )}
    </AdaptiveModalSheet>
  );
}

function KindRow({
  index,
  kind,
  onChoose,
}: {
  index: number;
  kind: AddProviderStep;
  onChoose: (index: number) => void;
}) {
  const choose = useCallback(() => onChoose(index), [index, onChoose]);
  return (
    <SettingsDetailRow label={kind.label} leading={kind.icon} hint={kind.hint} onPress={choose} />
  );
}
