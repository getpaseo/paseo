import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Copy from "lucide-react-native/icons/copy";
import { openRecoveryStore } from "./recovery";
import { openAuthenticationUrl, copyAuthenticationValue } from "./actions";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AuthAttempt, AuthStep, AuthSource } from "@getpaseo/protocol/authentication";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { ScrollableCodeSurface } from "@/components/ui/scrollable-code-surface";
import { SelectField } from "@/components/ui/select-field";
import { StatusBadge } from "@/components/ui/status-badge";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useIsCompactFormFactor } from "@/constants/layout";
import { getOrCreateClientId } from "@/utils/client-id";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  openAuthentication,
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
  const supported = useHostFeature(serverId, "pluginAuthentication");
  const client = useHostRuntimeClient(serverId);
  if (!entry.authentication) return null;
  if (!supported) {
    return (
      <Alert
        description={
          client
            ? "Update the host to manage this provider's account"
            : "Host offline. Reconnect to manage this account."
        }
      />
    );
  }
  return (
    <Account
      key={`${serverId}:${entry.authentication.sourceId}:${entry.authentication.credentialType ?? ""}`}
      client={client}
      serverId={serverId}
      entry={entry}
      link={entry.authentication}
    />
  );
}
function Account({
  client,
  serverId,
  entry,
  link,
}: {
  client: DaemonClient | null;
  serverId: string;
  entry: ProviderSnapshotEntry;
  link: NonNullable<ProviderSnapshotEntry["authentication"]>;
}) {
  const [model, setModel] = useState<AuthenticationModel | null>(null);
  useEffect(() => {
    const key = getOrCreateClientId().then(
      (id) => `@paseo:authentication-attempt:${JSON.stringify([serverId, id, link.sourceId])}`,
    );
    const opened = openAuthentication(link.sourceId, link.credentialType, {
      client: null,
      attempts: openRecoveryStore(AsyncStorage, key),
      confirmMutation: (operation) =>
        confirmDialog({
          title: operation === "revoke" ? "Revoke account access?" : "Disconnect account?",
          message:
            operation === "revoke"
              ? "Revokes access remotely and disconnects after confirmation."
              : "Clears this source's saved login. Running sessions can retain credentials already issued to them.",
          confirmLabel: operation === "revoke" ? "Revoke" : "Disconnect",
          destructive: true,
        }),
      openUrl: openAuthenticationUrl,
      copy: copyAuthenticationValue,
    });
    setModel(opened);
    return () => opened.close();
  }, [serverId, link.sourceId, link.credentialType]);
  useEffect(() => {
    model?.attachClient(client);
  }, [client, model]);
  if (!model) {
    return client ? (
      <Text style={styles.muted}>Checking account...</Text>
    ) : (
      <Alert description="Host offline. Reconnect to manage this account." />
    );
  }
  return <AccountView model={model} entry={entry} />;
}
function accountViewFlags(state: AuthenticationState) {
  const envOverride = isEnvOverrideStatus(state.source?.status);
  const activeAttempt = isActiveAttempt(state.attempt);
  const notice =
    state.notice && !(envOverride && state.notice.kind !== "error") ? state.notice : null;
  const attempt = state.attempt && (!envOverride || activeAttempt) ? state.attempt : null;
  const controlsSource = !activeAttempt ? state.source : null;
  return {
    disabled: !state.online || !!state.pending || state.recovering,
    showOfflinePlaceholder: !state.online && !state.sourcesLoaded && !state.attempt,
    notice,
    attempt,
    controlsSource,
  };
}

