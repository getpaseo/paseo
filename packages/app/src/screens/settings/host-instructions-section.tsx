import { useCallback, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import type {
  ActivitySharingPolicy,
  HostInstructionWorkspaceOverrides,
} from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { saveHostInstructionPolicy, saveActivitySharing } from "./save-host-instruction-policy";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { useSettingsRowLayout } from "@/components/settings/row-density";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { useRetainedValue } from "@/hooks/use-retained-value";
import { useHostQuery } from "@/data/host-query";
import { useHostFeature, useHostFeatureAvailability } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHosts,
} from "@/runtime/host-runtime";
import type { HostProfile } from "@/types/host-connection";

const styles = StyleSheet.create((theme) => ({
  actions: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing[2] },
}));
const emptyWorkspaces: Workspace[] = [];
const emptyOverrides: HostInstructionWorkspaceOverrides = [];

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
  const lastClient = useRetainedValue(client, Boolean(client && connected));
  const available = useRetainedValue(supported, connected);
  if (lastClient && available) {
    return (
      <HostInstructionsForm
        key={host.serverId}
        host={host}
        client={lastClient}
        offline={!connected || !client}
      />
    );
  }
  return (
    <SettingsSection title={t("settings.host.instructions.permissions")}>
      <SettingsRow
        hint={t(
          connected ? "settings.host.instructions.update" : "settings.host.instructions.offline",
        )}
      />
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

function useInstructionDirectory(serverId: string, offline: boolean) {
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
  const { data: directory, error: directoryError } = useHostQuery({
    serverId,
    queryKey,
    read: (client) => client.manageHostInstructions({ action: "list" }),
    dataShape: "value",
    staleTimeMs: 0,
    gcTime: 0,
    refetchInterval: busy ? false : 4000,
  });
  const { data: workspaces = emptyWorkspaces, error: workspaceError } = useHostQuery({
    serverId,
    queryKey: ["host-instruction-workspaces", serverId],
    read: (client) => loadInstructionWorkspaces(client),
    dataShape: "list",
    staleTimeMs: 0,
  });
  return {
    directory,
    workspaces,
    busy: offline || busy,
    errorKey: instructionErrorKey({
      mutation: mutationError,
      directory: directoryError,
      workspaces: workspaceError,
    }),
    mutate,
    reset,
  };
}

function HostInstructionsForm({
  host,
  client,
  offline,
}: {
  host: HostProfile;
  client: DaemonClient;
  offline: boolean;
}) {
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
    offline,
  );
  const summarySupported = useRetainedValue(
    useHostFeature(host.serverId, "hostActivitySummary"),
    !offline,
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
      await saveHostInstructionPolicy({
        source: source?.isConnected ? source : null,
        destination: client,
        destinationId: host.serverId,
        command: { action: "set_policy", sourceId, policy, workspaceOverrides },
        existingPolicy: Boolean(current),
      });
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
    <>
      <SettingsSection title={t("settings.host.instructions.permissions")}>
        <SettingsCard testID="host-instructions-section">
          <InstructionPolicyHelp errorKey={errorKey} issue={issue} source={selectedSource} />
          <InstructionSourceField
            destinationLabel={host.label}
            sources={sources}
            selectedSource={selectedSource}
            disabled={busy}
            issue={issue}
            onChange={selectSource}
          />
          <SettingsRow label={t("settings.host.instructions.policy")} controlLayout="fill">
            <SelectField
              field={false}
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
          </SettingsRow>
          {sourceId ? (
            <WorkspaceOverrideFields
              key={sourceId}
              workspaces={workspaces}
              workspaceOverrides={workspaceOverrides}
              busy={!canEditPolicy}
              onChange={setDraftOverrides}
            />
          ) : null}
          <SettingsRow>
            <Button disabled={!canSave || !selectedSource} onPress={save}>
              {t("settings.host.instructions.save")}
            </Button>
          </SettingsRow>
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
        </SettingsCard>
      </SettingsSection>
      {summarySupported && (
        <SettingsSection
          title={t("settings.host.instructions.summaryTitle")}
          testID="host-activity-summary-panel"
        >
          <ActivitySummaryCard
            client={client}
            destinationId={host.serverId}
            sources={sources}
            workspaces={workspaces}
            directory={directory}
            busy={busy}
            mutate={mutate}
            onCommand={runCommand}
          />
        </SettingsSection>
      )}
    </>
  );
}

