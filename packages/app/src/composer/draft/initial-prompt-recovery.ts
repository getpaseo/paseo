import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ComposerAttachment } from "@/attachments/types";
import {
  buildAgentAttachmentScopeKey,
  useWorkspaceAttachmentsStore,
} from "@/attachments/workspace-attachments-store";
import { composerWorkspaceAttachment } from "@/composer/attachments/workspace";
import type { AgentCreation } from "@/composer/draft/create-agent-request";
import { retainComposerAttachments, whenDraftSubmissionsSettle } from "@/composer/submit";
import { withdrawCreatedAgentMessageSubmission } from "@/composer/submission/writer";
import { addReviewDraftComment, getReviewDraftComments } from "@/review/store";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";

interface InitialPromptRecoveryInput {
  client: Pick<DaemonClient, "fetchAgentTimeline">;
  creation: Pick<AgentCreation, "result">;
  serverId: string;
  agentId: string;
  prompt: { clientMessageId: string; text: string; attachments: readonly ComposerAttachment[] };
}

/**
 * A draft hands over before its first prompt starts, so a creation can still fail with the draft
 * already gone: the host restarting in between never sends the prompt. The prompt then goes back to
 * the agent's composer, unless the agent's timeline has it.
 *
 * The host records a prompt right after giving it to the provider, so a crash between the two leaves
 * a prompt that started but is not on the timeline. Never resend it, and never tell the user it was
 * not sent: the user decides.
 *
 * Returns true when the prompt was put back.
 */
export async function recoverInitialPrompt(input: InitialPromptRecoveryInput): Promise<boolean> {
  const { client, creation, serverId, agentId, prompt } = input;
  const release = retainComposerAttachments(prompt.attachments);
  try {
    const failed = await creation.result.then(
      () => false,
      () => true,
    );
    if (!failed || !(await isPromptMissing(client, agentId, prompt.clientMessageId))) return false;
    const draftKey = buildDraftStoreKey({ serverId, agentId });
    await whenDraftSubmissionsSettle(draftKey);
    withdrawCreatedAgentMessageSubmission(serverId, agentId, prompt.clientMessageId);
    restoreDraft(draftKey, prompt);
    restoreContext(buildAgentAttachmentScopeKey({ serverId, agentId }), prompt.attachments);
    return true;
  } finally {
    release();
  }
}

/** False when the host cannot say: sending a prompt twice is worse than retyping it. */
async function isPromptMissing(
  client: InitialPromptRecoveryInput["client"],
  agentId: string,
  clientMessageId: string,
): Promise<boolean> {
  try {
    // The first page of an agent that has just been created holds its first prompt, if any.
    const { entries, hasOlder } = await client.fetchAgentTimeline(agentId, { direction: "tail" });
    return (
      !hasOlder &&
      !entries.some(
        ({ item }) => item.type === "user_message" && item.clientMessageId === clientMessageId,
      )
    );
  } catch {
    return false;
  }
}

function restoreDraft(draftKey: string, prompt: InitialPromptRecoveryInput["prompt"]): void {
  const drafts = useDraftStore.getState();
  if (prompt.text) {
    drafts.flushDraftText(draftKey);
    // The composer was usable meanwhile, so it may hold a follow-up. The lost prompt goes first.
    const text = [prompt.text, drafts.getDraftInput(draftKey)?.text].filter(Boolean).join("\n\n");
    drafts.replaceDraftText({ draftKey, text });
  }
  const attachments = composerWorkspaceAttachment.userAttachmentsOnly(prompt.attachments);
  if (attachments.length === 0) return;
  drafts.updateDraftInput({
    draftKey,
    update: (draft) => ({ ...draft, attachments: [...attachments, ...draft.attachments] }),
  });
}

/**
 * Context attachments live beside the draft. Review comments go back to the workspace's review,
 * which every agent there shares. The rest goes to this agent alone: the diff pane overwrites the
 * workspace's scope, and another agent there would send it.
 */
function restoreContext(scopeKey: string, attachments: readonly ComposerAttachment[]): void {
  for (const attachment of attachments) {
    if (!composerWorkspaceAttachment.is(attachment)) continue;
    if (attachment.kind !== "review") {
      useWorkspaceAttachmentsStore.getState().addWorkspaceAttachment({ scopeKey, attachment });
      continue;
    }
    const key = attachment.reviewDraftKey;
    for (const { filePath, side, lineNumber, body } of attachment.attachment.comments) {
      const exists = getReviewDraftComments(key)?.some(
        (comment) =>
          comment.filePath === filePath &&
          comment.side === side &&
          comment.lineNumber === lineNumber &&
          comment.body === body,
      );
      if (!exists) addReviewDraftComment({ key, comment: { filePath, side, lineNumber, body } });
    }
  }
}
