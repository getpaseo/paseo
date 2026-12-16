import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ComposerAttachment } from "@/attachments/types";
import { composerWorkspaceAttachment } from "@/composer/attachments/workspace";
import type { AgentCreation } from "@/composer/draft/create-agent-request";
import { retainComposerAttachments } from "@/composer/submit";
import { withdrawCreatedAgentMessageSubmission } from "@/composer/submission/writer";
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
 * already gone: the host restarting in between never sends the prompt. The host records a prompt
 * on the agent's timeline once it attempts it, so a prompt missing there was lost. It goes back to
 * the agent's composer; the user decides whether to send it again.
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
    withdrawCreatedAgentMessageSubmission(serverId, agentId, prompt.clientMessageId);
    restoreToComposer({ serverId, agentId, prompt });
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

function restoreToComposer(input: {
  serverId: string;
  agentId: string;
  prompt: InitialPromptRecoveryInput["prompt"];
}): void {
  const { serverId, agentId, prompt } = input;
  const draftKey = buildDraftStoreKey({ serverId, agentId });
  const drafts = useDraftStore.getState();
  drafts.flushDraftText(draftKey);
  const current = drafts.getDraftInput(draftKey);
  // The composer was usable meanwhile, so it may hold a follow-up. The lost prompt goes first.
  const text = [prompt.text, current?.text].filter(Boolean).join("\n\n");
  drafts.replaceDraftText({ draftKey, text });
  const attachments = composerWorkspaceAttachment.userAttachmentsOnly(prompt.attachments);
  if (attachments.length === 0) return;
  drafts.updateDraftInput({
    draftKey,
    update: (draft) => ({ ...draft, attachments: [...attachments, ...draft.attachments] }),
  });
}
