import { useCallback, useMemo, useState } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  MCP_SERVER_PERMISSION_PRESETS,
  type McpServerPermissionPreset,
} from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import type { McpServerModel } from "./model";
import { CopyBlock, DEFAULT_PRESET, PresetPicker } from "./parts";

/**
 * Creates a static Bearer token. The token shows once; after that only its name and access are
 * listed.
 */
export function TokenCreator({
  model,
  defaultName,
  onCreated,
}: {
  model: McpServerModel;
  defaultName: string;
  onCreated?(token: string): void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(defaultName);
  const [preset, setPreset] = useState<McpServerPermissionPreset>(DEFAULT_PRESET);
  const create = useMutation({
    mutationFn: () =>
      model.createToken({
        label: name.trim() || defaultName,
        permissions: MCP_SERVER_PERMISSION_PRESETS[preset],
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
          testID="mcp-server-token-value"
        />
        <InlineAlert size="sm" variant="warning" title={t("mcpServer.token.copyNow")} />
      </View>
    );
  }
  return (
    <View style={styles.body}>
      <Field label={t("mcpServer.token.name")}>
        <FormTextInput
          initialValue={defaultName}
          onChangeText={setName}
          placeholder={t("mcpServer.token.namePlaceholder")}
          accessibilityLabel={t("mcpServer.token.name")}
          testID="mcp-server-token-name"
        />
      </Field>
      <PresetPicker value={preset} onChange={setPreset} testID="mcp-server-token-preset" />
      {create.error ? (
        <InlineAlert
          size="sm"
          variant="error"
          title={t("mcpServer.token.failed", { message: create.error.message })}
        />
      ) : null}
      <Button
        variant="default"
        onPress={submit}
        loading={create.isPending}
        disabled={create.isPending}
        testID="mcp-server-token-create"
      >
        {t("mcpServer.token.create")}
      </Button>
    </View>
  );
}

export function TokenSheet({
  model,
  visible,
  onClose,
}: {
  model: McpServerModel;
  visible: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const header = useMemo<SheetHeader>(() => ({ title: t("mcpServer.token.title") }), [t]);
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      desktopMaxWidth={480}
      testID="mcp-server-token-sheet"
    >
      {visible ? (
        <TokenCreator model={model} defaultName={t("mcpServer.token.namePlaceholder")} />
      ) : null}
    </AdaptiveModalSheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4] },
}));
