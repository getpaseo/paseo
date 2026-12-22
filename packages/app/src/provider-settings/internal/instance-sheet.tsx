import { useCallback, useMemo, useState } from "react";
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
import { createInstanceId, newInstanceConfig, readBaseProviderId } from "./instance";
import { useProviderConfigActions } from "./provider-config";
import { ProviderGlyph } from "./provider-glyph";
import { OVERLAY_SHEET_FRAME, type ProviderSheetFrame } from "./sheet-frame";
import { useSheetSession } from "./sheet-session";

const EMPTY_DRAFT = { pickedBaseId: null as string | null, name: "", instanceDir: true };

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
  const { add, addingProviderId } = useProviderConfigActions(serverId);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const reset = useCallback(() => setDraft(EMPTY_DRAFT), []);
  const { session, close, finish } = useSheetSession({ onClose, reset });
  const setBaseId = useCallback(
    (pickedBaseId: string) => setDraft((current) => ({ ...current, pickedBaseId })),
    [],
  );
  const setName = useCallback((name: string) => setDraft((current) => ({ ...current, name })), []);
  const setInstanceDir = useCallback(
    (instanceDir: boolean) => setDraft((current) => ({ ...current, instanceDir })),
    [],
  );

  const bases = useMemo(
    () =>
      config
        ? (entries ?? []).filter(
            (entry) => readBaseProviderId(entry, config.providers) === entry.provider,
          )
        : [],
    [config, entries],
  );
  const { pickedBaseId, name, instanceDir } = draft;
  const baseId = pickedBaseId ?? initialBaseId ?? bases[0]?.provider ?? null;
  const base = bases.find((entry) => entry.provider === baseId);
  const creating = addingProviderId !== null;
  const canCreate = Boolean(base) && name.trim() !== "" && !creating;

  const handleCreate = useCallback(() => {
    if (!canCreate || !base || !config) return;
    const taken = new Set([
      ...(entries ?? []).map((entry) => entry.provider),
      ...Object.keys(config.providers),
    ]);
    const id = createInstanceId(base.provider, name, taken);
    const added = add(id, () => ({
      providers: { [id]: newInstanceConfig({ baseId: base.provider, name, instanceDir }) },
    }));
    finish(added, () => onCreated(id));
  }, [add, base, canCreate, config, entries, finish, instanceDir, name, onCreated]);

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
      <SettingsCard key={session}>
        <SettingsRow label={t("settings.providers.instance.base")}>
          <SelectField
            field={false}
            label={t("settings.providers.instance.base")}
            value={baseId}
            selectedDisplay={selectedDisplay}
            options={options}
            onChange={setBaseId}
            placeholder={t("settings.providers.loading")}
            emptyText={t("providerCatalog.noProviders")}
            triggerLeading={baseIcon}
            renderOption={renderOption}
            searchable={false}
          />
        </SettingsRow>
        <SettingsInput
          label={t("settings.providers.instance.name")}
          placeholder={t("settings.providers.instance.namePlaceholder")}
          initialValue=""
          onChangeText={setName}
          onSubmitEditing={handleCreate}
        />
        <SettingsSwitch
          label={t("settings.providers.instance.separateFolder")}
          hint={t("settings.providers.instance.separateFolderHint")}
          value={instanceDir}
          onValueChange={setInstanceDir}
        />
      </SettingsCard>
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
