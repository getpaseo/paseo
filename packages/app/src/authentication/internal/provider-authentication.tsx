import type { TFunction } from "i18next";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Copy from "lucide-react-native/icons/copy";
import { openRecoveryStore } from "./recovery";
import { openAuthenticationUrl, copyAuthenticationValue } from "./actions";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import {
  parseAuthAttemptState,
  readAuthStep,
  type AuthAction,
  type AuthAttempt,
  type AuthSource,
} from "@getpaseo/protocol/authentication";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { SelectField } from "@/components/ui/select-field";
import { StatusBadge } from "@/components/ui/status-badge";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { useHostFeatureAvailability } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { useIsCompactFormFactor } from "@/constants/layout";
import { i18n } from "@/i18n/i18next";
import { getOrCreateClientId } from "@/utils/client-id";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  openAuthentication,
  PENDING,
  isActiveAttempt,
  isEnvOverrideStatus,
  canCancelAttempt,
  type AuthenticationModel,
  type AuthenticationState,
} from "./model";

type Size = "sm" | "md";
interface ViewProps {
  model: AuthenticationModel;
  size: Size;
  disabled: boolean;
}

/** The linked account section of a provider's detail. Mounted only while the detail is shown. */
export function ProviderAuthentication({
  serverId,
  entry,
}: {
  serverId: string;
  entry: ProviderSnapshotEntry;
}) {
  const { t } = useTranslation();
  const availability = useHostFeatureAvailability(serverId, "pluginAuthentication");
  const client = useHostRuntimeClient(serverId);
  const accountScope = useSessionStore((state) => {
    const info = state.sessions[serverId]?.serverInfo;
    const accountId = info?.currentAccount?.id ?? null;
    const credentialId = info?.currentCredentialId ?? null;
    return accountId || credentialId ? JSON.stringify([accountId, credentialId]) : "";
  });
  if (!entry.authentication) return null;
  if (availability === false) {
    return <Alert description={t("settings.providers.authentication.updateHost")} />;
  }
  return (
    <Account
      key={`${serverId}:${accountScope}:${entry.authentication.sourceId}:${entry.authentication.credentialType ?? ""}`}
      client={client}
      serverId={serverId}
      accountScope={accountScope}
      entry={entry}
      link={entry.authentication}
    />
  );
}
function Account({
  client,
  serverId,
  accountScope,
  entry,
  link,
}: {
  client: DaemonClient | null;
  serverId: string;
  accountScope: string;
  entry: ProviderSnapshotEntry;
  link: NonNullable<ProviderSnapshotEntry["authentication"]>;
}) {
  const { t } = useTranslation();
  const [model, setModel] = useState<AuthenticationModel | null>(null);
  const clientRef = useRef(client);
  clientRef.current = client;
  useEffect(() => {
    const key = getOrCreateClientId().then(
      (id) =>
        `@paseo:authentication-attempt:${JSON.stringify(
          accountScope
            ? [serverId, id, link.sourceId, accountScope]
            : [serverId, id, link.sourceId],
        )}`,
    );
    const opened = openAuthentication(link.sourceId, link.credentialType, {
      client: clientRef.current,
      attempts: openRecoveryStore(AsyncStorage, key),
      confirmMutation: (operation) =>
        confirmDialog({
          title: i18n.t(
            operation === "revoke"
              ? "settings.providers.authentication.revokeTitle"
              : "settings.providers.authentication.disconnectTitle",
          ),
          message: i18n.t(
            operation === "revoke"
              ? "settings.providers.authentication.revokeMessage"
              : "settings.providers.authentication.disconnectMessage",
          ),
          confirmLabel: i18n.t(
            operation === "revoke"
              ? "settings.providers.authentication.revoke"
              : "settings.providers.authentication.disconnect",
          ),
          cancelLabel: i18n.t("common.actions.cancel"),
          destructive: true,
        }),
      openUrl: openAuthenticationUrl,
      copy: copyAuthenticationValue,
    });
    setModel(opened);
    return () => opened.close();
  }, [serverId, accountScope, link.sourceId, link.credentialType]);
  useEffect(() => {
    model?.attachClient(client);
  }, [model, client]);
  return model ? (
    <AccountView model={model} entry={entry} />
  ) : (
    <Text style={styles.muted}>{t("settings.providers.authentication.checking")}</Text>
  );
}
const pendingLabels = {
  [PENDING.start]: "settings.providers.authentication.attempt.starting",
  [PENDING.submit]: "settings.providers.authentication.submitting",
  [PENDING.cancel]: "settings.providers.authentication.cancelling",
  [PENDING.disconnect]: "settings.providers.authentication.disconnecting",
  [PENDING.revoke]: "settings.providers.authentication.revoking",
  [PENDING.openLink]: "settings.providers.authentication.openingLink",
  [PENDING.copy]: "settings.providers.authentication.copying",
} as const;
function AccountView({
  model,
  entry,
}: {
  model: AuthenticationModel;
  entry: ProviderSnapshotEntry;
}) {
  const { t } = useTranslation();
  const state = useSyncExternalStore(model.subscribe, model.getState);
  const compact = useIsCompactFormFactor();
  const size = compact ? "md" : "sm";
  const disabled = !state.online || !!state.pending || state.recovering;
  return (
    <SettingsSection title={state.source?.label ?? t("settings.providers.authentication.title")}>
      <View style={styles.content}>
        <AccountStatus state={state} providerReady={entry.status === "ready"} />
        {state.notice &&
        !(isEnvOverrideStatus(state.source?.status) && state.notice.kind !== "error") ? (
          <Alert variant={state.notice.kind} description={state.notice.message} />
        ) : null}
        {state.pending ? (
          <Text style={styles.muted} accessibilityLiveRegion="polite">
            {t(pendingLabels[state.pending])}
          </Text>
        ) : null}
        {state.recovering ? (
          <Text style={styles.muted}>{t("settings.providers.authentication.restoring")}</Text>
        ) : null}
        {state.attempt &&
        (!isEnvOverrideStatus(state.source?.status) || isActiveAttempt(state.attempt)) ? (
          <AttemptView
            model={model}
            state={state}
            attempt={state.attempt}
            size={size}
            disabled={disabled}
          />
        ) : null}
        {!isActiveAttempt(state.attempt) && state.source ? (
          <SourceControls
            model={model}
            source={state.source}
            state={state}
            size={size}
            disabled={disabled}
          />
        ) : null}
      </View>
    </SettingsSection>
  );
}
function AccountStatus({
  state,
  providerReady,
}: {
  state: AuthenticationState;
  providerReady: boolean;
}) {
  const { t } = useTranslation();
  if (!state.online && !state.sourcesLoaded && !state.attempt) {
    return <Alert description={t("settings.providers.authentication.offlineAccount")} />;
  }
  const source = state.source;
  const envOverride = isEnvOverrideStatus(source?.status);
  const envKey = source?.status.status === "connected" ? source.status.envKey : undefined;
  return (
    <>
      <View style={styles.statusRow}>
        <Text style={styles.text}>{accountStatus(t, state)}</Text>
        {envOverride ? (
          <StatusBadge variant="muted" label={t("settings.providers.authentication.envOverride")} />
        ) : null}
      </View>
      {envOverride ? (
        <Text style={styles.muted}>
          {envKey
            ? t("settings.providers.authentication.clearEnvKey", { envKey })
            : t("settings.providers.authentication.clearEnvVariable")}
        </Text>
      ) : null}
      {providerReady && source?.status.status !== "connected" ? (
        <Text style={styles.muted}>{t("settings.providers.authentication.signInOptional")}</Text>
      ) : null}
      {!state.online ? (
        <Alert description={t("settings.providers.authentication.offlineSignIn")} />
      ) : null}
      {source && (source.status.status === "error" || source.status.status === "unavailable") ? (
        <Alert variant="error" description={source.status.message} />
      ) : null}
    </>
  );
}
function SourceControls({
  model,
  source,
  state,
  size,
  disabled,
}: ViewProps & { source: AuthSource; state: AuthenticationState }) {
  const { t } = useTranslation();
  if (source.status.status === "unavailable" || isEnvOverrideStatus(source.status)) return null;
  let signInLabel = state.attempt
    ? t("settings.providers.authentication.retrySignIn")
    : t("settings.providers.authentication.signIn");
  if (state.attempt?.state === "succeeded")
    signInLabel = t("settings.providers.authentication.signInAgain");
  return (
    <>
      {source.methods.length > 1 ? (
        <SelectField
          label={t("settings.providers.authentication.method")}
          value={state.methodId}
          selectedDisplay={source.methods.find((method) => method.id === state.methodId) ?? null}
          options={source.methods.map((method) => ({ ...method, value: method.id }))}
          onChange={model.selectMethod}
          placeholder={t("settings.providers.authentication.chooseMethod")}
          emptyText={t("settings.providers.authentication.noMethods")}
          searchable={false}
          disabled={disabled}
          size={size}
        />
      ) : null}
      <View style={styles.actions}>
        <Button
          size={size}
          variant="outline"
          disabled={disabled || !state.methodId}
          onPress={model.start}
        >
          {signInLabel}
        </Button>
        {source.status.status === "connected" ? (
          <>
            <Button size={size} variant="outline" disabled={disabled} onPress={model.disconnect}>
              {t("settings.providers.authentication.disconnect")}
            </Button>
            {source.supportsRevoke ? (
              <Button size={size} variant="outline" disabled={disabled} onPress={model.revoke}>
                {t("settings.providers.authentication.revoke")}
              </Button>
            ) : null}
          </>
        ) : null}
      </View>
    </>
  );
}
function actionValue(action: AuthAction): string {
  switch (action.type) {
    case "open_url":
      return action.url;
    case "show_code":
      return action.code;
    case "copy_command":
      return action.command;
    default:
      return "";
  }
}

