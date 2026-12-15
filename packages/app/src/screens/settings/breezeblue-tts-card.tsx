import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsCard, SettingsInput, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { settingsStyles } from "@/styles/settings";
import { confirmDialog } from "@/utils/confirm-dialog";

const DEFAULT_MODEL_ID = "breeze-tts-2-multilingual";
const DEFAULT_BASE_URL = "https://api.breeze.blue";

interface BreezeblueDraft {
  apiKey: string;
  defaultVoiceId: string;
  defaultModelId: string;
  baseUrl: string;
}

type BreezebluePatch = NonNullable<MutableDaemonConfigPatch["breezeblue"]>;

/**
 * Breezeblue TTS credentials for this host. The key is write-only: the host reports only whether
 * one resolves, so an empty key field keeps the saved key and Clear removes it.
 */
export function BreezeblueTtsCard({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const { config, patchConfig } = useDaemonConfig(serverId);
  const saved = useMemo<BreezeblueDraft>(
    () => ({
      apiKey: "",
      defaultVoiceId: config?.breezeblue?.defaultVoiceId ?? "",
      defaultModelId: config?.breezeblue?.defaultModelId ?? "",
      baseUrl: config?.breezeblue?.baseUrl ?? "",
    }),
    [
      config?.breezeblue?.defaultVoiceId,
      config?.breezeblue?.defaultModelId,
      config?.breezeblue?.baseUrl,
    ],
  );
  const [draft, setDraft] = useState<BreezeblueDraft>(saved);

  useEffect(() => {
    setDraft(saved);
  }, [saved]);

  const mutation = useMutation({
    mutationFn: async (patch: BreezebluePatch) => {
      const result = await patchConfig({ breezeblue: patch });
      if (!result) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return result;
    },
  });

  const setApiKey = useCallback((apiKey: string) => {
    setDraft((current) => ({ ...current, apiKey }));
  }, []);
  const setDefaultVoiceId = useCallback((defaultVoiceId: string) => {
    setDraft((current) => ({ ...current, defaultVoiceId }));
  }, []);
  const setDefaultModelId = useCallback((defaultModelId: string) => {
    setDraft((current) => ({ ...current, defaultModelId }));
  }, []);
  const setBaseUrl = useCallback((baseUrl: string) => {
    setDraft((current) => ({ ...current, baseUrl }));
  }, []);

  const handleSave = useCallback(() => {
    const apiKey = draft.apiKey.trim();
    mutation.mutate(
      {
        ...(apiKey ? { apiKey } : {}),
        defaultVoiceId: draft.defaultVoiceId.trim() || null,
        defaultModelId: draft.defaultModelId.trim() || null,
        baseUrl: draft.baseUrl.trim() || null,
      },
      { onSuccess: () => setDraft((current) => ({ ...current, apiKey: "" })) },
    );
  }, [draft, mutation]);

  const handleClearKey = useCallback(async () => {
    const confirmed = await confirmDialog({
      title: t("settings.host.tools.breezeblueTts.apiKey.clearConfirmTitle"),
      message: t("settings.host.tools.breezeblueTts.apiKey.clearConfirmMessage"),
      confirmLabel: t("settings.host.tools.breezeblueTts.apiKey.clear"),
      destructive: true,
    });
    if (!confirmed) return;
    mutation.mutate({ apiKey: null });
  }, [mutation, t]);

  if (!config) return null;

  const isConfigured = config.breezeblue?.hasApiKey === true;
  const isDirty =
    draft.apiKey.trim().length > 0 ||
    draft.defaultVoiceId.trim() !== saved.defaultVoiceId ||
    draft.defaultModelId.trim() !== saved.defaultModelId ||
    draft.baseUrl.trim() !== saved.baseUrl;
  const saveLabel = mutation.isPending
    ? t("settings.host.tools.breezeblueTts.saving")
    : t("settings.host.tools.breezeblueTts.save");

  return (
    <SettingsCard testID="breezeblue-tts-card">
      <SettingsRow
        label={t("settings.host.tools.breezeblueTts.apiKey.label")}
        hint={t("settings.host.tools.breezeblueTts.apiKey.hint")}
        testID="breezeblue-tts-status"
      >
        <View style={styles.statusRow}>
          <StatusBadge
            label={
              isConfigured
                ? t("settings.host.tools.breezeblueTts.status.configured")
                : t("settings.host.tools.breezeblueTts.status.notConfigured")
            }
            variant={isConfigured ? "success" : "muted"}
            testID="breezeblue-tts-status-badge"
          />
          {isConfigured ? (
            <Button
              variant="outline"
              onPress={handleClearKey}
              disabled={mutation.isPending}
              testID="breezeblue-tts-clear-key"
            >
              {t("settings.host.tools.breezeblueTts.apiKey.clear")}
            </Button>
          ) : null}
        </View>
      </SettingsRow>
      <SettingsInput
        label={t("settings.host.tools.breezeblueTts.apiKey.label")}
        initialValue={draft.apiKey}
        onChangeText={setApiKey}
        secureTextEntry
        placeholder={
          isConfigured
            ? t("settings.host.tools.breezeblueTts.apiKey.savedPlaceholder")
            : t("settings.host.tools.breezeblueTts.apiKey.placeholder")
        }
        disabled={mutation.isPending}
        testID="breezeblue-tts-api-key"
      />
      <SettingsInput
        label={t("settings.host.tools.breezeblueTts.defaultVoiceId.label")}
        hint={t("settings.host.tools.breezeblueTts.defaultVoiceId.hint")}
        initialValue={draft.defaultVoiceId}
        onChangeText={setDefaultVoiceId}
        placeholder={t("settings.host.tools.breezeblueTts.defaultVoiceId.placeholder")}
        disabled={mutation.isPending}
        testID="breezeblue-tts-default-voice"
      />
      <SettingsInput
        label={t("settings.host.tools.breezeblueTts.defaultModelId.label")}
        hint={t("settings.host.tools.breezeblueTts.defaultModelId.hint")}
        initialValue={draft.defaultModelId}
        onChangeText={setDefaultModelId}
        placeholder={DEFAULT_MODEL_ID}
        disabled={mutation.isPending}
        testID="breezeblue-tts-default-model"
      />
      <SettingsInput
        label={t("settings.host.tools.breezeblueTts.baseUrl.label")}
        hint={t("settings.host.tools.breezeblueTts.baseUrl.hint")}
        initialValue={draft.baseUrl}
        onChangeText={setBaseUrl}
        placeholder={DEFAULT_BASE_URL}
        disabled={mutation.isPending}
        testID="breezeblue-tts-base-url"
      />
      <View style={styles.actions}>
        {mutation.error ? (
          <Text style={[settingsStyles.rowError, styles.error]} testID="breezeblue-tts-error">
            {mutation.error.message}
          </Text>
        ) : null}
        <Button
          variant="default"
          onPress={handleSave}
          disabled={!isDirty || mutation.isPending}
          testID="breezeblue-tts-save"
        >
          {saveLabel}
        </Button>
      </View>
    </SettingsCard>
  );
}

const styles = StyleSheet.create((theme) => ({
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
  },
  error: {
    flexShrink: 1,
  },
}));
