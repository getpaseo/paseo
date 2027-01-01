import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginAgentLaunchEvent, PluginAgentLaunchRequest } from "@getpaseo/plugin/client";
import { useDraftStore, type AgentLaunchDraftMetadata } from "@/stores/draft-store";
import {
  AGENT_LAUNCH_JOURNAL_ENTRY_LIMIT,
  AGENT_LAUNCH_TERMINAL_RETENTION_MS,
  buildAgentLaunchJournalKey,
  discardAgentLaunch,
  discardAgentLaunchForClosedDraft,
  garbageCollectAgentLaunchJournals,
  getAgentLaunchJournalForDraft,
  markAgentCreated,
  markAgentRequestStarted,
  markLaunchOutcomeUnknown,
  markWorkspaceCreated,
  markWorkspaceRequestStarted,
  openAgentLaunchJournal,
  removePluginAgentLaunchJournals,
  type LaunchStorage,
} from "./index";

interface MemoryStorage extends LaunchStorage {
  values: Map<string, string>;
  failWrites: boolean;
  failReads: boolean;
  writes: string[];
}

function createMemoryStorage(): MemoryStorage {
  const values = new Map<string, string>();
  const storage: MemoryStorage = {
    values,
    failWrites: false,
    failReads: false,
    writes: [],
    async getItem(key) {
      if (storage.failReads) throw new Error("read failed");
      return values.get(key) ?? null;
    },
    async setItem(key, value) {
      if (storage.failWrites) throw new Error("write failed");
      storage.writes.push(key);
      values.set(key, value);
    },
    async removeItem(key) {
      values.delete(key);
    },
    async getAllKeys() {
      return [...values.keys()];
    },
    async multiGet(keys) {
      return keys.map((k) => [k, values.get(k) ?? null] as [string, string | null]);
    },
  };
  return storage;
}

let draftCounter = 0;
const prepared: { draftId: string; metadata: AgentLaunchDraftMetadata; prompt: string }[] = [];
const LABELS = { "paseo.plugin.todo": "v1", "paseo.plugin.todo.attempt-id": "attempt-1" };

function open(
  storage: LaunchStorage,
  overrides: Partial<PluginAgentLaunchRequest> = {},
  options: { pluginId?: string; clientInstanceId?: string; initialWorkspaceId?: string } = {},
) {
  return openAgentLaunchJournal({
    storage,
    serverId: "host-1",
    pluginId: options.pluginId ?? "todo",
    clientInstanceId: options.clientInstanceId ?? "cid_device_a",
    request: {
      launchId: "attempt-1",
      documentIncarnationId: "inc-1",
      requestFingerprint: "fp-1",
      projectId: "project-1",
      seedPrompt: "Implement the feature",
      clientMessageId: "msg-1",
      labels: LABELS,
      workspace: { allowExisting: true, allowCreate: true },
      ...overrides,
    },
    ...(options.initialWorkspaceId ? { initialWorkspaceId: options.initialWorkspaceId } : {}),
    createDraftId: () => `draft-${++draftCounter}`,
    prepareDraft: ({ draftId, metadata, prompt }) => {
      prepared.push({ draftId, metadata, prompt });
      useDraftStore.getState().setAgentLaunchMetadata({
        draftKey: `key:${draftId}`,
        draft: { text: prompt, attachments: [] },
        metadata,
      });
    },
  });
}