interface SummaryCardProps {
  client: DaemonClient;
  destinationId: string;
  sources: InstructionSourceOption[];
  workspaces: Workspace[];
  directory: Directory | undefined;
  busy: boolean;
  mutate: (operation: () => Promise<unknown>) => void;
  onCommand: RunCommand;
}
function useSummaryEditor(directory: Directory | undefined, destinationId: string) {
  const grants = directory?.summaryGrants;
  const policies = directory?.summaryPolicies;
  const { t } = useTranslation();
  const [sourceId, setSourceId] = useState<string>();
  const [workspaceId, setWorkspaceId] = useState<string>();
  const supported = useHostFeatureAvailability(sourceId, "hostActivitySummary");
  const receiverPolicies = useHostFeature(destinationId, "hostActivityPolicies");
  const readerPolicies = useHostFeatureAvailability(sourceId, "hostActivityPolicies");
  const usePolicy = receiverPolicies && readerPolicies === true;
  const saved = policies?.find((entry) => entry.sourceId === sourceId);
  const [draft, setDraft] = useState<{ basis: string; policy: ActivitySharingPolicy }>();
  const legacy = useMemo(
    () => grants?.filter((entry) => entry.sourceId === sourceId) ?? [],
    [grants, sourceId],
  );
  const basis = saved?.id ?? legacy.map((entry) => entry.id).join(",");
  const selectReader = useCallback((id: string) => {
    setSourceId(id);
    setDraft(undefined);
    setWorkspaceId(undefined);
  }, []);
  const policy = useMemo<ActivitySharingPolicy>(
    () =>
      draft?.basis === basis
        ? draft.policy
        : (saved?.policy ?? {
            defaultAccess: "off",
            overrides: legacy.map((entry) => ({ workspaceId: entry.workspaceId, access: "allow" })),
          }),
    [draft, basis, saved, legacy],
  );
  const defaultOptions = [
    { id: "off", value: "off", label: t("settings.host.instructions.summaryOff") },
    { id: "all", value: "all", label: t("settings.host.instructions.allWorkspaces") },
  ] as const;
  const overrideOptions = [
    { id: "inherit", value: "inherit", label: t("settings.host.instructions.inherit") },
    { id: "allow", value: "allow", label: t("settings.host.instructions.summaryAllow") },
    { id: "exclude", value: "exclude", label: t("settings.host.instructions.summaryExclude") },
  ] as const;
  const override: "allow" | "exclude" | "inherit" =
    policy.overrides.find((entry) => entry.workspaceId === workspaceId)?.access ?? "inherit";
  const changeDefault = useCallback(
    (defaultAccess: ActivitySharingPolicy["defaultAccess"]) =>
      setDraft({ basis, policy: { ...policy, defaultAccess } }),
    [basis, policy],
  );
  const changeOverride = useCallback(
    (access: "inherit" | "allow" | "exclude") => {
      if (!workspaceId) return;
      const others = policy.overrides.filter((entry) => entry.workspaceId !== workspaceId);
      setDraft({
        basis,
        policy: {
          ...policy,
          overrides: access === "inherit" ? others : [...others, { workspaceId, access }],
        },
      });
    },
    [basis, workspaceId, policy],
  );
  return {
    sourceId,
    workspaceId,
    setWorkspaceId,
    supported,
    usePolicy,
    saved,
    selectReader,
    policy,
    defaultOptions,
    overrideOptions,
    override,
    changeDefault,
    changeOverride,
    grants,
    policies,
  };
}

