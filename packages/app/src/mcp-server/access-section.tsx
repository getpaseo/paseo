import { useCallback, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  MCP_SERVER_PERMISSION_PRESETS,
  MCP_SERVER_PERMISSION_PRESET_ORDER,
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
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { confirmDialog } from "@/utils/confirm-dialog";
import { formatTimeAgo } from "@/utils/time";
import { ApprovalCodeSheet, TokenSheet } from "./grant-sheets";
import type { McpServerAccess, McpServerAccessLoad, McpServerLoad, McpServerModel } from "./model";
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

type Grant = "token" | "code";

/** Whether tokens or sign-in is on. With neither, every client gets the default access. */
function isOpen(status: McpServerStatus): boolean {
  return !status.auth.bearerTokens && status.auth.oauth !== true;
}

/**
 * How apps prove who they are (tokens, sign-in, or neither), the access apps get with neither, the
 * sign-ins waiting for the owner, and the tokens and sign-ins that can reach the server.
 */
export function AccessSection({
  model,
  status,
  signInSupported,
  access,
  disabled = false,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  signInSupported: boolean;
  access: McpServerAccessLoad;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const [creating, setCreating] = useState<Grant | null>(null);
  const createToken = useCallback(() => setCreating("token"), []);
  const createCode = useCallback(() => setCreating("code"), []);
  const stopCreating = useCallback(() => setCreating(null), []);

  // Who can reach the server is for those who manage access; everyone else has nothing to see.
  if (access.kind === "forbidden") return null;

  return (
    <>
      <SettingsSection title={t("mcpServer.auth.section")}>
        <AuthCard
          model={model}
          status={status}
          signInSupported={signInSupported}
          disabled={disabled}
          onCreateCode={createCode}
        />
        {isOpen(status) ? (
          <UnauthenticatedAccess model={model} status={status} disabled={disabled} />
        ) : null}
        <AccessGrants
          model={model}
          status={status}
          access={access}
          disabled={disabled}
          onCreateToken={createToken}
        />
      </SettingsSection>
      <TokenSheet model={model} visible={creating === "token"} onClose={stopCreating} />
      <ApprovalCodeSheet model={model} visible={creating === "code"} onClose={stopCreating} />
    </>
  );
}

interface AuthSwitches {
  bearerEnabled: boolean;
  signInEnabled: boolean;
  bearerLocked: boolean;
  signInLocked: boolean;
}

/** Shows a pending change right away, and locks the last way in while a tunnel is configured. */
function authSwitches(
  status: McpServerStatus,
  pending: McpServerConfigureAuthPatch | undefined,
): AuthSwitches {
  const bearerEnabled = pending?.bearerTokens ?? status.auth.bearerTokens;
  const signInEnabled = pending?.oauth ?? status.auth.oauth === true;
  // The server refuses to turn off the last way in while a tunnel is configured.
  const lastWayIn = status.tunnel !== null && bearerEnabled !== signInEnabled;
  return {
    bearerEnabled,
    signInEnabled,
    bearerLocked: lastWayIn && bearerEnabled,
    signInLocked: lastWayIn && signInEnabled,
  };
}

/**
 * Bearer tokens and OAuth switch independently. A tunnel needs one of them on. While OAuth is on,
 * its menu creates an approval code for a sign-in that cannot reach a Paseo app.
 */
function AuthCard({
  model,
  status,
  signInSupported,
  disabled = false,
  onCreateCode,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  signInSupported: boolean;
  disabled?: boolean;
  onCreateCode(): void;
}) {
  const { t } = useTranslation();
  const configureAuth = useMutation({
    mutationFn: (auth: McpServerConfigureAuthPatch) => model.configure({ auth }),
  });
  const { mutate: mutateAuth } = configureAuth;
  const setBearerTokens = useCallback(
    (bearerTokens: boolean) => mutateAuth({ bearerTokens }),
    [mutateAuth],
  );
  const setSignIn = useCallback((oauth: boolean) => mutateAuth({ oauth }), [mutateAuth]);
  const { bearerEnabled, signInEnabled, bearerLocked, signInLocked } = authSwitches(
    status,
    configureAuth.isPending ? configureAuth.variables : undefined,
  );
  const error = configureAuth.error
    ? t("mcpServer.server.saveFailed", { message: configureAuth.error.message })
    : undefined;
  // The error shows under the switch the owner last changed.
  const changedSignIn = configureAuth.variables?.oauth !== undefined;
  const oauthMenu = useMemo(
    () => ({
      label: t("mcpServer.auth.oauthActions"),
      testID: "mcp-server-oauth-menu",
      items: (
        <DropdownMenuItem
          description={t("mcpServer.access.createCodeHint")}
          onSelect={onCreateCode}
          testID="mcp-server-create-code"
        >
          {t("mcpServer.access.createCode")}
        </DropdownMenuItem>
      ),
    }),
    [onCreateCode, t],
  );
  const busy = disabled || configureAuth.isPending;
  const bearerDisabled = busy || bearerLocked;
  const signInDisabled = busy || signInLocked;
  const bearerHint = bearerLocked
    ? t("mcpServer.auth.lastWayInHint")
    : t("mcpServer.auth.bearerTokensHint");
  const signInHint = signInLocked
    ? t("mcpServer.auth.lastWayInHint")
    : t("mcpServer.auth.oauthHint");

  return (
    <SettingsCard>
      <SettingsSwitch
        label={t("mcpServer.auth.bearerTokens")}
        hint={bearerHint}
        value={bearerEnabled}
        onValueChange={bearerDisabled ? undefined : setBearerTokens}
        disabled={bearerDisabled}
        error={changedSignIn ? undefined : error}
        testID="mcp-server-auth-bearer"
      />
      {signInSupported ? (
        <SettingsSwitch
          label={t("mcpServer.auth.oauth")}
          hint={signInHint}
          value={signInEnabled}
          onValueChange={signInDisabled ? undefined : setSignIn}
          disabled={signInDisabled}
          menu={!disabled && status.auth.oauth === true ? oauthMenu : undefined}
          error={changedSignIn ? error : undefined}
          testID="mcp-server-auth-sign-in"
        />
      ) : null}
    </SettingsCard>
  );
}

function UnauthenticatedAccess({
  model,
  status,
  disabled = false,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  disabled?: boolean;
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
        <DefaultAccessRow model={model} status={status} disabled={disabled} />
      </SettingsCard>
    </>
  );
}

function AccessGrants({
  model,
  status,
  access,
  disabled = false,
  onCreateToken,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  access: McpServerLoad<McpServerAccess>;
  disabled?: boolean;
  onCreateToken(): void;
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
  if (access.kind === "loading") {
    return <AccessLoadingCard />;
  }

  const { credentials, approvals } = access.value;
  // Tokens and sign-ins stay listed while both are off, so the owner can still revoke them.
  const showCredentials = !isOpen(status) || credentials.length > 0;

  return (
    <>
      {status.auth.bearerTokens ? (
        <SettingsCard>
          <SettingsAction
            label={t("mcpServer.access.createToken")}
            hint={t("mcpServer.access.createTokenHint")}
            actionLabel={t("mcpServer.token.create")}
            disabled={disabled}
            onPress={onCreateToken}
            testID="mcp-server-create-token"
          />
        </SettingsCard>
      ) : null}
      {approvals.length > 0 ? (
        <ApprovalsCard model={model} approvals={approvals} disabled={disabled} />
      ) : null}
      {showCredentials ? (
        <CredentialsCard model={model} credentials={credentials} disabled={disabled} />
      ) : null}
    </>
  );
}

/** Sign-ins waiting for the owner. Review reopens the prompt the owner closed. */
function ApprovalsCard({
  model,
  approvals,
  disabled = false,
}: {
  model: McpServerModel;
  approvals: readonly McpServerApproval[];
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <SettingsCard testID="mcp-server-approvals">
      <SettingsRow hint={t("mcpServer.access.waiting")} />
      {approvals.map((approval) => (
        <ApprovalRow key={approval.id} model={model} approval={approval} disabled={disabled} />
      ))}
    </SettingsCard>
  );
}

function ApprovalRow({
  model,
  approval,
  disabled = false,
}: {
  model: McpServerModel;
  approval: McpServerApproval;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const review = useCallback(() => model.reviewApproval(approval.id), [model, approval.id]);
  return (
    <SettingsAction
      label={approval.clientName}
      hint={t("mcpServer.access.waitingHint", {
        host: approval.redirectHost,
        code: approval.verificationCode,
      })}
      actionLabel={t("mcpServer.access.review")}
      disabled={disabled}
      onPress={review}
      testID={`mcp-server-approval-${approval.id}`}
    />
  );
}

function AccessLoadingCard() {
  const { t } = useTranslation();
  const spinner = useMemo(() => <LoadingSpinner size={14} color={styles.spinnerColor.color} />, []);
  return (
    <SettingsCard testID="mcp-server-access-loading">
      <SettingsRow leading={spinner} hint={t("common.loading")} />
    </SettingsCard>
  );
}

function CredentialsCard({
  model,
  credentials,
  disabled = false,
}: {
  model: McpServerModel;
  credentials: readonly McpServerCredential[];
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <SettingsCard testID="mcp-server-credentials">
      {credentials.length === 0 ? (
        <SettingsRow hint={t("mcpServer.access.empty")} />
      ) : (
        credentials.map((credential) => (
          <CredentialRow
            key={credential.id}
            model={model}
            credential={credential}
            disabled={disabled}
          />
        ))
      )}
    </SettingsCard>
  );
}

function DefaultAccessRow({
  model,
  status,
  disabled = false,
}: {
  model: McpServerModel;
  status: McpServerStatus;
  disabled?: boolean;
}) {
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
      disabled={disabled || choose.isPending}
      error={
        choose.error
          ? t("mcpServer.server.saveFailed", { message: choose.error.message })
          : undefined
      }
      testID="mcp-server-default-access"
    />
  );
}

function describeCredential(credential: McpServerCredential, t: TFunction): string {
  const access = credentialAccess(credential);
  const signedIn: string[] = [];
  if (credential.authKind === "oauth") {
    signedIn.push(t("mcpServer.access.signedIn"));
    if (credential.redirectHost) signedIn.push(credential.redirectHost);
  }
  const parts = [
    ...signedIn,
    access.kind === "preset" ? t(`mcpServer.presets.${access.preset}`) : access.permissions,
    credential.lastUsedAt
      ? t("mcpServer.access.lastUsed", { time: formatTimeAgo(new Date(credential.lastUsedAt)) })
      : t("mcpServer.access.neverUsed"),
  ];
  return parts.join(" · ");
}

function CredentialRow({
  model,
  credential,
  disabled = false,
}: {
  model: McpServerModel;
  credential: McpServerCredential;
  disabled?: boolean;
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
        disabled={disabled || revoke.isPending}
        accessibilityLabel={`${t("mcpServer.access.revoke")} ${credential.label}`}
        testID={`mcp-server-revoke-${credential.id}`}
      >
        {t("mcpServer.access.revoke")}
      </Button>
    </SettingsRow>
  );
}

const styles = StyleSheet.create((theme) => ({
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
}));
