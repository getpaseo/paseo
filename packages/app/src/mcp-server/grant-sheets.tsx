import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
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
import { useMcpServer } from "./host";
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
  const offline = useMcpServer(model).host !== "online";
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
      {offline ? (
        <InlineAlert
          size="sm"
          variant="warning"
          title={t("mcpServer.unavailable")}
          testID="mcp-server-token-offline"
        />
      ) : null}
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
        disabled={offline || create.isPending}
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

/** Creates a one-time code that approves a sign-in from its browser page. */
export function ApprovalCodeSheet({
  model,
  visible,
  onClose,
}: {
  model: McpServerModel;
  visible: boolean;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const header = useMemo<SheetHeader>(() => ({ title: t("mcpServer.code.title") }), [t]);
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      desktopMaxWidth={440}
      testID="mcp-server-code-sheet"
    >
      {visible ? <ApprovalCodeCreator model={model} /> : null}
    </AdaptiveModalSheet>
  );
}

function ApprovalCodeCreator({ model }: { model: McpServerModel }) {
  const { t } = useTranslation();
  const offline = useMcpServer(model).host !== "online";
  const [preset, setPreset] = useState<McpServerPermissionPreset>(DEFAULT_PRESET);
  const create = useMutation({
    mutationFn: () => model.createApprovalCode(MCP_SERVER_PERMISSION_PRESETS[preset]),
  });
  const { mutate } = create;
  const submit = useCallback(() => mutate(), [mutate]);
  return (
    <View style={styles.body}>
      <Text style={styles.hint}>{t("mcpServer.code.hint")}</Text>
      {create.data ? (
        <CopyBlock
          label={t(`mcpServer.presets.${preset}`)}
          value={create.data.code}
          large
          testID="mcp-server-code-value"
        />
      ) : (
        <>
          {offline ? (
            <InlineAlert
              size="sm"
              variant="warning"
              title={t("mcpServer.unavailable")}
              testID="mcp-server-code-offline"
            />
          ) : null}
          <PresetPicker value={preset} onChange={setPreset} testID="mcp-server-code-preset" />
          {create.error ? (
            <InlineAlert
              size="sm"
              variant="error"
              title={t("mcpServer.code.failed", { message: create.error.message })}
            />
          ) : null}
          <Button
            variant="default"
            onPress={submit}
            loading={create.isPending}
            disabled={offline || create.isPending}
            testID="mcp-server-code-create"
          >
            {t("mcpServer.code.create")}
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