function actionKey(action: AuthAction, index: number): string {
  switch (action.type) {
    case "open_url":
      return `open_url:${action.url}:${index}`;
    case "show_code":
      return `show_code:${action.code}:${index}`;
    case "copy_command":
      return `copy_command:${action.command}:${index}`;
    default:
      return `unknown:${index}`;
  }
}

function StepAction({ model, action, disabled, size }: ViewProps & { action: AuthAction }) {
  const { t } = useTranslation();
  const value = actionValue(action);
  const open = useCallback(() => {
    void model.openUrl(value);
  }, [model, value]);
  const copy = useCallback(() => {
    void model.copy(value);
  }, [model, value]);
  switch (action.type) {
    case "open_url":
      return (
        <View style={styles.content}>
          <Text selectable style={styles.muted}>
            {action.url}
          </Text>
          <View style={styles.actions}>
            <Button size={size} variant="outline" disabled={disabled} onPress={open}>
              {action.label}
            </Button>
            <Button size={size} variant="outline" disabled={disabled} onPress={copy}>
              {t("settings.providers.authentication.copyLink")}
            </Button>
          </View>
        </View>
      );
    case "show_code":
      return (
        <View style={styles.content}>
          <Text style={styles.muted}>{action.instruction}</Text>
          <Text selectable style={styles.code}>
            {action.code}
          </Text>
          <Button size={size} variant="outline" disabled={disabled} onPress={copy}>
            {t("settings.providers.authentication.copyCode")}
          </Button>
        </View>
      );
    case "copy_command":
      return (
        <View style={styles.content}>
          <Text style={styles.muted}>{action.label}</Text>
          <ScrollableCodeSurface tone="surface1" horizontal>
            {action.command}
          </ScrollableCodeSurface>
          <View style={styles.actions}>
            <Button
              size={size}
              variant="outline"
              leftIcon={Copy}
              disabled={disabled}
              onPress={copy}
            >
              {t("settings.providers.authentication.copyCommand")}
            </Button>
          </View>
        </View>
      );
    default:
      return null;
  }
}
function Step({ model, attempt, size, disabled }: ViewProps & { attempt: AuthAttempt }) {
  const { t } = useTranslation();
  const { actions, needsUpdate } = readAuthStep(attempt);
  return (
    <>
      <Text style={styles.text}>{attempt.step?.message}</Text>
      {needsUpdate ? (
        <Text style={styles.muted}>{t("settings.providers.authentication.updateApp")}</Text>
      ) : null}
      {actions.map((action, index) => (
        <StepAction
          key={actionKey(action, index)}
          model={model}
          action={action}
          size={size}
          disabled={disabled}
        />
      ))}
    </>
  );
}
function AttemptView({
  model,
  state,
  attempt,
  size,
  disabled,
}: ViewProps & { state: AuthenticationState; attempt: AuthAttempt }) {
  const { t } = useTranslation();
  const active = isActiveAttempt(attempt);
  return (
    <View style={styles.content}>
      <Text style={styles.text} accessibilityLiveRegion="polite">
        {t(`settings.providers.authentication.attempt.${parseAuthAttemptState(attempt.state)}`)}
      </Text>
      {attempt.error ? <Alert variant="error" description={attempt.error} /> : null}
      {active && attempt.step ? (
        <Step model={model} attempt={attempt} size={size} disabled={disabled} />
      ) : null}
      {active && attempt.prompt ? (
        <Answer
          key={`${attempt.id}:${attempt.prompt.id}:${state.submittedPrompt}`}
          model={model}
          prompt={attempt.prompt}
          disabled={disabled || state.submittedPrompt === attempt.prompt.id}
          size={size}
        />
      ) : null}
      {active || attempt.state === "failed" ? (
        <View style={styles.actions}>
          <Button
            size={size}
            variant="outline"
            disabled={!canCancelAttempt(state)}
            onPress={model.cancel}
          >
            {t("settings.providers.authentication.cancelSignIn")}
          </Button>
          <Button size={size} variant="outline" disabled={disabled} onPress={model.reobserve}>
            {t("settings.providers.authentication.checkSignIn")}
          </Button>
        </View>
      ) : null}
    </View>
  );
}
function accountStatus(t: TFunction, state: AuthenticationState) {
  if (!state.sourcesLoaded) return t("settings.providers.authentication.checking");
  const source = state.source;
  if (!source) return t("settings.providers.authentication.sourceUnavailable");
  switch (source.status.status) {
    case "connected":
      if (source.status.via === "env_override") {
        const via = source.status.envKey
          ? t("settings.providers.authentication.viaEnvKey", { envKey: source.status.envKey })
          : t("settings.providers.authentication.viaEnvVariable");
        return source.status.accountLabel ? `${via} · ${source.status.accountLabel}` : via;
      }
      return source.status.accountLabel
        ? t("settings.providers.authentication.connectedAccount", {
            account: source.status.accountLabel,
          })
        : t("settings.providers.authentication.connected");
    case "sign_in_required":
      return source.status.reason === "missing"
        ? t("settings.providers.authentication.signedOut")
        : t("settings.providers.authentication.signInAgain");
    case "error":
      return t("settings.providers.authentication.checkFailed");
    case "unavailable":
      return t("settings.providers.authentication.sourceUnavailable");
  }
}
function Answer({
  model,
  prompt,
  disabled,
  size,
}: ViewProps & { prompt: { id: string; label: string; secret: boolean } }) {
  const { t } = useTranslation();
  const [answer, setAnswer] = useState("");
  const submit = useCallback(() => {
    const value = answer;
    setAnswer("");
    void model.submit(prompt.id, value);
  }, [answer, model, prompt.id]);
  return (
    <Field label={prompt.label}>
      <FormTextInput
        size={size}
        accessibilityLabel={prompt.label}
        secureTextEntry={prompt.secret}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        onChangeText={setAnswer}
      />
      <Button size={size} disabled={disabled || !answer} onPress={submit}>
        {t("settings.providers.authentication.submit")}
      </Button>
    </Field>
  );
}
const styles = StyleSheet.create((theme) => ({
  content: { gap: theme.spacing[3] },
  statusRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  muted: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  code: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
  },
}));