function useSummarySharing({
  directory,
  destinationId,
  workspaces,
  sources,
  busy,
}: SummaryCardProps) {
  const editor = useSummaryEditor(directory, destinationId);
  const { sourceId, workspaceId, supported, usePolicy, policy, grants, policies, saved } = editor;
  const connected = useHostRuntimeIsConnected(sourceId ?? "");
  const options = useMemo(
    () => workspaces.map(({ id, name }) => ({ id, value: id, label: name })),
    [workspaces],
  );
  const selectedWorkspace = options.find(({ id }) => id === workspaceId);
  const selectedSource = sources.find(({ id }) => id === sourceId);
  const grant = grants?.find(
    (entry) => entry.sourceId === sourceId && entry.workspaceId === workspaceId,
  );
  const ownerActivation = useHostFeature(destinationId, "hostActivityActivation");
  const readerActivation = useHostFeatureAvailability(sourceId, "hostActivityActivation");
  const replacing = usePolicy
    ? Boolean(saved || grants?.some((entry) => entry.sourceId === sourceId))
    : Boolean(grant);
  const needsUpdate = replacing && !(ownerActivation && readerActivation);
  const canShare = Boolean(
    !needsUpdate &&
    grants &&
    sourceId &&
    connected &&
    supported &&
    !busy &&
    (usePolicy
      ? policies &&
        (saved ||
          policy.defaultAccess === "all" ||
          policy.overrides.some((rule) => rule.access === "allow"))
      : selectedWorkspace && !saved),
  );
  return {
    ...editor,
    connected,
    options,
    selectedWorkspace,
    selectedSource,
    grant,
    canShare,
    replacing,
    needsUpdate,
  };
}

function ActivitySummaryCard(props: SummaryCardProps) {
  const { t } = useTranslation();
  const { sources, busy, client, destinationId, mutate, onCommand } = props;
  const editor = useSummarySharing(props);
  const {
    sourceId,
    supported,
    usePolicy,
    selectReader,
    policy,
    overrideOptions,
    grants,
    policies,
    connected,
    options,
    selectedWorkspace,
    selectedSource,
    grant,
    canShare,
  } = editor;
  const legacyAction = grant
    ? "settings.host.instructions.summaryRefresh"
    : "settings.host.instructions.summaryShare";
  const share = useCallback(() => {
    if (!sourceId || !canShare) return;
    mutate(async () => {
      const source = getHostRuntimeStore().getClient(sourceId);
      if (
        !source?.isConnected ||
        !source.getLastServerInfoMessage()?.features?.hostActivitySummary
      ) {
        throw new Error("Activity summary reader unavailable");
      }
      if (usePolicy && !source.getLastServerInfoMessage()?.features?.hostActivityPolicies)
        throw new Error("Activity summary reader unavailable");
      if (!usePolicy && !selectedWorkspace) return;
      await saveActivitySharing({
        destination: client,
        source,
        destinationId,
        replacing: editor.replacing,
        command: usePolicy
          ? { action: "grant_summary_policy", sourceId, policy }
          : { action: "grant_summary", sourceId, workspaceId: selectedWorkspace?.id ?? "" },
      });
    });
  }, [
    canShare,
    client,
    destinationId,
    mutate,
    sourceId,
    editor.replacing,
    usePolicy,
    policy,
    selectedWorkspace,
  ]);

  return (
    <SettingsCard testID="host-activity-summary-section">
      <SettingsRow hint={t("settings.host.instructions.summaryHelp")} />
      <SettingsRow label={t("settings.host.instructions.summaryReader")} controlLayout="fill">
        <SelectField
          field={false}
          triggerTestID="host-activity-summary-reader"
          label={t("settings.host.instructions.summaryReader")}
          placeholder={t("settings.host.instructions.summaryChooseReader")}
          emptyText={t("settings.host.instructions.noSources")}
          value={sourceId ?? null}
          selectedDisplay={selectedSource ?? null}
          options={sources}
          disabled={busy}
          onChange={selectReader}
        />
      </SettingsRow>
      <SummaryPolicyFields editor={editor} busy={busy} />
      {selectedSource && (!connected || supported !== true) && (
        <SettingsRow
          hint={t("settings.host.instructions.summaryReaderUnavailable", {
            host: selectedSource.label,
          })}
        />
      )}
      <SettingsRow>
        <Button disabled={!canShare} onPress={share}>
          {t(usePolicy ? "settings.host.instructions.summarySave" : legacyAction)}
        </Button>
      </SettingsRow>
      {policies?.map((entry) => (
        <ActivitySummaryGrantRow
          key={entry.id}
          id={entry.id}
          reader={sources.find((item) => item.id === entry.sourceId)?.label ?? entry.sourceId}
          workspace={[
            entry.policy.defaultAccess === "all"
              ? t("settings.host.instructions.allWorkspaces")
              : t("settings.host.instructions.summaryOff"),
            ...entry.policy.overrides.map(
              (rule) =>
                `${options.find((item) => item.id === rule.workspaceId)?.label ?? rule.workspaceId} · ${overrideOptions.find((item) => item.id === rule.access)?.label}`,
            ),
          ].join(" · ")}
          busy={busy}
          onCommand={onCommand}
        />
      ))}
      {grants?.map((entry) => (
        <ActivitySummaryGrantRow
          key={entry.id}
          id={entry.id}
          reader={sources.find(({ id }) => id === entry.sourceId)?.label ?? entry.sourceId}
          workspace={options.find(({ id }) => id === entry.workspaceId)?.label ?? entry.workspaceId}
          busy={busy}
          onCommand={onCommand}
        />
      ))}
    </SettingsCard>
  );
}

