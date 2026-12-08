import type { ComposerAttachment } from "@/attachments/types";
import { isWorkspaceAttachment } from "@/attachments/workspace-attachment-utils";
import {
  buildDraftWorkspaceAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore, withOwnedDraft } from "@/stores/draft-store";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { useWorkspaceDraftSubmissionStore } from "@/stores/workspace-draft-submission-store";

/**
 * The ready workspace's draft tab owns the draft once New workspace hands it off, including a
 * retry after the first agent start fails. Its metadata moves with it, like its text and setup.
 */
export function handOffDraftMetadata(input: {
  serverId: string;
  draftId: string;
  metadata: Readonly<Record<string, JsonValue>>;
}): void {
  if (Object.keys(input.metadata).length === 0) return;
  useDraftStore.getState().patchDraftMetadata({
    draftKey: buildDraftStoreKey({
      serverId: input.serverId,
      agentId: input.draftId,
      draftId: input.draftId,
    }),
    patch: { ...input.metadata },
  });
}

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
    return useDraftStore
      .getState()
      .clearDraftCreationId({ ...input, expectedId: draftId })
      .then((retired) => (retired ? finishCleanup() : undefined));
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
