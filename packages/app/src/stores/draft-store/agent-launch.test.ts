import { beforeEach, describe, expect, it } from "vitest";
import { useDraftStore, type AgentLaunchDraftMetadata } from "@/stores/draft-store";
import { PersistedDraftStoreSchema } from "./migration";
import { DRAFT_STORE_VERSION, keepsEmptiedDraftBound } from "./state";

const metadata: AgentLaunchDraftMetadata = {
  draftId: "draft-1",
  serverId: "host-1",
  pluginId: "todo",
  projectId: "project-1",
  launchId: "attempt-1",
  documentIncarnationId: "incarnation-1",
  journalKey: "@paseo:plugin-agent-launch:v1:host-1:todo:incarnation-1:attempt-1",
  requestFingerprint: "fingerprint-1",
  labels: { "paseo.plugin.todo": "v1", "paseo.plugin.todo.attempt-id": "attempt-1" },
  clientMessageId: "message-1",
  submissionState: "editable",
};
const DRAFT_KEY = "draft:host-1:draft-1";

function seedLaunch() {
  useDraftStore.getState().setAgentLaunchMetadata({
    draftKey: DRAFT_KEY,
    draft: { text: "seed prompt", attachments: [] },
    metadata,
  });
}

beforeEach(() => useDraftStore.setState({ drafts: {} }));

describe("draft-store agent launch metadata", () => {
  it("preserves binding across edits, emptying, tombstones, and persistence schema", () => {
    const store = useDraftStore.getState();
    seedLaunch();
    expect(store.getAgentLaunchMetadata("draft-1")).toEqual(metadata);
    expect(store.getAgentLaunchMetadata("other")).toBeUndefined();

    store.saveDraftInput({ draftKey: DRAFT_KEY, draft: { text: "edited", attachments: [] } });
    expect(useDraftStore.getState().drafts[DRAFT_KEY]).toMatchObject({
      input: { text: "edited" },
      agentLaunch: metadata,
    });

    store.editDraftText({ draftKey: DRAFT_KEY, text: "" });
    expect(useDraftStore.getState().drafts[DRAFT_KEY]).toMatchObject({
      lifecycle: "active",
      input: { text: "" },
      agentLaunch: metadata,
    });

    store.saveDraftInput({ draftKey: "draft:host-1:plain", draft: { text: "x", attachments: [] } });
    for (const draftKey of [DRAFT_KEY, "draft:host-1:plain"]) {
      store.updateDraftInput({ draftKey, update: () => ({ text: "", attachments: [] }) });
    }
    const drafts = useDraftStore.getState().drafts;
    expect(drafts[DRAFT_KEY]).toMatchObject({ lifecycle: "active", agentLaunch: metadata });
    expect(drafts["draft:host-1:plain"]?.lifecycle).toBe("abandoned");
    expect(keepsEmptiedDraftBound(drafts[DRAFT_KEY])).toBe(true);
    expect(keepsEmptiedDraftBound(drafts["draft:host-1:plain"])).toBe(false);
    expect(keepsEmptiedDraftBound(undefined)).toBe(false);

    const before = useDraftStore.getState().drafts[DRAFT_KEY]!.version;
    store.updateAgentLaunchSubmissionState({
      draftId: "draft-1",
      submissionState: "outcome_unknown_readonly",
    });
    expect(useDraftStore.getState().drafts[DRAFT_KEY]).toMatchObject({
      version: before + 1,
      agentLaunch: { ...metadata, submissionState: "outcome_unknown_readonly" },
    });
    store.updateAgentLaunchSubmissionState({
      draftId: "draft-1",
      submissionState: "outcome_unknown_readonly",
    });
    expect(useDraftStore.getState().drafts[DRAFT_KEY]!.version).toBe(before + 1);

    store.clearDraftInput({ draftKey: DRAFT_KEY, lifecycle: "sent" });
    expect(useDraftStore.getState().drafts[DRAFT_KEY]).toMatchObject({
      lifecycle: "sent",
      input: { text: "" },
      agentLaunch: { ...metadata, submissionState: "outcome_unknown_readonly" },
    });

    expect(DRAFT_STORE_VERSION).toBe(6);
    const persisted = PersistedDraftStoreSchema.parse({
      drafts: {
        [DRAFT_KEY]: {
          input: { text: "seed", attachments: [] },
          lifecycle: "active",
          agentLaunch: metadata,
          updatedAt: 1,
          version: 1,
        },
      },
      createModalDraft: null,
    });
    expect(
      (persisted.drafts as Record<string, { agentLaunch?: unknown }>)[DRAFT_KEY]?.agentLaunch,
    ).toEqual(metadata);
  });
});