function journalOf(storage: MemoryStorage, launchId = "attempt-1", pluginId = "todo") {
  const raw = storage.values.get(
    buildAgentLaunchJournalKey({
      serverId: "host-1",
      pluginId,
      documentIncarnationId: "inc-1",
      launchId,
    }),
  );
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

beforeEach(() => {
  draftCounter = 0;
  prepared.length = 0;
  useDraftStore.setState({ drafts: {} });
});

describe("openAgentLaunchJournal", () => {
  it("persists before preparing, serializes concurrent opens, isolates plugins, and handles rejections", async () => {
    const storage = createMemoryStorage();
    const events: PluginAgentLaunchEvent[] = [];
    const [first, second] = await Promise.all([
      open(storage, { onEvent: (e) => events.push(e) }),
      open(storage),
    ]);
    expect(first.result).toEqual({
      status: "opened",
      clientInstanceId: "cid_device_a",
      journalVersion: 1,
      submissionState: "editable",
    });
    expect(second.result.status).toBe("restored");
    expect(prepared.map((e) => e.draftId)).toEqual(["draft-1", "draft-1"]);
    expect(events.map((e) => e.type)).toEqual(["journal_ready", "journal_ready"]);
    expect(journalOf(storage)).toMatchObject({
      phase: "prepared",
      seedPrompt: "Implement the feature",
    });

    expect((await open(storage, { requestFingerprint: "fp-2" })).result).toMatchObject({
      status: "rejected",
      code: "launch_key_conflict",
    });
    expect(
      (await open(storage, { requestFingerprint: "fp-other" }, { pluginId: "other" })).result
        .status,
    ).toBe("opened");
    expect(
      (await open(storage, { expectedClientInstanceId: "cid_b" }, { clientInstanceId: "cid_a" }))
        .result,
    ).toMatchObject({ status: "rejected", code: "wrong_device" });

    const failStorage = createMemoryStorage();
    failStorage.failWrites = true;
    const failEvents: PluginAgentLaunchEvent[] = [];
    expect((await open(failStorage, { onEvent: (e) => failEvents.push(e) })).result).toMatchObject({
      status: "rejected",
      code: "journal_persist_failed",
    });
    expect(failEvents).toEqual([
      expect.objectContaining({ type: "failed", stage: "journal", certainty: "not_submitted" }),
    ]);

    const badStorage = createMemoryStorage();
    const key = buildAgentLaunchJournalKey({
      serverId: "host-1",
      pluginId: "todo",
      documentIncarnationId: "inc-1",
      launchId: "attempt-1",
    });
    badStorage.values.set(key, '{"schemaVersion":99}');
    expect((await open(badStorage)).result).toMatchObject({
      status: "rejected",
      code: "journal_invalid",
    });
    expect(badStorage.values.get(key)).toBe('{"schemaVersion":99}');

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(
      (
        await open(createMemoryStorage(), {
          onEvent: () => {
            throw new Error("plugin bug");
          },
        })
      ).result.status,
    ).toBe("opened");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("milestones, recovery, discard, and cleanup", () => {
  it("tracks orthogonal stage certainty, locks read-only on uncertainty/unreadable storage, and tombstones on completion", async () => {
    const storage = createMemoryStorage();
    const events: PluginAgentLaunchEvent[] = [];
    await open(storage, { onEvent: (e) => events.push(e) });
    expect(await getAgentLaunchJournalForDraft("draft-1")).toMatchObject({ launchId: "attempt-1" });
    expect(await getAgentLaunchJournalForDraft("missing")).toBeNull();

    await markWorkspaceRequestStarted("draft-1");
    await markWorkspaceCreated("draft-1", "wks_1");
    await markLaunchOutcomeUnknown({ draftId: "draft-1", stage: "agent_create", message: "left" });
    expect(journalOf(storage)).toMatchObject({
      phase: "workspace_known",
      submissionState: "editable",
    });

    await markAgentRequestStarted("draft-1", "wks_1");
    await markLaunchOutcomeUnknown({ draftId: "draft-1", stage: "agent_create", message: "lost" });
    expect(journalOf(storage)).toMatchObject({
      phase: "agent_outcome_unknown",
      submissionState: "outcome_unknown_readonly",
    });
    expect(events[3]).toMatchObject({ certainty: "not_submitted" });
    expect(events[5]).toMatchObject({ certainty: "outcome_unknown" });

    // Restore after restart replays outcome_unknown_readonly.
    useDraftStore.setState({ drafts: {} });
    const replayEvents: PluginAgentLaunchEvent[] = [];
    const restored = await open(storage, { onEvent: (e) => replayEvents.push(e) });
    expect(restored.result).toMatchObject({
      status: "restored",
      submissionState: "outcome_unknown_readonly",
    });
    expect(replayEvents).toContainEqual(
      expect.objectContaining({
        type: "failed",
        stage: "agent_create",
        certainty: "outcome_unknown",
      }),
    );

    // Terminal completion strips seed and returns completed on reopen without creating a draft.
    await markAgentCreated({ draftId: "draft-1", workspaceId: "wks_1", agentId: "agent-1" });
    expect(journalOf(storage)).not.toHaveProperty("seedPrompt");
    useDraftStore.setState({ drafts: {} });
    prepared.length = 0;
    const completed = await open(storage);
    expect(completed.result).toMatchObject({
      status: "completed",
      terminalOutcome: "agent_known",
      workspaceId: "wks_1",
      agentId: "agent-1",
    });
    expect(prepared).toHaveLength(0);

    // Unreadable storage after start still locks draft read-only.
    const unreadable = createMemoryStorage();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await open(unreadable);
    await markAgentRequestStarted("draft-2", "wks_1");
    unreadable.failReads = true;
    await markLaunchOutcomeUnknown({
      draftId: "draft-2",
      stage: "agent_create",
      message: "timeout",
    });
    expect(useDraftStore.getState().getAgentLaunchMetadata("draft-2")?.submissionState).toBe(
      "outcome_unknown_readonly",
    );
    warn.mockRestore();
  });

  it("discards only before request-start, ignores empty/abandoned edits, and handles closed tabs", async () => {
    const storage = createMemoryStorage();
    await open(storage);
    useDraftStore.getState().editDraftText({ draftKey: "key:draft-1", text: "" });
    useDraftStore.getState().clearDraftInput({ draftKey: "key:draft-1", lifecycle: "abandoned" });
    expect(journalOf(storage)).toMatchObject({ phase: "prepared" });

    await discardAgentLaunchForClosedDraft("draft-1");
    expect(journalOf(storage)).toMatchObject({ terminalOutcome: "discarded", phase: "discarded" });
    expect(journalOf(storage)).not.toHaveProperty("seedPrompt");

    await open(storage, { launchId: "attempt-2", requestFingerprint: "fp-2" });
    await markWorkspaceRequestStarted("draft-2");
    await expect(discardAgentLaunch("draft-2")).rejects.toThrow("cannot be discarded");
    await expect(discardAgentLaunchForClosedDraft("draft-2")).resolves.toBeUndefined();
    await expect(discardAgentLaunchForClosedDraft("unbound-draft")).resolves.toBeUndefined();
    expect(journalOf(storage, "attempt-2")).toMatchObject({ phase: "workspace_request_started" });
  });

  it("removes plugin journals on uninstall and garbage collects expired/excess terminal entries", async () => {
    const storage = createMemoryStorage();
    await open(storage, {}, { pluginId: "todo" });
    await open(storage, { requestFingerprint: "fp-other" }, { pluginId: "other" });
    await removePluginAgentLaunchJournals("host-1", "todo", storage);
    expect(journalOf(storage, "attempt-1", "todo")).toBeNull();
    expect(journalOf(storage, "attempt-1", "other")).not.toBeNull();
    expect(useDraftStore.getState().drafts["key:draft-1"]?.lifecycle).toBe("abandoned");

    const gcStorage = createMemoryStorage();
    const now = Date.now();
    for (let i = 0; i < AGENT_LAUNCH_JOURNAL_ENTRY_LIMIT + 3; i += 1) {
      const opened = await open(gcStorage, {
        launchId: `launch-${i}`,
        requestFingerprint: `fp-${i}`,
      });
      if (i >= 2) {
        await markAgentCreated({
          draftId: opened.journal!.draftId,
          workspaceId: "wks",
          agentId: `agent-${i}`,
        });
      }
    }
    const oldKey = buildAgentLaunchJournalKey({
      serverId: "host-1",
      pluginId: "todo",
      documentIncarnationId: "inc-1",
      launchId: "launch-5",
    });
    const old = JSON.parse(gcStorage.values.get(oldKey)!) as { updatedAt: number };
    old.updatedAt = now - AGENT_LAUNCH_TERMINAL_RETENTION_MS - 1000;
    gcStorage.values.set(oldKey, JSON.stringify(old));

    await garbageCollectAgentLaunchJournals(gcStorage, now);
    expect(gcStorage.values.has(oldKey)).toBe(false);
    expect(journalOf(gcStorage, "launch-0")).not.toBeNull();
    expect(journalOf(gcStorage, "launch-1")).not.toBeNull();
    expect(gcStorage.values.size).toBeLessThanOrEqual(AGENT_LAUNCH_JOURNAL_ENTRY_LIMIT);
  });
});
