import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type {
  ExternalMcpAccess,
  ExternalMcpApproval,
  ExternalMcpCredential,
} from "@getpaseo/protocol/messages";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { settingsStyles } from "@/styles/settings";
import { confirmDialog } from "@/utils/confirm-dialog";
import { formatTimeAgo } from "@/utils/time";
import { ApprovalCodeSheet, TokenSheet } from "./grant-sheets";
import type { ExternalMcpLoad, ExternalMcpModel } from "./model";
import { credentialAccess } from "./presentation";

/** Sign-ins waiting for approval, the apps and tokens that can reach the host, and new grants. */
export function AccessSection({
  model,
  access,
}: {
  model: ExternalMcpModel;
  access: ExternalMcpLoad<ExternalMcpAccess>;
}) {
  const { t } = useTranslation();
  const [creating, setCreating] = useState<"token" | "code" | null>(null);
  const createToken = useCallback(() => setCreating("token"), []);
  const createCode = useCallback(() => setCreating("code"), []);
  const stopCreating = useCallback(() => setCreating(null), []);

  if (access.kind === "error") {
    return (
      <SettingsSection title={t("externalMcp.access.section")}>
        <InlineAlert
          size="sm"
          variant="error"
          title={t("externalMcp.access.loadFailed", { message: access.message })}
        />
      </SettingsSection>
    );
  }
  if (access.kind === "loading") return null;
  const { approvals, credentials } = access.value;

  return (
    <>
      {approvals.length > 0 ? (
        <SettingsSection title={t("externalMcp.access.pendingSection")}>
          <SettingsCard>
            {approvals.map((approval) => (
              <PendingApprovalRow key={approval.id} model={model} approval={approval} />
            ))}
          </SettingsCard>
        </SettingsSection>
      ) : null}
      <SettingsSection title={t("externalMcp.access.section")}>
        <View style={styles.stack}>
          <SettingsCard testID="external-mcp-credentials">
            {credentials.length === 0 ? (
              <View style={settingsStyles.row}>
                <Text style={styles.empty}>{t("externalMcp.access.empty")}</Text>
              </View>
            ) : (
              credentials.map((credential) => (
                <CredentialRow key={credential.id} model={model} credential={credential} />
              ))
            )}
          </SettingsCard>
          <SettingsCard>
            <SettingsAction
              label={t("externalMcp.access.createToken")}
              hint={t("externalMcp.access.createTokenHint")}
              actionLabel={t("externalMcp.token.create")}
              onPress={createToken}
              testID="external-mcp-create-token"
            />
            <SettingsAction
              label={t("externalMcp.access.createCode")}
              hint={t("externalMcp.access.createCodeHint")}
              actionLabel={t("externalMcp.code.create")}
              onPress={createCode}
              testID="external-mcp-create-code"
            />
          </SettingsCard>
        </View>
      </SettingsSection>
      <TokenSheet model={model} visible={creating === "token"} onClose={stopCreating} />
      <ApprovalCodeSheet model={model} visible={creating === "code"} onClose={stopCreating} />
    </>
  );
}

function PendingApprovalRow({
  model,
  approval,
}: {
  model: ExternalMcpModel;
  approval: ExternalMcpApproval;
}) {
  const { t } = useTranslation();
  const review = useCallback(() => model.reviewApproval(approval.id), [model, approval.id]);
  return (
    <SettingsAction
      label={approval.clientName}
      hint={`${approval.redirectHost} · ${approval.verificationCode}`}
      actionLabel={t("externalMcp.access.review")}
      onPress={review}
      testID={`external-mcp-pending-${approval.id}`}
    />
  );
}

function describeCredential(credential: ExternalMcpCredential, t: TFunction): string {
  const access = credentialAccess(credential);
  const parts = [
    t(credential.authKind === "oauth" ? "externalMcp.access.signedIn" : "externalMcp.access.token"),
    access.kind === "preset" ? t(`externalMcp.presets.${access.preset}`) : access.permissions,
    credential.lastUsedAt
      ? t("externalMcp.access.lastUsed", { time: formatTimeAgo(new Date(credential.lastUsedAt)) })
      : t("externalMcp.access.neverUsed"),
  ];
  if (credential.redirectHost) parts.splice(1, 0, credential.redirectHost);
  return parts.join(" · ");
}

function CredentialRow({
  model,
  credential,
}: {
  model: ExternalMcpModel;
  credential: ExternalMcpCredential;
}) {
  const { t } = useTranslation();
  const revoke = useMutation({ mutationFn: () => model.revoke(credential.id) });
  const { mutate } = revoke;
  const confirmRevoke = useCallback(async () => {
    const confirmed = await confirmDialog({
      title: t("externalMcp.access.revokeTitle", { label: credential.label }),
      message: t("externalMcp.access.revokeMessage", { label: credential.label }),
      confirmLabel: t("externalMcp.access.revoke"),
      cancelLabel: t("common.actions.cancel"),
      destructive: true,
    });
    if (confirmed) mutate();
  }, [credential.label, mutate, t]);
  const onRevoke = useCallback(() => void confirmRevoke(), [confirmRevoke]);
  return (
    <SettingsRow
      label={credential.label}
      hint={describeCredential(credential, t)}
      error={
        revoke.error
          ? t("externalMcp.access.revokeFailed", { message: revoke.error.message })
          : undefined
      }
      testID={`external-mcp-credential-${credential.id}`}
    >
      <Button
        variant="outline"
        onPress={onRevoke}
        loading={revoke.isPending}
        disabled={revoke.isPending}
        accessibilityLabel={`${t("externalMcp.access.revoke")} ${credential.label}`}
        testID={`external-mcp-revoke-${credential.id}`}
      >
        {t("externalMcp.access.revoke")}
      </Button>
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  stack: { gap: theme.spacing[3] },
  empty: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
