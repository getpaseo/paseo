import CopyPlus from "lucide-react-native/icons/copy-plus";
import { useCallback, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { SettingsCard, SettingsInput, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { ComboboxItem } from "@/components/ui/combobox";
import { SelectField, type SelectFieldRenderOptionInput } from "@/components/ui/select-field";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import type { AddProviderStep } from "./add-provider-step";
import { readBaseProviderId } from "./instance";
import { useProviderConfigActions } from "./provider-config";
import { ProviderGlyph } from "./provider-glyph";
import { useInstanceForm } from "./use-instance-form";

const ThemedCopyPlus = withUnistyles(CopyPlus);
const foregroundColorMapping = (theme: Theme) => ({ color: theme.colors.foreground });
const duplicateIcon = <ThemedCopyPlus size={ICON_SIZE.md} uniProps={foregroundColorMapping} />;

export interface DuplicateFormInput {
  serverId: string;
  /** The provider to copy until the user picks one. The first registered one when absent. */
  initialBaseId?: string;
  /** Cancel was pressed; the form has already started over. */
  onCancel: () => void;
  /** The instance is in config and listed; open its detail. */
  onCreated: (providerId: string) => void;
}

/** Duplicating as a step of Add provider. */
export function useDuplicateStep(input: DuplicateFormInput): AddProviderStep {
  const { t } = useTranslation();
  const form = useDuplicateForm(input);
  return {
    ...form,
    icon: duplicateIcon,
    label: t("settings.providers.addKind.duplicate"),
    hint: t("settings.providers.addKind.duplicateHint"),
  };
}

/** The form that makes another instance of a registered provider, with its own name. */
export function useDuplicateForm({
  serverId,
  initialBaseId,
  onCancel,
  onCreated,
}: DuplicateFormInput): { body: ReactNode; footer: ReactNode; reset: () => void } {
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
  const { baseId, creating, canCreate } = state;
  const base = bases.find((entry) => entry.provider === baseId);

  const handleCreate = useCallback(() => {
    void form.submit(addInstance).then((providerId) => {
      if (providerId !== null) {
        reopen();
        onCreated(providerId);
      }
      return providerId;
    });
  }, [addInstance, form, onCreated, reopen]);

  const handleCancel = useCallback(() => {
    reopen();
    onCancel();
  }, [onCancel, reopen]);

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

  return {
    reset: reopen,
    body: (
      <SettingsCard key={opening} testID="duplicate-provider-form">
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
              ? t("settings.providers.instance.namePlaceholder", {
                  baseLabel: selectedDisplay.label,
                })
              : undefined
          }
          initialValue=""
          onChangeText={form.setName}
          onSubmitEditing={handleCreate}
        />
      </SettingsCard>
    ),
    footer: (
      <View style={styles.footer}>
        <Button style={styles.footerButton} variant="secondary" onPress={handleCancel}>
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
  };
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
