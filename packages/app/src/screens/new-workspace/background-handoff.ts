import type { ComposerAttachment } from "@/attachments/types";
import { isWorkspaceAttachment } from "@/attachments/workspace-attachment-utils";
import {
  buildDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { workspaceDraftSetups } from "@/stores/workspace-draft-setup-persistence";
import { retireDraftCreation, useDraftStore, withOwnedDraft } from "@/stores/draft-store";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";

/** Copy the submitted context when a retired route draft receives a replacement identity. */
export function handOffDraftContext(input: {
  draftId: string;
  sourceScopeKey: string | null;
  attachments: readonly ComposerAttachment[];
}): void {
  const scopeKey = buildDraftWorkspaceAttachmentScopeKey(input.draftId);
  if (scopeKey === input.sourceScopeKey) return;
  useWorkspaceAttachmentsStore.getState().setWorkspaceAttachments({
    scopeKey,
    attachments: input.attachments.filter(isWorkspaceAttachment),
  });
}

/** Source context is cleared only by the captured cleanup; copied scopes have no source edits. */
export function clearCopiedDraftContext(input: {
  draftId: string;
  sourceScopeKey: string | null;
}): void {
  const scopeKey = buildDraftWorkspaceAttachmentScopeKey(input.draftId);
  if (scopeKey !== input.sourceScopeKey)
    useWorkspaceAttachmentsStore.getState().clearWorkspaceAttachments({ scopeKey });
}

interface WorkspaceDraftCleanupInput {
  serverId: string;
  draftId?: string;
  sourceDraftId?: string;
  draftKey: string;
  clearDraft: (lifecycle: "sent" | "abandoned") => void | Promise<void>;
  draftContextScopeKey: string | null;
}

/** Capture content before async preparation; bind the creation ID when preparation finishes. */
export function captureWorkspaceDraftCleanup(
  input: WorkspaceDraftCleanupInput,
): (preparedDraftId?: string, mode?: "handoff") => void | Promise<void> {
  const capturedSourceDraftId = input.sourceDraftId?.trim() || input.draftId?.trim() || "";
  const scopeKey = input.draftContextScopeKey ?? "";
  const captured = useDraftStore.getState();
  const draft = captured.drafts[input.draftKey];
  const metadataVersion = captured.metadataVersionByDraftKey[input.draftKey];
  const setup = useWorkspaceDraftSubmissionStore.getState().setupByDraftId[capturedSourceDraftId];
  const attachments = useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey];

  return (preparedDraftId = input.draftId, mode) => {
    const draftId = preparedDraftId?.trim() ?? "";
    const sourceDraftId = capturedSourceDraftId || draftId;
    const finishCleanup = () => {
      if (mode !== "handoff")
        useWorkspaceDraftSubmissionStore
          .getState()
          .clearPlacement({ ...input, creationId: draftId });
      // Text typed into a newer draft is published after the next paint; it is newer state too.
      useDraftStore.getState().flushDraftText(input.draftKey);
      // These stores update independently. A context-only edit does not bump the text version.
      // Any newer draft state owns the whole draft, including its unchanged context.
      if (
        useDraftStore.getState().drafts[input.draftKey]?.version !== draft?.version ||
        useDraftStore.getState().drafts[input.draftKey]?.updatedAt !== draft?.updatedAt ||
        useDraftStore.getState().metadataVersionByDraftKey[input.draftKey] !== metadataVersion ||
        useWorkspaceDraftSubmissionStore.getState().setupByDraftId[sourceDraftId] !== setup ||
        useWorkspaceAttachmentsStore.getState().attachmentsByScope[scopeKey] !== attachments
      ) {
        return;
      }
      // A same-identity handoff still reads this context in the destination draft.
      if (mode !== "handoff" || sourceDraftId !== draftId) {
        useWorkspaceDraftSubmissionStore.getState().clearDraftSetup({ draftId: sourceDraftId });
        if (scopeKey) {
          useWorkspaceAttachmentsStore.getState().clearWorkspaceAttachments({ scopeKey });
        }
      }
      return input.clearDraft("sent");
    };
    if (mode === "handoff") {
      return withOwnedDraft({ ...input, expectedId: draftId }, finishCleanup).then(() => undefined);
    }
    // Consume while this creation still owns the draft, so a failed retirement write
    // can retry the checkpoint with both the cleared content and the retired owner.
    return retireDraftCreation({ ...input, expectedId: draftId }, finishCleanup).then(
      () => undefined,
    );
  };
}

/**
 * The workspace draft tab normally issues create_agent once it mounts on the destination screen.
 * When the user leaves the New workspace screen before creation resolves, that tab never mounts,
 * so this path issues the request itself. The agent tab opens on its own when the workspace is
 * next visited — `reconcileTabs` auto-opens agents.
 *
 * The caller must not write a pending entry to the draft-submission or create-flow stores on this
 * path: those drive the draft tab's auto-submit, and the daemon does not dedupe create_agent by
 * clientMessageId, so a leftover entry would create a second agent when the workspace is opened.
 */
export async function createWorkspaceAgentInBackground(input: {
  clearConsumedDraft: () => void | Promise<void>;
  createAgent: () => Promise<unknown>;
}): Promise<void> {
  await input.createAgent();
  await input.clearConsumedDraft();
}

/** A reloaded workspace tab can finish the start after its /new screen is gone. */
export async function retireHandedOffSource(serverId: string, creationId: string): Promise<void> {
  await workspaceDraftSetups.hydrate();
  const store = useWorkspaceDraftSubmissionStore.getState();
  for (const [scope, placement] of Object.entries(store.placementByScope)) {
    if (placement.creationId !== creationId || placement.target.serverId !== serverId) continue;
    const [host, draftKey] = JSON.parse(scope);
    if (host !== serverId || typeof draftKey !== "string") continue;
    await retireDraftCreation({ serverId, draftKey, expectedId: creationId }, () => {
      store.clearPlacement({ serverId, draftKey, creationId });
      return workspaceDraftSetups.checkpoint();
    });
  }
}
