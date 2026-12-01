import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  EXTERNAL_MCP_PERMISSION_PRESETS,
  type ExternalMcpApproval,
  type ExternalMcpPermissionPreset,
} from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useHosts } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";
import { externalMcpModelFor, useExternalMcp } from "./host";
import type { ExternalMcpModel } from "./model";
import { DEFAULT_PRESET, PresetPicker } from "./parts";

type Decision = { kind: "approve"; preset: ExternalMcpPermissionPreset } | { kind: "deny" };

/**
 * Asks the owner about an app's sign-in: which app, where its browser returns, the code the
 * sign-in page shows, and how much access to grant. Closing it decides nothing; the sign-in stays
 * listed in settings until it expires.
 */
export function ApprovalSheet({
  model,
  approval,
  hostLabel,
}: {
  model: ExternalMcpModel;
  approval: ExternalMcpApproval;
  hostLabel: string;
}) {
  const { t } = useTranslation();
  const [preset, setPreset] = useState<ExternalMcpPermissionPreset>(DEFAULT_PRESET);
  const decide = useMutation({
    mutationFn: (decision: Decision) =>
      decision.kind === "approve"
        ? model.approve(approval.id, EXTERNAL_MCP_PERMISSION_PRESETS[decision.preset])
        : model.deny(approval.id),
  });
  const { mutate } = decide;
  const approve = useCallback(() => mutate({ kind: "approve", preset }), [mutate, preset]);
  const deny = useCallback(() => mutate({ kind: "deny" }), [mutate]);
  const later = useCallback(() => model.dismissPrompt(approval.id), [model, approval.id]);
  const header = useMemo<SheetHeader>(() => ({ title: t("externalMcp.approval.title") }), [t]);

  return (
    <AdaptiveModalSheet
      header={header}
      visible
      onClose={later}
      desktopMaxWidth={440}
      testID="external-mcp-approval"
    >
      <View style={styles.body}>
        <Text style={styles.description}>
          {t("externalMcp.approval.description", { app: approval.clientName, host: hostLabel })}
        </Text>
        <View style={settingsStyles.card}>
          <Detail label={t("externalMcp.approval.app")} value={approval.clientName} />
          <Detail
            label={t("externalMcp.approval.returnsTo")}
            value={approval.redirectHost}
            testID="external-mcp-approval-redirect"
            bordered
          />
        </View>
        <View style={styles.code}>
          <Text style={styles.codeValue} testID="external-mcp-approval-code">
            {approval.verificationCode}
          </Text>
          <Text style={styles.codeHint}>{t("externalMcp.approval.codeHint")}</Text>
        </View>
        <PresetPicker value={preset} onChange={setPreset} testID="external-mcp-approval-preset" />
        {decide.error ? (
          <InlineAlert
            size="sm"
            variant="error"
            title={t("externalMcp.approval.failed", { message: decide.error.message })}
          />
        ) : null}
        <View style={styles.actions}>
          <Button
            variant="secondary"
            style={styles.action}
            onPress={deny}
            disabled={decide.isPending}
            testID="external-mcp-approval-deny"
          >
            {t("externalMcp.approval.deny")}
          </Button>
          <Button
            variant="default"
            style={styles.action}
            onPress={approve}
            loading={decide.isPending && decide.variables?.kind === "approve"}
            disabled={decide.isPending}
            testID="external-mcp-approval-approve"
          >
            {t("externalMcp.approval.approve")}
          </Button>
        </View>
      </View>
    </AdaptiveModalSheet>
  );
}

function Detail({
  label,
  value,
  bordered = false,
  testID,
}: {
  label: string;
  value: string;
  bordered?: boolean;
  testID?: string;
}) {
  return (
    <View style={[styles.detail, bordered && settingsStyles.rowBorder]}>
      <Text style={styles.detailLabel}>{label}</Text>
      <Text style={styles.detailValue} selectable numberOfLines={2} testID={testID}>
        {value}
      </Text>
    </View>
  );
}

/** Prompts for one host's waiting sign-ins while this device is connected to it. */
function HostApprovalPrompt({ serverId, hostLabel }: { serverId: string; hostLabel: string }) {
  const model = externalMcpModelFor(serverId);
  const state = useExternalMcp(model);
  if (state.host !== "online" || !state.prompt) return null;
  // A new key per sign-in starts each prompt with the default access and no stale error.
  return (
    <ApprovalSheet
      key={state.prompt.id}
      model={model}
      approval={state.prompt}
      hostLabel={hostLabel}
    />
  );
}

/** Mount once at the app root: any connected device can approve an app's sign-in. */
export function ExternalMcpApprovalPrompts() {
  const hosts = useHosts();
  return (
    <>
      {hosts.map((host) => (
        <HostApprovalPrompt key={host.serverId} serverId={host.serverId} hostLabel={host.label} />
      ))}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[4] },
  description: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  detail: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
  },
  detailLabel: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  detailValue: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    flexShrink: 1,
    textAlign: "right",
  },
  code: { alignItems: "center", gap: theme.spacing[1] },
  codeValue: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.medium,
    letterSpacing: 2,
  },
  codeHint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    textAlign: "center",
  },
  actions: { flexDirection: "row", gap: theme.spacing[3] },
  action: { flex: 1 },
}));
