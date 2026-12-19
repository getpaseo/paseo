import AsyncStorage from "@react-native-async-storage/async-storage";
import { router } from "expo-router";
import type {
  PluginAgentLaunchEvent,
  PluginAgentLaunchOpenResult,
  PluginAgentLaunchRequest,
} from "@getpaseo/plugin/client";
import { z } from "zod";
import {
  buildDraftStoreKey,
  buildNewWorkspaceDraftKey,
  generateDraftId,
} from "@/stores/draft-keys";
import { useDraftStore, type AgentLaunchDraftMetadata } from "@/stores/draft-store";
import { AgentLaunchDraftMetadataSchema } from "@/stores/draft-store/state";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { getOrCreateClientId } from "@/utils/client-id";
import { buildNewWorkspaceRoute } from "@/utils/host-routes";

const JOURNAL_PREFIX = "@paseo:plugin-agent-launch:v1:";
export const AGENT_LAUNCH_TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const AGENT_LAUNCH_JOURNAL_ENTRY_LIMIT = 128;
export const LAUNCH_OUTCOME_UNKNOWN_MESSAGE =
  "This launch may already have created an agent. Check status before retrying.";

const JournalSchema = AgentLaunchDraftMetadataSchema.extend({
  schemaVersion: z.literal(1),
  clientInstanceId: z.string(),
  title: z.string().optional(),
  seedPrompt: z.string().optional(),
  phase: z.string(),
  journalVersion: z.number().int().positive(),
  workspaceId: z.string().optional(),
  agentId: z.string().optional(),
  terminalOutcome: z.enum(["agent_known", "discarded"]).optional(),
  milestones: z.record(z.string(), z.number()),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export type AgentLaunchJournal = z.infer<typeof JournalSchema>;
export type LaunchStorage = Pick<
  typeof AsyncStorage,
  "getItem" | "setItem" | "removeItem" | "getAllKeys" | "multiGet"
>;

const queues = new Map<string, Promise<unknown>>();
const callbacks = new Map<string, (event: PluginAgentLaunchEvent) => void>();
const draftStorage = new Map<string, LaunchStorage>();

export const buildAgentLaunchJournalKey = (i: {
  serverId: string;
  pluginId: string;
  documentIncarnationId: string;
  launchId: string;
}): string =>
  `${JOURNAL_PREFIX}${[i.serverId, i.pluginId, i.documentIncarnationId, i.launchId].map(encodeURIComponent).join(":")}`;

function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const pending = (queues.get(key) ?? Promise.resolve()).then(work, work);
  const settled = pending
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (queues.get(key) === settled) queues.delete(key);
      return undefined;
    });
  queues.set(key, settled);
  return pending;
}

function emit(key: string, event: PluginAgentLaunchEvent): void {
  try {
    callbacks.get(key)?.(event);
  } catch (error) {
    console.warn("[Plugins] Agent launch callback failed", {
      eventType: event.type,
      error: error instanceof Error ? error.message : "callback failed",
    });
  }
}

async function readJournal(storage: LaunchStorage, key: string) {
  const raw = await storage.getItem(key);
  if (raw === null) return { status: "missing" as const };
  try {
    const parsed = JournalSchema.safeParse(JSON.parse(raw));
    return parsed.success
      ? { status: "ready" as const, value: parsed.data }
      : { status: "invalid" as const };
  } catch {
    return { status: "invalid" as const };
  }
}

