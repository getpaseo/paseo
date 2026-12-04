import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  MCP_SERVER_PERMISSION_PRESETS,
  MCP_SERVER_PERMISSION_PRESET_ORDER,
  type McpServerAccess,
  type McpServerApproval,
  type McpServerConfigureAuthPatch,
  type McpServerCredential,
  type McpServerStatus,
} from "@getpaseo/protocol/messages";
import {
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@/components/settings";
import { Alert as InlineAlert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { settingsStyles } from "@/styles/settings";
import { confirmDialog } from "@/utils/confirm-dialog";
import { formatTimeAgo } from "@/utils/time";
import { ApprovalCodeSheet, TokenSheet } from "./grant-sheets";
import type { McpServerLoad, McpServerModel } from "./model";
import {
  credentialAccess,
  defaultAccessSelection,
  type DefaultAccessSelection,
} from "./presentation";

function defaultAccessHint(
  selection: DefaultAccessSelection,
  status: McpServerStatus,
  t: TFunction,
): string {
  if (selection === "none") return t("mcpServer.auth.defaultAccessNoneHint");
  if (selection === "custom") return status.auth.defaultPermissions.join(", ");
  return t(`mcpServer.presets.${selection}Hint`);
}

/**
 * Authentication toggles (OAuth 2.1, Bearer tokens), unauthenticated default access, pending
 * OAuth sign-ins, token/approval code creation, and connected clients.
 */
export function AccessSection({
  model,
  status,
  access,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  access: McpServerLoad<McpServerAccess>;
}) {
  const { t } = useTranslation();
  const [creating, setCreating] = useState<"token" | "code" | null>(null);
  const createToken = useCallback(() => setCreating("token"), []);
  const createCode = useCallback(() => setCreating("code"), []);
  const stopCreating = useCallback(() => setCreating(null), []);
  const authOff = !status.auth.oauth && !status.auth.bearerTokens;

  return (
    <>
      <SettingsSection title={t("mcpServer.auth.section")}>
        <AuthTogglesCard model={model} status={status} />
        {authOff ? <UnauthenticatedAccess model={model} status={status} /> : null}
        <AccessGrants
          model={model}
          status={status}
          access={access}
          onCreateToken={createToken}
          onCreateCode={createCode}
        />
      </SettingsSection>
      <TokenSheet model={model} visible={creating === "token"} onClose={stopCreating} />
      <ApprovalCodeSheet model={model} visible={creating === "code"} onClose={stopCreating} />
    </>
  );
}

function AuthTogglesCard({ model, status }: { model: McpServerModel; status: McpServerStatus }) {
  const { t } = useTranslation();
  const configureAuth = useMutation({
    mutationFn: (auth: McpServerConfigureAuthPatch) => model.configure({ auth }),
  });
  const { mutate: mutateAuth } = configureAuth;
  const setOAuth = useCallback((oauth: boolean) => mutateAuth({ oauth }), [mutateAuth]);
  const setBearerTokens = useCallback(
    (bearerTokens: boolean) => mutateAuth({ bearerTokens }),
    [mutateAuth],
  );
  const oauthEnabled =
    configureAuth.isPending && configureAuth.variables?.oauth !== undefined
      ? configureAuth.variables.oauth
      : status.auth.oauth;
  const bearerEnabled =
    configureAuth.isPending && configureAuth.variables?.bearerTokens !== undefined
      ? configureAuth.variables.bearerTokens
      : status.auth.bearerTokens;
  const authError = configureAuth.error
    ? t("mcpServer.server.saveFailed", { message: configureAuth.error.message })
    : undefined;

  return (
    <SettingsCard>
      <SettingsSwitch
        label={t("mcpServer.auth.oauth")}
        hint={t("mcpServer.auth.oauthHint")}
        value={oauthEnabled}
        onValueChange={configureAuth.isPending ? undefined : setOAuth}
        error={configureAuth.variables?.oauth !== undefined ? authError : undefined}
        testID="mcp-server-auth-oauth"
      />
      <SettingsSwitch
        label={t("mcpServer.auth.bearerTokens")}
        hint={t("mcpServer.auth.bearerTokensHint")}
        value={bearerEnabled}
        onValueChange={configureAuth.isPending ? undefined : setBearerTokens}
        error={configureAuth.variables?.bearerTokens !== undefined ? authError : undefined}
        testID="mcp-server-auth-bearer"
      />
    </SettingsCard>
  );
}

function UnauthenticatedAccess({
  model,
  status,
}: {
  model: McpServerModel;
  status: McpServerStatus;
}) {
  const { t } = useTranslation();
  return (
    <>
      <InlineAlert
        size="sm"
        variant="warning"
        title={t("mcpServer.auth.noAuthTitle")}
        description={t("mcpServer.auth.noAuthDescription")}
        testID="mcp-server-no-auth-warning"
      />
      <SettingsCard>
        <DefaultAccessRow model={model} status={status} />
      </SettingsCard>
    </>
  );
}

function AccessGrants({
  model,
  status,
  access,
  onCreateToken,
  onCreateCode,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  access: McpServerLoad<McpServerAccess>;
  onCreateToken(): void;
  onCreateCode(): void;
}) {
  const { t } = useTranslation();
  if (access.kind === "error") {
    return (
      <InlineAlert
        size="sm"
        variant="error"
        title={t("mcpServer.access.loadFailed", { message: access.message })}
      />
    );
  }
  if (access.kind === "loading") return null;

  const { approvals, credentials } = access.value;
  const showActions = status.auth.oauth || status.auth.bearerTokens;
  const showCredentials = showActions || credentials.length > 0;

  return (
    <>
      {status.auth.oauth && approvals.length > 0 ? (
        <SettingsCard>
          {approvals.map((approval) => (
            <PendingApprovalRow key={approval.id} model={model} approval={approval} />
          ))}
        </SettingsCard>
      ) : null}
      {showActions ? (
        <SettingsCard>
          {status.auth.bearerTokens ? (
            <SettingsAction
              label={t("mcpServer.access.createToken")}
              hint={t("mcpServer.access.createTokenHint")}
              actionLabel={t("mcpServer.token.create")}
              onPress={onCreateToken}
              testID="mcp-server-create-token"
            />
          ) : null}
          {status.auth.oauth ? (
            <SettingsAction
              label={t("mcpServer.access.createCode")}
              hint={t("mcpServer.access.createCodeHint")}
              actionLabel={t("mcpServer.code.create")}
              onPress={onCreateCode}
              testID="mcp-server-create-code"
            />
          ) : null}
        </SettingsCard>
      ) : null}
      {showCredentials ? <CredentialsCard model={model} credentials={credentials} /> : null}
    </>
  );
}

function CredentialsCard({
  model,
  credentials,
}: {
  model: McpServerModel;
  credentials: readonly McpServerCredential[];
}) {
  const { t } = useTranslation();
  return (
    <SettingsCard testID="mcp-server-credentials">
      {credentials.length === 0 ? (
        <View style={settingsStyles.row}>
          <Text style={styles.empty}>{t("mcpServer.access.empty")}</Text>
        </View>
      ) : (
        credentials.map((credential) => (
          <CredentialRow key={credential.id} model={model} credential={credential} />
        ))
      )}
    </SettingsCard>
  );
}

function DefaultAccessRow({ model, status }: { model: McpServerModel; status: McpServerStatus }) {
  const { t } = useTranslation();
  const selection = defaultAccessSelection(status.auth.defaultPermissions);
  const choose = useMutation({
    mutationFn: (value: DefaultAccessSelection) => {
      if (value === "custom") return Promise.resolve();
      const defaultPermissions = value === "none" ? [] : [...MCP_SERVER_PERMISSION_PRESETS[value]];
      return model.configure({ auth: { defaultPermissions } });
    },
  });
  const activeValue = choose.isPending && choose.variables ? choose.variables : selection;
  const options = useMemo(() => {
    const list: { value: DefaultAccessSelection; label: string }[] = [
      { value: "none", label: t("mcpServer.auth.defaultAccessNone") },
      ...MCP_SERVER_PERMISSION_PRESET_ORDER.map((preset) => ({
        value: preset,
        label: t(`mcpServer.presets.${preset}`),
      })),
    ];
    if (selection === "custom") {
      list.push({ value: "custom", label: t("mcpServer.auth.defaultAccessCustom") });
    }
    return list;
  }, [selection, t]);

  return (
    <SettingsSelect
      label={t("mcpServer.auth.defaultAccess")}
      hint={defaultAccessHint(activeValue, status, t)}
      value={activeValue}
      options={options}
      onValueChange={choose.mutate}
      disabled={choose.isPending}
      error={
        choose.error
          ? t("mcpServer.server.saveFailed", { message: choose.error.message })
          : undefined
      }
      testID="mcp-server-default-access"
    />
  );
}

function PendingApprovalRow({
  model,
  approval,
}: {
  model: McpServerModel;
  approval: McpServerApproval;
}) {
  const { t } = useTranslation();
  const review = useCallback(() => model.reviewApproval(approval.id), [model, approval.id]);
  return (
    <SettingsAction
      label={approval.clientName}
      hint={`${approval.redirectHost} · ${approval.verificationCode}`}
      actionLabel={t("mcpServer.access.review")}
      onPress={review}
      testID={`mcp-server-pending-${approval.id}`}
    />
  );
}

function describeCredential(credential: McpServerCredential, t: TFunction): string {
  const access = credentialAccess(credential);
  const parts = [
    t(credential.authKind === "oauth" ? "mcpServer.access.signedIn" : "mcpServer.access.token"),
    access.kind === "preset" ? t(`mcpServer.presets.${access.preset}`) : access.permissions,
    credential.lastUsedAt
      ? t("mcpServer.access.lastUsed", { time: formatTimeAgo(new Date(credential.lastUsedAt)) })
      : t("mcpServer.access.neverUsed"),
  ];
  if (credential.redirectHost) parts.splice(1, 0, credential.redirectHost);
  return parts.join(" · ");
}

function CredentialRow({
  model,
  credential,
}: {
  model: McpServerModel;
  credential: McpServerCredential;
}) {
  const { t } = useTranslation();
  const revoke = useMutation({ mutationFn: () => model.revoke(credential.id) });
  const { mutate } = revoke;
  const confirmRevoke = useCallback(async () => {
    const confirmed = await confirmDialog({
      title: t("mcpServer.access.revokeTitle", { label: credential.label }),
      message: t("mcpServer.access.revokeMessage", { label: credential.label }),
      confirmLabel: t("mcpServer.access.revoke"),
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
          ? t("mcpServer.access.revokeFailed", { message: revoke.error.message })
          : undefined
      }
      testID={`mcp-server-credential-${credential.id}`}
    >
      <Button
        variant="outline"
        onPress={onRevoke}
        loading={revoke.isPending}
        disabled={revoke.isPending}
        accessibilityLabel={`${t("mcpServer.access.revoke")} ${credential.label}`}
        testID={`mcp-server-revoke-${credential.id}`}
      >
        {t("mcpServer.access.revoke")}
      </Button>
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  empty: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
