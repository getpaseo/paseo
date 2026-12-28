import SquareTerminal from "lucide-react-native/icons/square-terminal";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { withUnistyles } from "react-native-unistyles";
import { SettingsCard, SettingsInput, SettingsRow } from "@/components/settings";
import { FormTextInput } from "@/components/ui/form-field";
import { foregroundIconColorMapping } from "@/components/ui/icon-color";
import { ICON_SIZE } from "@/styles/theme";
import type { AddProviderStep } from "./add-provider-step";
import { openCustomCommandForm } from "./custom-command-form-model";
import { FormFooter } from "./form-footer";
import { useSheetForm } from "./use-sheet-form";
import type { SheetCreation } from "./use-sheet-creation";

const ThemedSquareTerminal = withUnistyles(SquareTerminal);
const customCommandIcon = (
  <ThemedSquareTerminal size={ICON_SIZE.md} uniProps={foregroundIconColorMapping} />
);

/** Adding a provider from a launch command, as a step of Add provider. */
export function useCustomCommandStep({ creation }: { creation: SheetCreation }): AddProviderStep {
  const { t } = useTranslation();
  const { addCustomCommand, creating: busy, close } = creation;
  const host = useMemo(() => ({ creating: busy }), [busy]);
  const { visit, form, restart } = useSheetForm(openCustomCommandForm, host);
  const { creating, canCreate, problem } = useSyncExternalStore(
    form.subscribe,
    form.getState,
    form.getState,
  );

  const handleCreate = useCallback(
    () => void form.submit(addCustomCommand),
    [addCustomCommand, form],
  );

  const commandLabel = t("settings.providers.instance.launchCommand");

  return {
    restart,
    icon: customCommandIcon,
    label: t("settings.providers.addKind.customCommand"),
    hint: t("settings.providers.addKind.customCommandHint"),
    body: (
      <SettingsCard key={visit} testID="custom-command-form">
        <SettingsInput
          label={t("settings.providers.instance.name")}
          placeholder={t("settings.providers.customCommand.namePlaceholder")}
          initialValue=""
          onChangeText={form.setName}
          onSubmitEditing={handleCreate}
        />
        {/* The error takes the hint's line, so nothing moves when it shows. */}
        <SettingsRow
          label={commandLabel}
          controlLayout="stacked"
          hint={problem ? undefined : t("settings.providers.customCommand.commandHint")}
          error={problem ? t(`settings.providers.customCommand.problems.${problem}`) : undefined}
        >
          <FormTextInput
            accessibilityLabel={commandLabel}
            placeholder="my-agent --acp"
            initialValue=""
            onChangeText={form.setCommand}
            onSubmitEditing={handleCreate}
            autoCapitalize="none"
            autoCorrect={false}
          />
        </SettingsRow>
      </SettingsCard>
    ),
    footer: (
      <FormFooter
        submitLabel={t("settings.providers.instance.create")}
        onCancel={close}
        onSubmit={handleCreate}
        canSubmit={canCreate}
        submitting={creating}
        submitTestID="custom-command-create"
      />
    ),
  };
}