function replay(j: AgentLaunchJournal): void {
  const v = j.journalVersion;
  const m = j.milestones;
  const list: Array<PluginAgentLaunchEvent | false> = [
    { type: "journal_ready", clientInstanceId: j.clientInstanceId, journalVersion: v },
    Boolean(m.workspaceRequestStartedAt) && {
      type: "workspace_request_started",
      journalVersion: v,
    },
    Boolean(j.workspaceId && m.workspaceKnownAt) && {
      type: "workspace_created",
      workspaceId: j.workspaceId!,
      journalVersion: v,
    },
    Boolean(j.workspaceId && m.agentRequestStartedAt) && {
      type: "agent_request_started",
      workspaceId: j.workspaceId!,
      journalVersion: v,
    },
    Boolean(m.workspaceOutcomeUnknownAt) && {
      type: "failed",
      stage: "workspace_create",
      certainty: "outcome_unknown",
      message: "The workspace request outcome is unknown.",
      journalVersion: v,
    },
    Boolean(m.agentOutcomeUnknownAt) && {
      type: "failed",
      stage: "agent_create",
      certainty: "outcome_unknown",
      message: "The agent request outcome is unknown.",
      ...(j.workspaceId ? { workspaceId: j.workspaceId } : {}),
      journalVersion: v,
    },
    j.workspaceId && j.agentId && j.terminalOutcome === "agent_known"
      ? { type: "agent_created", workspaceId: j.workspaceId, agentId: j.agentId, journalVersion: v }
      : j.terminalOutcome === "discarded" && {
          type: "discarded",
          certainty: "not_submitted",
          journalVersion: v,
        },
  ];
  for (const ev of list) if (ev) emit(j.journalKey, ev);
}

const pickMetadata = (j: AgentLaunchJournal): AgentLaunchDraftMetadata => ({
  draftId: j.draftId,
  serverId: j.serverId,
  pluginId: j.pluginId,
  projectId: j.projectId,
  launchId: j.launchId,
  documentIncarnationId: j.documentIncarnationId,
  journalKey: j.journalKey,
  requestFingerprint: j.requestFingerprint,
  labels: j.labels,
  clientMessageId: j.clientMessageId,
  submissionState: j.submissionState,
});

const rejected = (
  code: Extract<PluginAgentLaunchOpenResult, { status: "rejected" }>["code"],
  message: string,
) => ({ result: { status: "rejected" as const, code, message }, created: false });

export async function openAgentLaunchJournal(input: {
  storage?: LaunchStorage;
  serverId: string;
  pluginId: string;
  clientInstanceId: string;
  request: PluginAgentLaunchRequest;
  initialWorkspaceId?: string;
  createDraftId: () => string;
  prepareDraft: (p: {
    draftId: string;
    metadata: AgentLaunchDraftMetadata;
    prompt: string;
    workspaceId?: string;
  }) => void;
}): Promise<{
  result: PluginAgentLaunchOpenResult;
  journal?: AgentLaunchJournal;
  created: boolean;
}> {
  const storage = input.storage ?? AsyncStorage;
  const key = buildAgentLaunchJournalKey({
    serverId: input.serverId,
    pluginId: input.pluginId,
    documentIncarnationId: input.request.documentIncarnationId,
    launchId: input.request.launchId,
  });
  if (input.request.onEvent) callbacks.set(key, input.request.onEvent);
  if (
    input.request.expectedClientInstanceId &&
    input.request.expectedClientInstanceId !== input.clientInstanceId
  ) {
    return rejected("wrong_device", "This launch draft belongs to another Paseo app installation.");
  }

  return serialized(key, async () => {
    let stored: Awaited<ReturnType<typeof readJournal>>;
    try {
      stored = await readJournal(storage, key);
    } catch {
      return rejected("journal_persist_failed", "Paseo could not read the local launch journal.");
    }
    if (stored.status === "invalid") {
      return rejected(
        "journal_invalid",
        "The local launch journal is invalid and must be cleared explicitly.",
      );
    }
    let journal: AgentLaunchJournal;
    const created = stored.status === "missing";
    if (stored.status === "ready") {
      journal = stored.value;
      if (journal.requestFingerprint !== input.request.requestFingerprint) {
        return rejected(
          "launch_key_conflict",
          "This launch identity was already used with different immutable inputs.",
        );
      }
      draftStorage.set(journal.draftId, storage);
      if (journal.terminalOutcome) {
        replay(journal);
        return {
          result: {
            status: "completed",
            clientInstanceId: journal.clientInstanceId,
            journalVersion: journal.journalVersion,
            terminalOutcome: journal.terminalOutcome,
            ...(journal.workspaceId ? { workspaceId: journal.workspaceId } : {}),
            ...(journal.agentId ? { agentId: journal.agentId } : {}),
          },
          journal,
          created: false,
        };
      }
    } else {
      const now = Date.now();
      journal = {
        schemaVersion: 1,
        journalKey: key,
        serverId: input.serverId,
        pluginId: input.pluginId,
        documentIncarnationId: input.request.documentIncarnationId,
        launchId: input.request.launchId,
        requestFingerprint: input.request.requestFingerprint,
        projectId: input.request.projectId,
        draftId: input.createDraftId(),
        clientInstanceId: input.clientInstanceId,
        clientMessageId: input.request.clientMessageId,
        labels: { ...input.request.labels },
        ...(input.request.title ? { title: input.request.title } : {}),
        seedPrompt: input.request.seedPrompt,
        phase: "prepared",
        submissionState: "editable",
        journalVersion: 1,
        ...(input.initialWorkspaceId ? { workspaceId: input.initialWorkspaceId } : {}),
        milestones: {
          preparedAt: now,
          ...(input.initialWorkspaceId ? { workspaceKnownAt: now } : {}),
        },
        createdAt: now,
        updatedAt: now,
      };
      try {
        await storage.setItem(key, JSON.stringify(journal));
      } catch {
        const message = "Paseo could not persist the local launch journal.";
        emit(key, { type: "failed", stage: "journal", certainty: "not_submitted", message });
        return rejected("journal_persist_failed", message);
      }
      draftStorage.set(journal.draftId, storage);
      void garbageCollectAgentLaunchJournals(storage).catch(() => undefined);
    }
    input.prepareDraft({
      draftId: journal.draftId,
      metadata: pickMetadata(journal),
      prompt: journal.seedPrompt ?? "",
      ...(journal.workspaceId ? { workspaceId: journal.workspaceId } : {}),
    });
    replay(journal);
    return {
      result: {
        status: created ? "opened" : "restored",
        clientInstanceId: journal.clientInstanceId,
        journalVersion: journal.journalVersion,
        submissionState: journal.submissionState,
      },
      journal,
      created,
    };
  });
}

