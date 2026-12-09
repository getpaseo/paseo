import { useCallback, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type { HostInstructionWorkspaceOverrides } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { SettingsSection } from "@/components/settings/headings/settings-section";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { useFetchQuery } from "@/data/query";
import { useHostFeature, useHostFeatureAvailability } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHosts,
} from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";
import type { HostProfile } from "@/types/host-connection";

const styles = StyleSheet.create({
  footer: { justifyContent: "flex-end" },
});
const footerRow = [settingsStyles.row, styles.footer];
const emptyWorkspaces: Workspace[] = [];
const emptyOverrides: HostInstructionWorkspaceOverrides = [];
const borderedRow = [settingsStyles.row, settingsStyles.rowBorder];

type Directory = Awaited<ReturnType<DaemonClient["manageHostInstructions"]>>;
interface Workspace {
  id: string;
  name: string;
}

export function HostInstructionsSection({ host }: { host: HostProfile }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(host.serverId);
  const connected = useHostRuntimeIsConnected(host.serverId);
  const supported = useHostFeature(host.serverId, "hostInstructionWorkspacePolicies");
  return (
    <SettingsSection title={t("settings.host.instructions.title")}>
      {client && connected && supported ? (
        <HostInstructionsForm key={host.serverId} host={host} client={client} />
      ) : (
        <Text style={settingsStyles.rowHint}>
          {t(
            connected ? "settings.host.instructions.update" : "settings.host.instructions.offline",
          )}
        </Text>
      )}
    </SettingsSection>
  );
}

async function loadInstructionWorkspaces(client: DaemonClient): Promise<Workspace[]> {
  const workspaces: Workspace[] = [];
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await client.fetchWorkspaces({ page: { limit: 200, cursor } });
    workspaces.push(...entries.map(({ id, name }) => ({ id, name })));
    cursor = pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return workspaces;
}

function findSourcePolicy(directory: Directory | undefined, sourceId: string | undefined) {
  return directory?.hostPolicies?.find((entry) => entry.sourceId === sourceId);
}

function sourceIssue(connected: boolean, supported: boolean | null) {
  if (!connected) return "settings.host.instructions.sourceOffline";
  if (supported === null) return "settings.host.instructions.sourceChecking";
  if (!supported) return "settings.host.instructions.sourceUnsupported";
  return null;
}

type SourceIssue = NonNullable<ReturnType<typeof sourceIssue>>;
type InstructionErrorKey =
  | SourceIssue
  | "settings.host.instructions.changeFailed"
  | "settings.host.instructions.loadFailed"
  | "settings.host.instructions.workspacesFailed";

class SourceHostNotReady extends Error {
  readonly issue: SourceIssue;

  constructor(issue: SourceIssue) {
    super(issue);
    this.issue = issue;
  }
}

function useSourceIssue({
  sourceId,
  directory,
  saved,
}: {
  sourceId: string | undefined;
  directory: Directory | undefined;
  saved: ReturnType<typeof findSourcePolicy>;
}) {
  const connected = useHostRuntimeIsConnected(sourceId ?? "");
  const supported = useHostFeatureAvailability(sourceId, "hostInstructionWorkspacePolicies");
  return sourceId && directory && !saved ? sourceIssue(connected, supported) : null;
}

function instructionErrorKey(errors: {
  mutation: Error | null;
  directory: Error | null;
  workspaces: Error | null;
}): InstructionErrorKey | null {
  if (errors.mutation instanceof SourceHostNotReady) return errors.mutation.issue;
  if (errors.mutation) return "settings.host.instructions.changeFailed";
  if (errors.directory) return "settings.host.instructions.loadFailed";
  if (errors.workspaces) return "settings.host.instructions.workspacesFailed";
  return null;
}

