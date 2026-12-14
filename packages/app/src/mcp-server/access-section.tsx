import { useCallback, useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  MCP_SERVER_PERMISSION_PRESETS,
  MCP_SERVER_PERMISSION_PRESET_ORDER,
  type McpServerAccess,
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
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { confirmDialog } from "@/utils/confirm-dialog";
import { formatTimeAgo } from "@/utils/time";
import { TokenSheet } from "./grant-sheets";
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
 * Whether clients need a token, the access clients get while they do not, and the tokens that can
 * reach the server.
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
  const [creating, setCreating] = useState(false);
  const createToken = useCallback(() => setCreating(true), []);
  const stopCreating = useCallback(() => setCreating(false), []);

  return (
    <>
      <SettingsSection title={t("mcpServer.auth.section")}>
        <RequireTokensCard model={model} status={status} />
        {status.auth.bearerTokens ? null : <UnauthenticatedAccess model={model} status={status} />}
        <AccessGrants model={model} status={status} access={access} onCreateToken={createToken} />
      </SettingsSection>
      <TokenSheet model={model} visible={creating} onClose={stopCreating} />
    </>
  );
}

function RequireTokensCard({ model, status }: { model: McpServerModel; status: McpServerStatus }) {
  const { t } = useTranslation();
  const configureAuth = useMutation({
    mutationFn: (auth: McpServerConfigureAuthPatch) => model.configure({ auth }),
  });
  const { mutate: mutateAuth } = configureAuth;
  const setBearerTokens = useCallback(
    (bearerTokens: boolean) => mutateAuth({ bearerTokens }),
    [mutateAuth],
  );
  const bearerEnabled =
    configureAuth.isPending && configureAuth.variables?.bearerTokens !== undefined
      ? configureAuth.variables.bearerTokens
      : status.auth.bearerTokens;
  const lockedByTunnel = status.auth.bearerTokens && status.tunnel !== null;

  return (
    <SettingsCard>
      <SettingsSwitch
        label={t("mcpServer.auth.bearerTokens")}
        hint={
          lockedByTunnel
            ? t("mcpServer.auth.bearerTokensTunnelHint")
            : t("mcpServer.auth.bearerTokensHint")
        }
        value={bearerEnabled}
        onValueChange={configureAuth.isPending || lockedByTunnel ? undefined : setBearerTokens}
        disabled={configureAuth.isPending || lockedByTunnel}
        error={
          configureAuth.error
            ? t("mcpServer.server.saveFailed", { message: configureAuth.error.message })
            : undefined
        }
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
}: {
  model: McpServerModel;
  status: McpServerStatus;
  access: McpServerLoad<McpServerAccess>;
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

  const { credentials } = access.value;
  // Tokens stay listed while tokens are off, so the owner can still revoke them.
  const showCredentials = status.auth.bearerTokens || credentials.length > 0;

  return (
    <>
      {status.auth.bearerTokens ? (
        <SettingsCard>
          <SettingsAction
            label={t("mcpServer.access.createToken")}
            hint={t("mcpServer.access.createTokenHint")}
            actionLabel={t("mcpServer.token.create")}
            onPress={onCreateToken}
            testID="mcp-server-create-token"
          />
        </SettingsCard>
      ) : null}
      {showCredentials ? <CredentialsCard model={model} credentials={credentials} /> : null}
    </>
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
}: {
  model: McpServerModel;
  credentials: readonly McpServerCredential[];
}) {
  const { t } = useTranslation();
  return (
    <SettingsCard testID="mcp-server-credentials">
      {credentials.length === 0 ? (
        <SettingsRow hint={t("mcpServer.access.empty")} />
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

function describeCredential(credential: McpServerCredential, t: TFunction): string {
  const access = credentialAccess(credential);
  const parts = [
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
  spinnerColor: {
    color: theme.colors.foregroundMuted,
  },
}));