async function advance(
  draftId: string,
  apply: (
    cur: AgentLaunchJournal,
    now: number,
  ) => {
    patch: Partial<AgentLaunchJournal>;
    strip?: boolean;
    event: (v: number, next: AgentLaunchJournal) => PluginAgentLaunchEvent;
  } | null,
): Promise<void> {
  const metadata = useDraftStore.getState().getAgentLaunchMetadata(draftId);
  if (!metadata) return;
  const storage = draftStorage.get(draftId) ?? AsyncStorage;
  await serialized(metadata.journalKey, async () => {
    const stored = await readJournal(storage, metadata.journalKey);
    if (stored.status !== "ready") throw new Error("Agent launch journal is unavailable");
    const now = Date.now();
    const spec = apply(stored.value, now);
    if (!spec) return;
    const next: AgentLaunchJournal = {
      ...stored.value,
      ...spec.patch,
      journalVersion: stored.value.journalVersion + 1,
      updatedAt: now,
    };
    if (spec.strip) {
      delete next.seedPrompt;
      delete next.title;
    }
    await storage.setItem(next.journalKey, JSON.stringify(next));
    if (next.submissionState !== metadata.submissionState) {
      useDraftStore
        .getState()
        .updateAgentLaunchSubmissionState({ draftId, submissionState: next.submissionState });
    }
    emit(metadata.journalKey, spec.event(next.journalVersion, next));
  });
}

export const markWorkspaceRequestStarted = (draftId: string) =>
  advance(draftId, (c, now) =>
    c.milestones.workspaceRequestStartedAt
      ? null
      : {
          patch: {
            phase: "workspace_request_started",
            milestones: { ...c.milestones, workspaceRequestStartedAt: now },
          },
          event: (journalVersion) => ({ type: "workspace_request_started", journalVersion }),
        },
  );

export const markWorkspaceCreated = (draftId: string, workspaceId: string) =>
  advance(draftId, (c, now) => ({
    patch: {
      phase: c.milestones.agentRequestStartedAt ? c.phase : "workspace_known",
      workspaceId: c.workspaceId ?? workspaceId,
      milestones: { ...c.milestones, workspaceKnownAt: c.milestones.workspaceKnownAt ?? now },
    },
    event: (journalVersion, n) => ({
      type: "workspace_created",
      workspaceId: n.workspaceId ?? workspaceId,
      journalVersion,
    }),
  }));

