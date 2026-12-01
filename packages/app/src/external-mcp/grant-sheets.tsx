import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  EXTERNAL_MCP_PERMISSION_PRESETS,
  type ExternalMcpPermissionPreset,
} from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import type { ExternalMcpModel } from "./model";
import { CopyBlock, DEFAULT_PRESET, PresetPicker } from "./parts";

/**
 * Creates a token for an app that cannot sign in. The token shows once; after that only its
 * name and access are listed.
 */
export function TokenCreator({
  model,
  defaultName,
  onCreated,
}: {
  model: ExternalMcpModel;
  defaultName: string;
  onCreated?(token: string): void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(defaultName);
  const [preset, setPreset] = useState<ExternalMcpPermissionPreset>(DEFAULT_PRESET);
  const create = useMutation({
    mutationFn: () =>
      model.createToken({
        label: name.trim() || defaultName,
        permissions: EXTERNAL_MCP_PERMISSION_PRESETS[preset],
      }),
    onSuccess: ({ token }) => onCreated?.(token),
  });
  const { mutate } = create;
  const submit = useCallback(() => mutate(), [mutate]);

  if (create.data) {
    return (
      <View style={styles.body}>
        <CopyBlock
          label={create.data.credential.label}
          value={create.data.token}
          testID="external-mcp-token-value"
        />
        <InlineAlert size="sm" variant="warning" title={t("externalMcp.token.copyNow")} />
      </View>
    );
  }
  return (
    <View style={styles.body}>
      <Field label={t("externalMcp.token.name")}>
        <FormTextInput
          initialValue={defaultName}
          onChangeText={setName}
          placeholder={t("externalMcp.token.namePlaceholder")}
          accessibilityLabel={t("externalMcp.token.name")}
          testID="external-mcp-token-name"
        />
      </Field>
      <PresetPicker value={preset} onChange={setPreset} testID="external-mcp-token-preset" />
      {create.error ? (
        <InlineAlert
          size="sm"
          variant="error"
          title={t("externalMcp.token.failed", { message: create.error.message })}
        />
      ) : null}
      <Button
        variant="default"
        onPress={submit}
        loading={create.isPending}
        disabled={create.isPending}
        testID="external-mcp-token-create"
      >
        {t("externalMcp.token.create")}
      </Button>
    </View>
  );
}

export function TokenSheet({
  model,
  visible,
  onClose,
}: {
  model: ExternalMcpModel;
  visible: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const header = useMemo<SheetHeader>(() => ({ title: t("externalMcp.token.title") }), [t]);
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      desktopMaxWidth={480}
      testID="external-mcp-token-sheet"
    >
      {visible ? (
        <TokenCreator model={model} defaultName={t("externalMcp.token.namePlaceholder")} />
      ) : null}
    </AdaptiveModalSheet>
  );
}

/** Creates a one-time code that approves a sign-in from its browser page. */
export function ApprovalCodeSheet({
  model,
  visible,
  onClose,
}: {
  model: ExternalMcpModel;
  visible: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const header = useMemo<SheetHeader>(() => ({ title: t("externalMcp.code.title") }), [t]);
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      desktopMaxWidth={440}
      testID="external-mcp-code-sheet"
    >
      {visible ? <ApprovalCodeCreator model={model} /> : null}
    </AdaptiveModalSheet>
  );
}

function ApprovalCodeCreator({ model }: { model: ExternalMcpModel }) {
  const { t } = useTranslation();
  const [preset, setPreset] = useState<ExternalMcpPermissionPreset>(DEFAULT_PRESET);
  const create = useMutation({
    mutationFn: () => model.createApprovalCode(EXTERNAL_MCP_PERMISSION_PRESETS[preset]),
  });
  const { mutate } = create;
  const submit = useCallback(() => mutate(), [mutate]);
  return (
    <View style={styles.body}>
      <Text style={styles.hint}>{t("externalMcp.code.hint")}</Text>
      {create.data ? (
        <CopyBlock
          label={t(`externalMcp.presets.${preset}`)}
          value={create.data.code}
          large
          testID="external-mcp-code-value"
        />
      ) : (
        <>
          <PresetPicker value={preset} onChange={setPreset} testID="external-mcp-code-preset" />
          {create.error ? (
            <InlineAlert
              size="sm"
              variant="error"
              title={t("externalMcp.code.failed", { message: create.error.message })}
            />
          ) : null}
          <Button
            variant="default"
            onPress={submit}
            loading={create.isPending}
            disabled={create.isPending}
            testID="external-mcp-code-create"
          >
            {t("externalMcp.code.create")}
          </Button>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4] },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
