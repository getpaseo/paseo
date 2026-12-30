import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { Button } from "@/components/ui/button";
import { usePluginDisplayName } from "@/plugins/plugin-list";
import { useHosts } from "@/runtime/host-runtime";
import {
  pluginExecutionApprovals,
  usePluginExecutionApprovalQueue,
  type PluginExecutionApprovalQueueState,
} from "./index";

/**
 * Shows the sequential client plugin execution prompt queue. Mount once at the app root.
 *
 * Keeps one `<AdaptiveModalSheet>` mounted across queued items so advancing from one plugin to
 * the next swaps details in place without flickering the backdrop or dismissing/re-presenting
 * native bottom sheets.
 */
export function PluginExecutionApprovalSheet() {
  const { t } = useTranslation();
  const queue = usePluginExecutionApprovalQueue();
  const hosts = useHosts();
  // Retain the last visible prompt during the sheet's exit animation so closing never blanks mid-fade.
  const [retained, setRetained] = useState<PluginExecutionApprovalQueueState | null>(null);
  if (queue.current !== null && retained !== queue) {
    setRetained(queue);
  }
  const displayed = queue.current !== null ? queue : retained;
  const request = displayed?.current ?? null;
  const visible = queue.current !== null;

  const displayName = usePluginDisplayName(
    request ? { serverId: request.serverId, pluginId: request.pluginId } : null,
  );
  const hostLabel = request
    ? (hosts.find((host) => host.serverId === request.serverId)?.label ?? request.serverId)
    : "";

  const requestId = request?.id ?? null;
  const allow = useCallback(() => {
    if (requestId !== null) {
      pluginExecutionApprovals.answer(requestId, "approved");
    }
  }, [requestId]);
  const decline = useCallback(() => {
    if (requestId !== null) {
      pluginExecutionApprovals.answer(requestId, "declined");
    }
  }, [requestId]);
  const dismiss = useCallback(() => {
    pluginExecutionApprovals.dismissQueue();
  }, []);
  const handleDismiss = useCallback(() => {
    setRetained(null);
  }, []);

  const progressText =
    displayed && displayed.totalInBatch > 1
      ? t("settings.plugins.clientExecution.queueProgress", {
          step: displayed.step,
          total: displayed.totalInBatch,
        })
      : null;

  const codeChanged = request?.reason === "changed";
  const header = useMemo<SheetHeader>(
    () => ({
      title: codeChanged
        ? t("settings.plugins.clientExecution.changedPromptTitle")
        : t("settings.plugins.clientExecution.promptTitle"),
      actions: progressText ? (
        <Text style={styles.progress} testID="plugin-execution-approval-progress">
          {progressText}
        </Text>
      ) : undefined,
    }),
    [codeChanged, progressText, t],
  );

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={dismiss}
      onDismiss={handleDismiss}
      testID="plugin-execution-approval"
    >
      {request ? (
        <>
          {codeChanged ? (
            <Text style={styles.confirmText}>
              {t("settings.plugins.clientExecution.changedPromptDescription")}
            </Text>
          ) : null}
          <Text style={styles.confirmText}>
            {t("settings.plugins.clientExecution.promptDescription")}
          </Text>
          <SettingsCard>
            <DetailRow
              label={t("settings.plugins.clientExecution.pluginLabel")}
              value={formatPluginIdentity(displayName, request.pluginId)}
              testID="plugin-execution-approval-plugin"
            />
            <DetailRow
              label={t("settings.plugins.clientExecution.hostLabel")}
              value={formatHostIdentity(hostLabel, request.serverId)}
              testID="plugin-execution-approval-host"
            />
          </SettingsCard>
          <View style={styles.confirmActions}>
            <Button
              variant="secondary"
              style={FLEX_1_STYLE}
              onPress={decline}
              testID="plugin-execution-approval-decline"
            >
              {t("settings.plugins.clientExecution.decline")}
            </Button>
            <Button
              variant="default"
              style={FLEX_1_STYLE}
              onPress={allow}
              testID="plugin-execution-approval-allow"
            >
              {t("settings.plugins.clientExecution.allow")}
            </Button>
          </View>
        </>
      ) : null}
    </AdaptiveModalSheet>
  );
}

function formatPluginIdentity(displayName: string | undefined, pluginId: string): string {
  if (!displayName || displayName === pluginId) return pluginId;
  return `${displayName} (${pluginId})`;
}

function formatHostIdentity(label: string, serverId: string): string {
  return label === serverId ? serverId : `${label} (${serverId})`;
}

function DetailRow({ label, value, testID }: { label: string; value: string; testID?: string }) {
  const hint = useMemo(
    () => (
      <Text style={styles.detailValue} numberOfLines={1} selectable testID={testID}>
        {value}
      </Text>
    ),
    [testID, value],
  );
  return <SettingsRow label={label} hint={hint} />;
}

const styles = StyleSheet.create((theme) => ({
  progress: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  detailValue: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
  confirmText: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  confirmActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    marginTop: theme.spacing[4],
  },
}));

const FLEX_1_STYLE = { flex: 1 };