export const markAgentRequestStarted = (draftId: string, workspaceId: string) =>
  advance(draftId, (c, now) =>
    c.milestones.agentRequestStartedAt
      ? null
      : {
          patch: {
            phase: "agent_request_started",
            workspaceId: c.workspaceId ?? workspaceId,
            milestones: {
              ...c.milestones,
              workspaceKnownAt: c.milestones.workspaceKnownAt ?? now,
              agentRequestStartedAt: now,
            },
          },
          event: (journalVersion, n) => ({
            type: "agent_request_started",
            workspaceId: n.workspaceId ?? workspaceId,
            journalVersion,
          }),
        },
  );

export async function markLaunchOutcomeUnknown(input: {
  draftId: string;
  stage: "workspace_create" | "agent_create";
  message: string;
  workspaceId?: string;
}): Promise<void> {
  const isWs = input.stage === "workspace_create";
  const mKey = isWs ? "workspaceOutcomeUnknownAt" : "agentOutcomeUnknownAt";
  try {
    await advance(input.draftId, (c, now) => {
      const started = Boolean(
        c.milestones[isWs ? "workspaceRequestStartedAt" : "agentRequestStartedAt"],
      );
      const nextPhase = isWs ? "workspace_outcome_unknown" : "agent_outcome_unknown";
      return {
        patch: {
          phase: started ? nextPhase : c.phase,
          submissionState: started ? "outcome_unknown_readonly" : c.submissionState,
          ...(input.workspaceId ? { workspaceId: c.workspaceId ?? input.workspaceId } : {}),
          milestones: started
            ? { ...c.milestones, [mKey]: c.milestones[mKey] ?? now }
            : c.milestones,
        },
        event: (journalVersion) => ({
          type: "failed",
          stage: input.stage,
          certainty: started ? "outcome_unknown" : "not_submitted",
          message: input.message,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          journalVersion,
        }),
      };
    });
  } catch (error) {
    const metadata = useDraftStore.getState().getAgentLaunchMetadata(input.draftId);
    console.warn("[Plugins] Agent launch journal unavailable; locking draft as outcome unknown", {
      draftId: input.draftId,
      stage: input.stage,
      error: error instanceof Error ? error.message : "journal failed",
    });
    if (!metadata) return;
    useDraftStore.getState().updateAgentLaunchSubmissionState({
      draftId: input.draftId,
      submissionState: "outcome_unknown_readonly",
    });
    emit(metadata.journalKey, {
      type: "failed",
      stage: input.stage,
      certainty: "outcome_unknown",
      message: input.message,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    });
  }
}

export const markAgentCreated = (input: {
  draftId: string;
  workspaceId: string;
  agentId: string;
}) =>
  advance(input.draftId, (c, now) => ({
    patch: {
      phase: "agent_known",
      workspaceId: c.workspaceId ?? input.workspaceId,
      agentId: c.agentId ?? input.agentId,
      terminalOutcome: "agent_known",
      milestones: {
        ...c.milestones,
        workspaceKnownAt: c.milestones.workspaceKnownAt ?? now,
        agentKnownAt: c.milestones.agentKnownAt ?? now,
      },
    },
    strip: true,
    event: (journalVersion, n) => ({
      type: "agent_created",
      workspaceId: n.workspaceId ?? input.workspaceId,
      agentId: n.agentId ?? input.agentId,
      journalVersion,
    }),
  }));

const discardLaunch = (draftId: string, silentIfStarted: boolean) =>
  advance(draftId, (c, now) => {
    if (c.terminalOutcome) return null;
    if (c.milestones.workspaceRequestStartedAt || c.milestones.agentRequestStartedAt) {
      if (silentIfStarted) return null;
      throw new Error("A submitted launch cannot be discarded as not submitted.");
    }
    return {
      patch: {
        phase: "discarded",
        terminalOutcome: "discarded",
        milestones: { ...c.milestones, discardedAt: now },
      },
      strip: true,
      event: (journalVersion) => ({
        type: "discarded",
        certainty: "not_submitted",
        journalVersion,
      }),
    };
  });

export const discardAgentLaunch = (draftId: string) => discardLaunch(draftId, false);
export const discardAgentLaunchForClosedDraft = (draftId: string) => discardLaunch(draftId, true);