function AccountView({
  model,
  entry,
}: {
  model: AuthenticationModel;
  entry: ProviderSnapshotEntry;
}) {
  const state = useSyncExternalStore(model.subscribe, model.getState);
  const compact = useIsCompactFormFactor();
  const size = compact ? "md" : "sm";
  const { disabled, showOfflinePlaceholder, notice, attempt, controlsSource } =
    accountViewFlags(state);
  if (showOfflinePlaceholder) {
    return <Alert description="Host offline. Reconnect to manage this account." />;
  }
  return (
    <SettingsSection title={state.source?.label ?? "Provider account"}>
      <View style={styles.content}>
        <AccountStatus state={state} providerReady={entry.status === "ready"} />
        {notice ? <Alert variant={notice.kind} description={notice.message} /> : null}
        {state.pending ? (
          <Text style={styles.muted} accessibilityLiveRegion="polite">
            {state.pending}...
          </Text>
        ) : null}
        {state.recovering ? <Text style={styles.muted}>Restoring sign-in...</Text> : null}
        {attempt ? (
          <AttemptView
            model={model}
            state={state}
            attempt={attempt}
            size={size}
            disabled={disabled}
          />
        ) : null}
        {controlsSource ? (
          <SourceControls
            model={model}
            source={controlsSource}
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
  const source = state.source;
  const envOverride = isEnvOverrideStatus(source?.status);
  const envKey = source?.status.status === "connected" ? source.status.envKey : undefined;
  return (
    <>
      <View style={styles.statusRow}>
        <Text style={styles.text}>{accountStatus(state)}</Text>
        {envOverride ? <StatusBadge variant="muted" label="Environment override" /> : null}
      </View>
      {envOverride ? (
        <Text style={styles.muted}>
          {envKey
            ? `Clear ${envKey} in the host environment to manage sign-in here`
            : "Clear this variable in the host environment to manage sign-in here"}
        </Text>
      ) : null}
      {providerReady && source?.status.status !== "connected" ? (
        <Text style={styles.muted}>
          Provider available with its effective configuration; source sign-in is optional
        </Text>
      ) : null}
      {!state.online ? (
        <Alert description="Host offline. Reconnect to continue this sign-in." />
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
  if (source.status.status === "unavailable" || isEnvOverrideStatus(source.status)) return null;
  let signInLabel = state.attempt ? "Retry sign-in" : "Sign in";
  if (state.attempt?.state === "succeeded") signInLabel = "Sign in again";
  return (
    <>
      {source.methods.length > 1 ? (
        <SelectField
          label="Sign-in method"
          value={state.methodId}
          selectedDisplay={source.methods.find((method) => method.id === state.methodId) ?? null}
          options={source.methods.map((method) => ({ ...method, value: method.id }))}
          onChange={model.selectMethod}
          placeholder="Choose a method"
          emptyText="No sign-in methods"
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
              Disconnect
            </Button>
            {source.supportsRevoke ? (
              <Button size={size} variant="outline" disabled={disabled} onPress={model.revoke}>
                Revoke
              </Button>
            ) : null}
          </>
        ) : null}
      </View>
    </>
  );
}
function actionValue(action: AuthStep["actions"][number]): string {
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

function actionKey(action: AuthStep["actions"][number], index: number): string {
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

function StepAction({
  model,
  action,
  disabled,
  size,
}: ViewProps & { action: AuthStep["actions"][number] }) {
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
              Copy link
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
            Copy code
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
              Copy command
            </Button>
          </View>
        </View>
      );
    default:
      return null;
  }
}
function AttemptView({
  model,
  state,
  attempt,
  size,
  disabled,
}: ViewProps & { state: AuthenticationState; attempt: AuthAttempt }) {
  const active = isActiveAttempt(attempt);
  return (
    <View style={styles.content}>
      <Text style={styles.text} accessibilityLiveRegion="polite">
        {attemptLabels[attempt.state]}
      </Text>
      {attempt.error ? <Alert variant="error" description={attempt.error} /> : null}
      {active && attempt.step ? (
        <>
          <Text style={styles.text}>{attempt.step.message}</Text>
          {attempt.step.actions.map((action, index) => (
            <StepAction
              key={actionKey(action, index)}
              model={model}
              action={action}
              size={size}
              disabled={disabled}
            />
          ))}
        </>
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
            Cancel sign-in
          </Button>
          <Button size={size} variant="outline" disabled={disabled} onPress={model.reobserve}>
            Check sign-in status
          </Button>
        </View>
      ) : null}
    </View>
  );
}
const attemptLabels = {
  starting: "Starting sign-in...",
  waiting: "Signing in...",
  finishing: "Finishing...",
  succeeded: "Sign-in complete",
  failed: "Sign-in failed",
  cancelled: "Sign-in cancelled",
  expired: "Sign-in expired",
};
function accountStatus(state: AuthenticationState) {
  if (!state.sourcesLoaded) return "Checking account...";
  const source = state.source;
  if (!source) return "Authentication source unavailable";
  switch (source.status.status) {
    case "connected":
      if (source.status.via === "env_override") {
        const via = source.status.envKey
          ? `Connected via ${source.status.envKey}`
          : "Connected via environment variable";
        return source.status.accountLabel ? `${via} · ${source.status.accountLabel}` : via;
      }
      return source.status.accountLabel ? `Connected · ${source.status.accountLabel}` : "Connected";
    case "sign_in_required":
      return source.status.reason === "missing" ? "Signed out" : "Sign in again";
    case "error":
      return "Unable to check account";
    case "unavailable":
      return "Authentication source unavailable";
  }
}
function Answer({
  model,
  prompt,
  disabled,
  size,
}: ViewProps & { prompt: { id: string; label: string; secret: boolean } }) {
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
        Submit answer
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
