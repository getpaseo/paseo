import type { InstanceFormModel, InstanceFormState } from "./instance-form-model";
import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsInput, SettingsRow, SettingsSwitch } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { ComboboxItem } from "@/components/ui/combobox";
import { SelectField, type SelectFieldRenderOptionInput } from "@/components/ui/select-field";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { readBaseProviderId } from "./instance";
import { useProviderConfigActions } from "./provider-config";
import { ProviderGlyph } from "./provider-glyph";
import { OVERLAY_SHEET_FRAME, type ProviderSheetFrame } from "./sheet-frame";
import { useInstanceForm } from "./use-instance-form";

export interface InstanceSheetProps {
  serverId: string;
  visible: boolean;
  /** The provider to copy when the sheet opens. The first registered one when absent. */
  initialBaseId?: string;
  onClose: () => void;
  /** The instance is in config and listed; open its detail. */
  onCreated: (providerId: string) => void;
  frame?: ProviderSheetFrame;
}

/** Makes another instance of a registered provider, with its own name, settings and sign-in. */
export function InstanceSheet({
  serverId,
  visible,
  initialBaseId,
  onClose,
  onCreated,
  frame = OVERLAY_SHEET_FRAME,
}: InstanceSheetProps) {
  const { t } = useTranslation();
  const { entries } = useProvidersSnapshot(serverId);
  const { config } = useDaemonConfig(serverId);
  const { addInstance, addingProviderId } = useProviderConfigActions(serverId);
  const bases = useMemo(
    () =>
      config
        ? (entries ?? []).filter(
            (entry) => readBaseProviderId(entry, config.providers) === entry.provider,
          )
        : [],
    [config, entries],
  );
  const baseIds = useMemo(() => bases.map((entry) => entry.provider), [bases]);
  const { opening, form, state, reopen } = useInstanceForm({
    bases: baseIds,
    creating: addingProviderId !== null,
    initialBaseId,
  });
  const { creating, canCreate } = state;
  const close = useCallback(() => {
    reopen();
    onClose();
  }, [onClose, reopen]);
  const handleCreate = useCallback(() => {
    void form.submit(addInstance).then((providerId) => {
      if (providerId !== null) {
        reopen();
        onCreated(providerId);
      }
      return providerId;
    });
  }, [addInstance, form, onCreated, reopen]);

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
  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        <Button style={styles.footerButton} variant="secondary" onPress={close}>
          {t("common.actions.cancel")}
        </Button>
        <Button
          style={styles.footerButton}
          variant="default"
          onPress={handleCreate}
          disabled={!canCreate}
          loading={creating}
          testID="instance-create"
        >
          {t("settings.providers.instance.create")}
        </Button>
      </View>
    ),
    [canCreate, creating, close, handleCreate, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      footer={footer}
      visible={visible}
      onClose={close}
      showCloseButton={!frame.returns}
      desktopMaxWidth={frame.desktopMaxWidth}
      desktopHeight={frame.desktopHeight}
      snapPoints={frame.snapPoints}
      testID="provider-instance-sheet"
    >
      <InstanceFields
        key={opening}
        serverId={serverId}
        bases={bases}
        state={state}
        form={form}
        onSubmit={handleCreate}
      />
    </AdaptiveModalSheet>
  );
}

function BaseOption({
  serverId,
  input,
}: {
  serverId: string;
  input: SelectFieldRenderOptionInput<string>;
}) {
  const { option, selected, active, onPress } = input;
  const icon = useMemo(
    () => <ProviderGlyph serverId={serverId} provider={option.value} />,
    [option.value, serverId],
  );
  return (
    <ComboboxItem
      label={option.label}
      leadingSlot={icon}
      selected={selected}
      active={active}
      onPress={onPress}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flex: 1,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  footerButton: {
    flex: 1,
  },
}));

export function InstanceFields({
  serverId,
  bases,
  state,
  form,
  onSubmit,
}: {
  serverId: string;
  bases: readonly { provider: string; label?: string | null }[];
  state: InstanceFormState;
  form: InstanceFormModel;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  const { baseId, instanceDir } = state;
  const base = bases.find((entry) => entry.provider === baseId);

  const options = useMemo(
    () =>
      bases.map((entry) => ({
        id: entry.provider,
        value: entry.provider,
        label: entry.label ?? entry.provider,
      })),
    [bases],
  );
  const selectedDisplay = useMemo(
    () => (base ? { label: base.label ?? base.provider } : null),
    [base],
  );
  const baseIcon = useMemo(
    () => (base ? <ProviderGlyph serverId={serverId} provider={base.provider} /> : null),
    [base, serverId],
  );
  const renderOption = useCallback(
    (input: SelectFieldRenderOptionInput<string>) => (
      <BaseOption serverId={serverId} input={input} />
    ),
    [serverId],
  );

  return (
    <SettingsCard>
      <SettingsRow label={t("settings.providers.instance.base")}>
        <SelectField
          field={false}
          label={t("settings.providers.instance.base")}
          value={baseId}
          selectedDisplay={selectedDisplay}
          options={options}
          onChange={form.setBase}
          placeholder={t("settings.providers.loading")}
          emptyText={t("providerCatalog.noProviders")}
          triggerLeading={baseIcon}
          renderOption={renderOption}
          searchable={false}
        />
      </SettingsRow>
      <SettingsInput
        label={t("settings.providers.instance.name")}
        placeholder={
          selectedDisplay
            ? t("settings.providers.instance.namePlaceholder", { baseLabel: selectedDisplay.label })
            : undefined
        }
        initialValue=""
        onChangeText={form.setName}
        onSubmitEditing={onSubmit}
      />
      <SettingsSwitch
        label={t("settings.providers.instance.separateFolder")}
        hint={t("settings.providers.instance.separateFolderHint")}
        value={instanceDir}
        onValueChange={form.setInstanceDir}
      />
    </SettingsCard>
  );
}
