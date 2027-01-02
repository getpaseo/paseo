import { retainAttachmentForGarbageCollection } from "@/attachments/gc-retention";
import type { DraftSendHold } from "@/stores/draft-store";
import { i18n } from "@/i18n/i18next";
import { isDaemonConnectionLostError } from "@/utils/daemon-connection-error";

export type { DraftSendHold };
export type AgentInputSubmitResult = "noop" | "queued" | "submitted" | "failed";

function collectManagedAttachmentIds(attachments: readonly unknown[]): string[] {
  const ids: string[] = [];
  for (const attachment of attachments) {
    if (typeof attachment !== "object" || attachment === null || !("kind" in attachment)) {
      continue;
    }
    if (
      attachment.kind === "image" &&
      "metadata" in attachment &&
      typeof attachment.metadata === "object" &&
      attachment.metadata !== null &&
      "id" in attachment.metadata &&
      typeof attachment.metadata.id === "string"
    ) {
      ids.push(attachment.metadata.id);
      continue;
    }
    if (
      attachment.kind === "browser_element" &&
      "attachment" in attachment &&
      typeof attachment.attachment === "object" &&
      attachment.attachment !== null &&
      "screenshot" in attachment.attachment &&
      typeof attachment.attachment.screenshot === "object" &&
      attachment.attachment.screenshot !== null &&
      "id" in attachment.attachment.screenshot &&
      typeof attachment.attachment.screenshot.id === "string"
    ) {
      ids.push(attachment.attachment.screenshot.id);
    }
  }
  return ids;
}

export interface AgentInputSubmitActionInput<TAttachment> {
  message: string;
  attachments: TAttachment[];
  hasExternalContent?: boolean;
  allowEmptySubmit?: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  forceSend?: boolean;
  isAgentRunning: boolean;
  canSubmit: boolean;
  /** Resolves once the host has the message in its queue. */
  queueMessage: (input: { message: string; attachments: TAttachment[] }) => Promise<void>;
  submitMessage: (input: { message: string; attachments: TAttachment[] }) => Promise<void>;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  /** Runs the synchronous composer clear while keeping the pre-send active draft persisted on disk. */
  holdDraftForSend?: (clearComposer: () => void) => DraftSendHold;
  setUserInput: (text: string) => void;
  setAttachments: (attachments: TAttachment[]) => void;
  getDraftRevision: () => number;
  setSendError: (message: string | null) => void;
  setIsProcessing: (isProcessing: boolean) => void;
  onSubmitError?: (error: unknown) => void;
  failedToSendMessage?: string;
}

function clearComposerForSubmit<TAttachment>(
  input: Pick<
    AgentInputSubmitActionInput<TAttachment>,
    "holdDraftForSend" | "setUserInput" | "setAttachments"
  >,
): DraftSendHold | undefined {
  const clearComposer = () => {
    input.setUserInput("");
    input.setAttachments([]);
  };
  if (input.holdDraftForSend) {
    return input.holdDraftForSend(clearComposer);
  }
  clearComposer();
  return undefined;
}

function isSubmittedDraftCurrent<TAttachment>(input: {
  shouldClearOnSubmit: boolean;
  draftHold: DraftSendHold | undefined;
  submittedRevision: number | null;
  getDraftRevision: AgentInputSubmitActionInput<TAttachment>["getDraftRevision"];
}): boolean {
  if (!input.shouldClearOnSubmit) {
    return false;
  }
  return input.draftHold
    ? input.draftHold.isCurrent()
    : input.getDraftRevision() === input.submittedRevision;
}

function restoreComposerAfterFailure<TAttachment>(
  input: Pick<AgentInputSubmitActionInput<TAttachment>, "setUserInput" | "setAttachments">,
  draftHold: DraftSendHold | undefined,
  trimmedMessage: string,
  attachments: TAttachment[],
): void {
  const restoreComposer = () => {
    input.setUserInput(trimmedMessage);
    input.setAttachments(attachments);
  };
  if (draftHold) {
    draftHold.restore(restoreComposer);
    return;
  }
  restoreComposer();
}

export async function submitAgentInput<TAttachment>(
  input: AgentInputSubmitActionInput<TAttachment>,
): Promise<AgentInputSubmitResult> {
  const trimmedMessage = input.message.trim();
  const attachments = input.attachments;
  const shouldClearOnSubmit = input.submitBehavior !== "preserve-and-lock";

  if (
    !trimmedMessage &&
    attachments.length === 0 &&
    !input.hasExternalContent &&
    !input.allowEmptySubmit
  ) {
    return "noop";
  }

  if (!input.canSubmit) {
    return "noop";
  }

  const shouldQueue = input.isAgentRunning && !input.forceSend;

  // Retain local attachment files before clearing the draft so scheduled GC cannot
  // delete them while delivery is in flight (especially queued sends that add no
  // timeline row) or before a failed send restores them to the composer.
  const releaseAttachments = collectManagedAttachmentIds(attachments).map((id) =>
    retainAttachmentForGarbageCollection(id),
  );

  let draftHold: DraftSendHold | undefined;

  try {
    // Clear immediately so the submitted timeline row and composer state stay in sync.
    if (shouldClearOnSubmit) {
      draftHold = clearComposerForSubmit(input);
    }
    const submittedRevision = shouldClearOnSubmit ? input.getDraftRevision() : null;
    input.setSendError(null);
    input.setIsProcessing(true);
    const isCurrentDraft = () =>
      isSubmittedDraftCurrent({
        shouldClearOnSubmit,
        draftHold,
        submittedRevision,
        getDraftRevision: input.getDraftRevision,
      });

    try {
      const deliver = shouldQueue ? input.queueMessage : input.submitMessage;
      await deliver({ message: trimmedMessage, attachments });
      if (!shouldClearOnSubmit || isCurrentDraft()) {
        input.clearDraft("sent");
      }
      input.setIsProcessing(false);
      return shouldQueue ? "queued" : "submitted";
    } catch (error) {
      input.onSubmitError?.(error);
      if (isCurrentDraft()) {
        restoreComposerAfterFailure(input, draftHold, trimmedMessage, attachments);
      }
      if (!(error instanceof SubmitErrorShownByCaller)) {
        input.setSendError(describeSendError(error, input.failedToSendMessage));
      }
      input.setIsProcessing(false);
      return "failed";
    }
  } finally {
    draftHold?.release();
    for (const release of releaseAttachments) {
      release();
    }
  }
}

/**
 * A rejection whose message the caller already shows through the composer's `error` prop. The
 * composer restores the draft and keeps no copy of the message.
 */
export class SubmitErrorShownByCaller extends Error {}

function describeSendError(error: unknown, fallback?: string): string {
  if (isDaemonConnectionLostError(error)) {
    return i18n.t("composer.errors.sendConnectionLost");
  }
  return error instanceof Error
    ? error.message
    : (fallback ?? i18n.t("composer.errors.failedToSend"));
}