export async function getAgentLaunchJournalForDraft(
  draftId: string,
): Promise<AgentLaunchJournal | null> {
  const metadata = useDraftStore.getState().getAgentLaunchMetadata(draftId);
  if (!metadata) return null;
  const stored = await readJournal(draftStorage.get(draftId) ?? AsyncStorage, metadata.journalKey);
  return stored.status === "ready" ? stored.value : null;
}

export async function removePluginAgentLaunchJournals(
  serverId: string,
  pluginId: string,
  storage: LaunchStorage = AsyncStorage,
): Promise<void> {
  const prefix = `${JOURNAL_PREFIX}${encodeURIComponent(serverId)}:${encodeURIComponent(pluginId)}:`;
  const keys = (await storage.getAllKeys()).filter((k) => k.startsWith(prefix));
  await Promise.all(keys.map((k) => storage.removeItem(k)));
  for (const [draftKey, record] of Object.entries(useDraftStore.getState().drafts)) {
    const launch = record.agentLaunch;
    if (!launch || launch.serverId !== serverId || launch.pluginId !== pluginId) continue;
    draftStorage.delete(launch.draftId);
    useDraftStore.getState().clearDraftInput({ draftKey, lifecycle: "abandoned" });
  }
}

export async function garbageCollectAgentLaunchJournals(
  storage: LaunchStorage = AsyncStorage,
  now: number = Date.now(),
): Promise<void> {
  const keys = (await storage.getAllKeys()).filter((k) => k.startsWith(JOURNAL_PREFIX));
  if (keys.length === 0) return;
  const parsed = (await storage.multiGet(keys))
    .flatMap(([key, raw]) => {
      if (!raw) return [];
      try {
        const res = JournalSchema.safeParse(JSON.parse(raw));
        return res.success ? [{ key, journal: res.data }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.journal.updatedAt - a.journal.updatedAt);
  const evicted = new Set(
    parsed
      .filter(
        ({ journal }) =>
          journal.terminalOutcome && now - journal.updatedAt > AGENT_LAUNCH_TERMINAL_RETENTION_MS,
      )
      .map(({ key }) => key),
  );
  const remaining = parsed.filter(({ key }) => !evicted.has(key));
  for (
    let i = remaining.length - 1, excess = remaining.length - AGENT_LAUNCH_JOURNAL_ENTRY_LIMIT;
    i >= 0 && excess > 0;
    i -= 1
  ) {
    if (!remaining[i]!.journal.terminalOutcome) continue;
    evicted.add(remaining[i]!.key);
    excess -= 1;
  }
  await Promise.all([...evicted].map((k) => storage.removeItem(k)));
}

export function resolveDraftLaunchIdentity(draftId: string, generateMessageId: () => string) {
  const metadata = useDraftStore.getState().getAgentLaunchMetadata(draftId);
  return metadata
    ? {
        clientMessageId: metadata.clientMessageId,
        labels: { ...metadata.labels },
        journalKey: metadata.journalKey,
        readOnly: metadata.submissionState === "outcome_unknown_readonly",
      }
    : { clientMessageId: generateMessageId(), readOnly: false };
}

export function useLaunchOutcomeUnknown(draftKeyOrId: string | null) {
  const readOnly = useDraftStore((s) =>
    draftKeyOrId
      ? s.drafts[draftKeyOrId]?.agentLaunch?.submissionState === "outcome_unknown_readonly" ||
        Object.values(s.drafts).some(
          (r) =>
            r.agentLaunch?.draftId === draftKeyOrId &&
            r.agentLaunch.submissionState === "outcome_unknown_readonly",
        )
      : false,
  );
  return { readOnly, placeholder: readOnly ? LAUNCH_OUTCOME_UNKNOWN_MESSAGE : undefined };
}

export function createChatLaunchJournal(
  launchDraftId: string | null | undefined,
  toMessage: (e: unknown) => string,
) {
  let workspaceId: string | null = null;
  let agentRequestRecorded: Promise<boolean> = Promise.resolve(false);
  const recordWorkspace = (id: string): Promise<boolean> => {
    if (!launchDraftId || workspaceId) return agentRequestRecorded;
    workspaceId = id;
    agentRequestRecorded = Promise.all([
      markWorkspaceCreated(launchDraftId, id),
      markAgentRequestStarted(launchDraftId, id),
    ]).then(
      () => true,
      (error) => {
        console.warn("[Plugins] Failed to record agent launch workspace", {
          draftId: launchDraftId,
          error: toMessage(error),
        });
        return false;
      },
    );
    return agentRequestRecorded;
  };
  return {
    workspaceKnown: (id: string) => void recordWorkspace(id),
    agentCreated: async (id: string, agentId: string) => {
      if (!launchDraftId) return;
      await recordWorkspace(id);
      await markAgentCreated({ draftId: launchDraftId, workspaceId: id, agentId });
    },
    failed: async (error: unknown) => {
      if (!launchDraftId) return;
      const agentStage = workspaceId !== null && (await agentRequestRecorded);
      await markLaunchOutcomeUnknown({
        draftId: launchDraftId,
        stage: agentStage ? "agent_create" : "workspace_create",
        message: toMessage(error),
        ...(workspaceId ? { workspaceId } : {}),
      });
    },
  };
}

export function resolveExistingLaunchWorkspace(input: {
  serverId: string;
  projectId: string;
  defaultWorkspaceId?: string;
}): string | undefined {
  const workspaces = useSessionStore.getState().sessions[input.serverId]?.workspaces;
  if (!workspaces) return undefined;
  const eligible = (id: string) => {
    const ws = workspaces.get(id);
    return Boolean(ws && ws.projectId === input.projectId && !ws.archivingAt);
  };
  const requested = input.defaultWorkspaceId?.trim();
  if (requested) {
    if (eligible(requested)) return requested;
    console.warn("[Plugins] Ignoring invalid default agent launch workspace", {
      serverId: input.serverId,
      workspaceId: requested,
    });
  }
  return Array.from(workspaces.values()).find((ws) => eligible(ws.id))?.id;
}

export async function openPluginAgentLaunch(input: {
  serverId: string;
  pluginId: string;
  request: PluginAgentLaunchRequest;
}): Promise<PluginAgentLaunchOpenResult> {
  const clientInstanceId = await getOrCreateClientId();
  const existingWorkspaceId = input.request.workspace.allowExisting
    ? resolveExistingLaunchWorkspace({
        serverId: input.serverId,
        projectId: input.request.projectId,
        defaultWorkspaceId: input.request.defaultWorkspaceId,
      })
    : undefined;
  if (!existingWorkspaceId && !input.request.workspace.allowCreate) {
    const message = "No eligible workspace is available for this project.";
    input.request.onEvent?.({ type: "failed", stage: "open", certainty: "not_submitted", message });
    return { status: "rejected", code: "no_eligible_workspace", message };
  }

  const { journal, result } = await openAgentLaunchJournal({
    serverId: input.serverId,
    pluginId: input.pluginId,
    clientInstanceId,
    request: input.request,
    ...(existingWorkspaceId ? { initialWorkspaceId: existingWorkspaceId } : {}),
    createDraftId: generateDraftId,
    prepareDraft: ({ draftId, metadata, prompt, workspaceId }) => {
      const draftKey = workspaceId
        ? buildDraftStoreKey({ serverId: input.serverId, agentId: draftId, draftId })
        : buildNewWorkspaceDraftKey(draftId);
      const store = useDraftStore.getState();
      const existing = store.drafts[draftKey];
      const keepExisting =
        existing?.lifecycle === "active" &&
        (existing.input.text.length > 0 || existing.input.attachments.length > 0);
      store.setAgentLaunchMetadata({
        draftKey,
        draft: keepExisting ? existing.input : { text: prompt, attachments: [] },
        metadata,
      });
    },
  });
  if (!journal || result.status === "rejected" || result.status === "completed") return result;
  const workspaceId = journal.workspaceId ?? existingWorkspaceId;
  if (workspaceId) {
    navigateToWorkspace({
      serverId: input.serverId,
      workspaceId,
      target: { kind: "draft", draftId: journal.draftId },
    });
  } else {
    router.push(
      buildNewWorkspaceRoute({
        serverId: input.serverId,
        projectId: input.request.projectId,
        draftId: journal.draftId,
      }),
    );
  }
  return result;
}