function useInstructionDirectory(serverId: string, client: DaemonClient) {
  const queryClient = useQueryClient();
  const queryKey = ["host-instructions", serverId] as const;
  const {
    mutate,
    isPending: busy,
    error: mutationError,
    reset,
  } = useMutation({
    mutationFn: (operation: () => Promise<unknown>) => operation(),
    onMutate: () => queryClient.cancelQueries({ queryKey }),
    onSettled: async () => {
      await queryClient.cancelQueries({ queryKey });
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  const { data: directory, error: directoryError } = useFetchQuery({
    queryKey,
    queryFn: () => client.manageHostInstructions({ action: "list" }),
    dataShape: "value",
    staleTimeMs: 0,
    gcTime: 0,
    refetchInterval: busy ? false : 4000,
  });
  const { data: workspaces = emptyWorkspaces, error: workspaceError } = useFetchQuery({
    queryKey: ["host-instruction-workspaces", serverId],
    queryFn: () => loadInstructionWorkspaces(client),
    dataShape: "list",
    staleTimeMs: 0,
  });
  return {
    directory,
    workspaces,
    busy,
    errorKey: instructionErrorKey({
      mutation: mutationError,
      directory: directoryError,
      workspaces: workspaceError,
    }),
    mutate,
    reset,
  };
}

function HostInstructionsForm({ host, client }: { host: HostProfile; client: DaemonClient }) {
  const { t } = useTranslation();
  const hosts = useHosts();
  const sources = useMemo(
    () =>
      hosts
        .filter((item) => item.serverId !== host.serverId)
        .map((item) => ({ id: item.serverId, value: item.serverId, label: item.label })),
    [hosts, host.serverId],
  );
  const { directory, workspaces, busy, errorKey, mutate, reset } = useInstructionDirectory(
    host.serverId,
    client,
  );
  const [sourceId, setSourceId] = useState<string>();
  const [draftPolicy, setDraftPolicy] = useState<"ask" | "unattended">();
  const [draftOverrides, setDraftOverrides] = useState<HostInstructionWorkspaceOverrides>();
  const saved = findSourcePolicy(directory, sourceId);
  const issue = useSourceIssue({ sourceId, directory, saved });
  const policy = draftPolicy ?? saved?.policy ?? "ask";
  const workspaceOverrides = draftOverrides ?? saved?.workspaceOverrides ?? emptyOverrides;
  const canEditPolicy = Boolean(directory) && !busy;
  const canSave = canEditPolicy && !issue;

  const hostLabel = (id: string) => hosts.find((item) => item.serverId === id)?.label ?? id;
  const workspaceLabel = (id: string) => workspaces.find((item) => item.id === id)?.name ?? id;
  const runCommand = useCallback(
    (command: Command) => mutate(() => client.manageHostInstructions(command)),
    [mutate, client],
  );
  const selectSource = useCallback(
    (id: string) => {
      setSourceId(id);
      setDraftPolicy(undefined);
      setDraftOverrides(undefined);
      reset();
    },
    [reset],
  );
  const save = useCallback(() => {
    if (!sourceId || !canSave) return;
    mutate(async () => {
      const current = findSourcePolicy(
        await client.manageHostInstructions({ action: "list" }),
        sourceId,
      );
      const source = getHostRuntimeStore().getClient(sourceId);
      const info = source?.getLastServerInfoMessage();
      const currentIssue = sourceIssue(
        source?.isConnected === true,
        info ? info.features?.hostInstructionWorkspacePolicies === true : null,
      );
      if (!current && currentIssue) {
        throw new SourceHostNotReady(currentIssue);
      }
      const canRecover =
        source?.isConnected &&
        source.getLastServerInfoMessage()?.features?.hostInstructionRegistrationRecovery &&
        client.getLastServerInfoMessage()?.features?.hostInstructionRegistrationRecovery;
      const installed =
        current && canRecover
          ? await source.manageHostInstructions({
              action: "has_registration",
              destinationId: host.serverId,
              id: current.id,
            })
          : undefined;
      const { registration } = await client.manageHostInstructions({
        action: "set_policy",
        sourceId,
        policy,
        workspaceOverrides,
        recoverRegistration: installed?.hasRegistration === false,
      });
      if (registration) {
        if (!source) throw new SourceHostNotReady("settings.host.instructions.sourceOffline");
        await source.manageHostInstructions({
          action: "register",
          destinationId: host.serverId,
          offer: registration.offer,
          token: registration.token,
        });
      }
    });
  }, [canSave, client, host.serverId, mutate, policy, sourceId, workspaceOverrides]);

  const policies = useMemo(
    () =>
      (["ask", "unattended"] as const).map((value) => ({
        id: value,
        value,
        label: t(`settings.host.instructions.${value}`),
      })),
    [t],
  );
  const selectedPolicy = policies.find((entry) => entry.id === policy) ?? null;
  const selectedSource = sources.find((entry) => entry.id === sourceId);

  return (
    <View style={settingsStyles.card} testID="host-instructions-section">
      <View style={settingsStyles.row}>
        <View style={settingsStyles.rowContent}>
          <Text style={settingsStyles.rowHint}>{t("settings.host.instructions.help")}</Text>
          <Text style={settingsStyles.rowHint}>{t("settings.host.instructions.trust")}</Text>
          <InstructionFormError errorKey={errorKey} issue={issue} source={selectedSource} />
        </View>
      </View>
      <InstructionSourceField
        destinationLabel={host.label}
        sources={sources}
        selectedSource={selectedSource}
        disabled={busy}
        issue={issue}
        onChange={selectSource}
      />
      <View style={settingsStyles.row}>
        <View style={settingsStyles.rowContent}>
          <SelectField
            triggerTestID="host-instruction-policy"
            label={t("settings.host.instructions.policy")}
            placeholder={t("settings.host.instructions.ask")}
            emptyText={t("settings.host.instructions.ask")}
            value={policy}
            selectedDisplay={selectedPolicy}
            options={policies}
            disabled={!canEditPolicy}
            onChange={setDraftPolicy}
          />
        </View>
      </View>
      {sourceId ? (
        <WorkspaceOverrideFields
          key={sourceId}
          workspaces={workspaces}
          workspaceOverrides={workspaceOverrides}
          busy={!canEditPolicy}
          onChange={setDraftOverrides}
        />
      ) : null}
      <View style={footerRow}>
        <Button disabled={!canSave || !selectedSource} onPress={save}>
          {t("settings.host.instructions.save")}
        </Button>
      </View>
      {directory?.hostPolicies?.map((grant) => (
        <InstructionGrantRow
          key={grant.id}
          grant={grant}
          title={`${hostLabel(grant.sourceId)} → ${host.label}`}
          conversation={t("settings.host.instructions.allWorkspaces")}
          busy={busy}
          onCommand={runCommand}
        />
      ))}
      {directory?.grants?.map((grant) => (
        <InstructionGrantRow
          key={grant.id}
          grant={grant}
          title={`${hostLabel(grant.sourceId)} → ${host.label}`}
          conversation={`${t("settings.host.instructions.legacyConversation")} · ${grant.agentId}`}
          busy={busy}
          onCommand={runCommand}
        />
      ))}
      {directory?.requests?.map((request) => (
        <InstructionRequestRow
          key={`${request.sourceId}/${request.id}`}
          request={request}
          title={`${hostLabel(request.sourceId)} → ${workspaceLabel(request.workspaceId)}`}
          busy={busy}
          onCommand={runCommand}
        />
      ))}
    </View>
  );
}

interface InstructionSourceOption {
  id: string;
  value: string;
  label: string;
}

function InstructionSourceField({
  destinationLabel,
  sources,
  selectedSource,
  disabled,
  issue,
  onChange,
}: {
  destinationLabel: string;
  sources: InstructionSourceOption[];
  selectedSource: InstructionSourceOption | undefined;
  disabled: boolean;
  issue: SourceIssue | null;
  onChange: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={settingsStyles.row}>
      <View style={settingsStyles.rowContent}>
        <SelectField
          triggerTestID="host-instruction-source"
          label={t("settings.host.instructions.source")}
          placeholder={t("settings.host.instructions.source")}
          emptyText={t("settings.host.instructions.noSources")}
          value={selectedSource?.id ?? null}
          selectedDisplay={selectedSource ?? null}
          options={sources}
          disabled={disabled}
          onChange={onChange}
        />
        {selectedSource ? (
          <Text style={settingsStyles.rowHint}>
            {selectedSource.label} → {destinationLabel}
          </Text>
        ) : null}
        {issue && selectedSource ? (
          <Text accessibilityLiveRegion="polite" style={settingsStyles.rowHint}>
            {t(issue, { host: selectedSource.label })}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function InstructionFormError({
  errorKey,
  issue,
  source,
}: {
  errorKey: ReturnType<typeof instructionErrorKey>;
  issue: SourceIssue | null;
  source: InstructionSourceOption | undefined;
}) {
  const { t } = useTranslation();
  if (!errorKey || errorKey === issue) return null;
  return <Text style={settingsStyles.rowError}>{t(errorKey, { host: source?.label })}</Text>;
}

function WorkspaceOverrideFields({
  workspaces,
  workspaceOverrides,
  busy,
  onChange,
}: {
  workspaces: Workspace[];
  workspaceOverrides: HostInstructionWorkspaceOverrides;
  busy: boolean;
  onChange: (value: HostInstructionWorkspaceOverrides) => void;
}) {
  const { t } = useTranslation();
  const [workspaceId, setWorkspaceId] = useState<string>();
  const workspaceOptions = useMemo(
    () => workspaces.map((entry) => ({ id: entry.id, value: entry.id, label: entry.name })),
    [workspaces],
  );
  const workspacePolicies = useMemo(
    () =>
      (["inherit", "ask", "unattended", "blocked"] as const).map((value) => ({
        id: value,
        value,
        label: t(`settings.host.instructions.${value}`),
      })),
    [t],
  );
  const selectedWorkspace = workspaceOptions.find((entry) => entry.id === workspaceId) ?? null;
  const workspacePolicy =
    workspaceOverrides.find((rule) => rule.workspaceId === workspaceId)?.policy ?? "inherit";
  const selectedWorkspacePolicy =
    workspacePolicies.find((entry) => entry.value === workspacePolicy) ?? null;
  const setWorkspacePolicy = useCallback(
    (value: (typeof workspacePolicies)[number]["value"]) => {
      if (!workspaceId) return;
      const others = workspaceOverrides.filter((rule) => rule.workspaceId !== workspaceId);
      onChange(value === "inherit" ? others : [...others, { workspaceId, policy: value }]);
    },
    [onChange, workspaceId, workspaceOverrides],
  );

  return (
    <>
      <View style={settingsStyles.row}>
        <View style={settingsStyles.rowContent}>
          <SelectField
            triggerTestID="host-instruction-workspace"
            label={t("settings.host.instructions.workspace")}
            placeholder={t("settings.host.instructions.chooseWorkspace")}
            emptyText={t("settings.host.instructions.noWorkspaces")}
            value={workspaceId ?? null}
            selectedDisplay={selectedWorkspace}
            options={workspaceOptions}
            searchable
            disabled={busy}
            onChange={setWorkspaceId}
          />
        </View>
      </View>
      {workspaceId ? (
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            <SelectField
              label={t("settings.host.instructions.workspacePolicy")}
              placeholder={t("settings.host.instructions.inherit")}
              emptyText={t("settings.host.instructions.inherit")}
              value={workspacePolicy}
              selectedDisplay={selectedWorkspacePolicy}
              options={workspacePolicies}
              disabled={busy}
              onChange={setWorkspacePolicy}
            />
          </View>
        </View>
      ) : null}
      {workspaceOverrides.length > 0 ? (
        <View style={settingsStyles.row}>
          <View style={settingsStyles.rowContent}>
            {workspaceOverrides.map((rule) => (
              <Text key={rule.workspaceId} style={settingsStyles.rowHint}>
                {workspaceOptions.find((entry) => entry.id === rule.workspaceId)?.label ??
                  rule.workspaceId}{" "}
                · {t(`settings.host.instructions.${rule.policy}`)}
              </Text>
            ))}
          </View>
        </View>
      ) : null}
    </>
  );
}

type Command = Parameters<DaemonClient["manageHostInstructions"]>[0];
type RunCommand = (command: Command) => void;
function InstructionGrantRow({
  grant,
  title,
  conversation,
  busy,
  onCommand,
}: {
  grant: Pick<NonNullable<Directory["grants"]>[number], "id" | "policy">;
  title: string;
  conversation: string;
  busy: boolean;
  onCommand: RunCommand;
}) {
  const { t } = useTranslation();
  const revoke = useCallback(
    () => onCommand({ action: "revoke", id: grant.id }),
    [grant.id, onCommand],
  );
  return (
    <View style={borderedRow}>
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>{title}</Text>
        <Text style={settingsStyles.rowHint}>
          {conversation} · {t(`settings.host.instructions.${grant.policy}`)}
        </Text>
      </View>
      <Button variant="destructive" disabled={busy} onPress={revoke}>
        {t("settings.host.instructions.revoke")}
      </Button>
    </View>
  );
}
function InstructionRequestRow({
  request,
  title,
  busy,
  onCommand,
}: {
  request: NonNullable<Directory["requests"]>[number];
  title: string;
  busy: boolean;
  onCommand: RunCommand;
}) {
  const { t } = useTranslation();
  const { id, sourceId } = request;
  const approve = useCallback(
    () => onCommand({ action: "decide", id, sourceId, approve: true }),
    [id, onCommand, sourceId],
  );
  const deny = useCallback(
    () => onCommand({ action: "decide", id, sourceId, approve: false }),
    [id, onCommand, sourceId],
  );
  return (
    <View style={borderedRow}>
      <View style={settingsStyles.rowContent}>
        <Text style={settingsStyles.rowTitle}>{t("settings.host.instructions.pending")}</Text>
        <Text style={settingsStyles.rowHint}>{title}</Text>
        <Text selectable style={settingsStyles.rowHint}>
          {request.agentTitle ? `${request.agentTitle} · ${request.agentId}` : request.agentId}
        </Text>
        <Text selectable style={settingsStyles.rowTitle}>
          {request.prompt}
        </Text>
      </View>
      <Button variant="secondary" disabled={busy} onPress={deny}>
        {t("settings.host.instructions.deny")}
      </Button>
      <Button disabled={busy} onPress={approve}>
        {t("settings.host.instructions.approve")}
      </Button>
    </View>
  );
}