function SummaryPolicyFields({
  editor,
  busy,
}: {
  editor: ReturnType<typeof useSummarySharing>;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const {
    workspaceId,
    setWorkspaceId,
    supported,
    usePolicy,
    policy,
    defaultOptions,
    overrideOptions,
    override,
    changeDefault,
    changeOverride,
    policies,
    options,
    selectedWorkspace,
    selectedSource,
  } = editor;
  return (
    <>
      {usePolicy && (
        <SettingsRow
          label={t("settings.host.instructions.summaryDefault")}
          controlLayout="fill"
          hint={t("settings.host.instructions.summaryScope")}
        >
          <SelectField
            field={false}
            triggerTestID="host-summary-default"
            label={t("settings.host.instructions.summaryDefault")}
            placeholder={t("settings.host.instructions.summaryOff")}
            emptyText={t("settings.host.instructions.summaryOff")}
            value={policy.defaultAccess}
            selectedDisplay={
              defaultOptions.find((entry) => entry.id === policy.defaultAccess) ?? null
            }
            options={[...defaultOptions]}
            disabled={busy || !policies}
            onChange={changeDefault}
          />
        </SettingsRow>
      )}
      {editor.needsUpdate && (
        <SettingsRow hint={t("settings.host.instructions.summaryUpdateRequired")} />
      )}
      {selectedSource && supported && !usePolicy && !editor.needsUpdate && (
        <SettingsRow hint={t("settings.host.instructions.summaryUpdate")} />
      )}
      <SettingsRow
        label={t(
          usePolicy
            ? "settings.host.instructions.workspace"
            : "settings.host.instructions.summaryWorkspace",
        )}
        controlLayout="fill"
      >
        <SelectField
          field={false}
          triggerTestID="host-activity-summary-workspace"
          label={t("settings.host.instructions.summaryWorkspace")}
          placeholder={t("settings.host.instructions.chooseWorkspace")}
          emptyText={t("settings.host.instructions.noWorkspaces")}
          value={workspaceId ?? null}
          selectedDisplay={selectedWorkspace ?? null}
          options={options}
          searchable
          disabled={busy}
          onChange={setWorkspaceId}
        />
      </SettingsRow>
      {usePolicy && selectedWorkspace && (
        <SettingsRow label={t("settings.host.instructions.summaryOverride")} controlLayout="fill">
          <SelectField
            field={false}
            triggerTestID="host-summary-override"
            label={t("settings.host.instructions.summaryOverride")}
            placeholder={t("settings.host.instructions.inherit")}
            emptyText={t("settings.host.instructions.inherit")}
            value={override}
            selectedDisplay={overrideOptions.find((entry) => entry.id === override) ?? null}
            options={[...overrideOptions]}
            disabled={busy || !policies}
            onChange={changeOverride}
          />
        </SettingsRow>
      )}
      {usePolicy &&
        policy.overrides.map((rule) => (
          <SettingsRow
            key={rule.workspaceId}
            hint={`${options.find((entry) => entry.id === rule.workspaceId)?.label ?? rule.workspaceId} · ${overrideOptions.find((entry) => entry.id === rule.access)?.label}`}
          />
        ))}
    </>
  );
}

function ActivitySummaryGrantRow({
  id,
  reader,
  workspace,
  busy,
  onCommand,
}: {
  id: string;
  reader: string;
  workspace: string;
  busy: boolean;
  onCommand: RunCommand;
}) {
  const { t } = useTranslation();
  const revoke = useCallback(() => onCommand({ action: "revoke_summary", id }), [id, onCommand]);
  return (
    <SettingsRow label={reader} hint={workspace}>
      <Button variant="destructive" disabled={busy} onPress={revoke}>
        {t("settings.host.instructions.revoke")}
      </Button>
    </SettingsRow>
  );
}

interface InstructionSourceOption {
  id: string;
  value: string;
  label: string;
}

function InstructionPolicyHelp({
  errorKey,
  issue,
  source,
}: {
  errorKey: InstructionErrorKey | null;
  issue: SourceIssue | null;
  source: InstructionSourceOption | undefined;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      label={t("settings.host.instructions.title")}
      hint={[t("settings.host.instructions.help"), t("settings.host.instructions.trust")].join(
        "\n",
      )}
      error={errorKey && errorKey !== issue ? t(errorKey, { host: source?.label }) : undefined}
    />
  );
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
  const layout = useSettingsRowLayout();
  return (
    <SettingsRow
      label={t("settings.host.instructions.source")}
      controlLayout="fill"
      hint={
        selectedSource && (
          <>
            <Text style={layout.hint}>
              {selectedSource.label} → {destinationLabel}
            </Text>
            {issue && (
              <Text accessibilityLiveRegion="polite" style={layout.hint}>
                {t(issue, { host: selectedSource.label })}
              </Text>
            )}
          </>
        )
      }
    >
      <SelectField
        field={false}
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
    </SettingsRow>
  );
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
      <SettingsRow label={t("settings.host.instructions.workspace")} controlLayout="fill">
        <SelectField
          field={false}
          triggerTestID="host-instruction-workspace"
          label={t("settings.host.instructions.workspace")}
          placeholder={t("settings.host.instructions.chooseWorkspace")}
          emptyText={t("settings.host.instructions.noWorkspaces")}
          value={workspaceId ?? null}
          selectedDisplay={selectedWorkspace ?? null}
          options={workspaceOptions}
          searchable
          disabled={busy}
          onChange={setWorkspaceId}
        />
      </SettingsRow>
      {workspaceId ? (
        <SettingsRow label={t("settings.host.instructions.workspacePolicy")} controlLayout="fill">
          <SelectField
            field={false}
            label={t("settings.host.instructions.workspacePolicy")}
            placeholder={t("settings.host.instructions.inherit")}
            emptyText={t("settings.host.instructions.inherit")}
            value={workspacePolicy}
            selectedDisplay={selectedWorkspacePolicy}
            options={workspacePolicies}
            disabled={busy}
            onChange={setWorkspacePolicy}
          />
        </SettingsRow>
      ) : null}
      {workspaceOverrides.map((rule) => (
        <SettingsRow
          key={rule.workspaceId}
          hint={`${workspaceOptions.find((entry) => entry.id === rule.workspaceId)?.label ?? rule.workspaceId} · ${t(`settings.host.instructions.${rule.policy}`)}`}
        />
      ))}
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
    <SettingsRow
      label={title}
      hint={`${conversation} · ${t(`settings.host.instructions.${grant.policy}`)}`}
    >
      <Button variant="destructive" disabled={busy} onPress={revoke}>
        {t("settings.host.instructions.revoke")}
      </Button>
    </SettingsRow>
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
  const layout = useSettingsRowLayout();
  return (
    <SettingsRow
      label={t("settings.host.instructions.pending")}
      hint={
        <>
          <Text style={layout.hint}>{title}</Text>
          <Text selectable style={layout.hint}>
            {request.agentTitle ? `${request.agentTitle} · ${request.agentId}` : request.agentId}
          </Text>
          <Text selectable style={layout.title}>
            {request.prompt}
          </Text>
        </>
      }
    >
      <View style={styles.actions}>
        <Button variant="secondary" disabled={busy} onPress={deny}>
          {t("settings.host.instructions.deny")}
        </Button>
        <Button disabled={busy} onPress={approve}>
          {t("settings.host.instructions.approve")}
        </Button>
      </View>
    </SettingsRow>
  );
}
