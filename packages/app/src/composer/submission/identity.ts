import {
  AgentProviderSwitchError,
  DaemonClientClosedError,
  DaemonConnectionError,
  DaemonRequestError,
  DaemonUnsupportedCapabilityError,
} from "@getpaseo/client/internal/daemon-client";
import { AttachmentUploadError, type PreparedImagePayload } from "@/attachments/service";
import type { ComposerAttachment } from "@/attachments/types";
import {
  splitComposerAttachmentsForSubmit,
  type ComposerAttachmentSubmitFormat,
} from "@/composer/attachments/submit";
import type { StagedProviderSwitch } from "@/composer/provider-switch";
import { submitAgentInput, type AgentInputSubmitResult } from "@/composer/submit";
import { generateMessageId } from "@/types/stream";

export interface MessageSubmissionRetryOptions {
  clientMessageId: string;
  preparedImages?: PreparedImagePayload;
  onPreparedImages: (payload: PreparedImagePayload) => void;
}

export interface MessageSubmissionIdentity {
  serverId: string;
  agentId: string;
  clientMessageId: string;
  fingerprint: string;
  draftRevision: number | null;
  preparedImages?: PreparedImagePayload;
  /** Consecutive `agent_request_outcome_unknown` rejections observed for this ID. */
  unknownOutcomeCount: number;
}

const submissionIdentities = new Map<string, MessageSubmissionIdentity>();

function identityKey(serverId: string, agentId: string): string {
  return `${serverId}\0${agentId}`;
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, candidate: unknown) => {
    if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
      return Object.fromEntries(
        Object.entries(candidate as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    return candidate;
  });
}

function isServerOutcomeUnknownError(error: unknown): boolean {
  return (
    (error instanceof DaemonRequestError || error instanceof AgentProviderSwitchError) &&
    error.code === "agent_request_outcome_unknown"
  );
}

/**
 * Only failures where the transport may already have delivered the request to the daemon
 * preserve `clientMessageId` on an unchanged retry. Definite rejections and pre-send
 * errors mint a fresh ID on the next attempt.
 */
export function isAmbiguousDeliveryError(error: unknown): boolean {
  if (error instanceof DaemonConnectionError && error.outcome === "unknown") {
    return true;
  }
  return isServerOutcomeUnknownError(error);
}

/**
 * Failures that occur before the request leaves the client cannot have resolved
 * a prior ambiguous attempt on the host.
 */
export function isPreSendRetryError(error: unknown): boolean {
  if (error instanceof DaemonConnectionError) {
    return error.outcome !== "unknown";
  }
  return (
    error instanceof DaemonClientClosedError ||
    error instanceof DaemonUnsupportedCapabilityError ||
    error instanceof AttachmentUploadError
  );
}

export function buildSubmissionFingerprint(input: {
  text: string;
  attachments: ComposerAttachment[];
  attachmentSubmitFormat?: ComposerAttachmentSubmitFormat;
  stagedProviderSwitch?: StagedProviderSwitch | null;
}): string {
  const wire = splitComposerAttachmentsForSubmit(input.attachments, {
    format: input.attachmentSubmitFormat,
  });
  const sw = input.stagedProviderSwitch;
  return stableStringify({
    text: input.text.trim(),
    images: wire.images.map((image) => ({
      id: image.id,
      storageKey: image.storageKey,
      mimeType: image.mimeType,
    })),
    attachments: wire.attachments,
    stagedProviderSwitch: sw
      ? {
          provider: sw.provider,
          model: sw.model,
          modeId: sw.modeId,
          thinkingOptionId: sw.thinkingOptionId,
          providerOptions: sw.providerOptions ?? null,
        }
      : null,
  });
}

export function saveMessageSubmissionIdentity(record: MessageSubmissionIdentity): void {
  submissionIdentities.set(identityKey(record.serverId, record.agentId), record);
}

export function getMessageSubmissionIdentity(
  serverId: string,
  agentId: string,
): MessageSubmissionIdentity | undefined {
  return submissionIdentities.get(identityKey(serverId, agentId));
}

export function clearMessageSubmissionIdentity(serverId: string, agentId: string): void {
  submissionIdentities.delete(identityKey(serverId, agentId));
}

export function resetAllMessageSubmissionIdentities(): void {
  submissionIdentities.clear();
}

export function reconcileSubmissionIdentityAfterAttempt(input: {
  serverId: string;
  agentId: string;
  shouldUseAgentRetry: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  draftSuperseded?: boolean;
  result: AgentInputSubmitResult;
  error?: unknown;
  clientMessageId: string;
  fingerprint: string | null;
  draftRevision: number | null;
  preparedImages?: PreparedImagePayload;
  matchedUnknownOutcomeCount?: number;
  matchedRetry: boolean;
}): void {
  if (!input.shouldUseAgentRetry || input.result === "noop") return;
  if (input.result === "submitted" || input.result === "queued") {
    clearMessageSubmissionIdentity(input.serverId, input.agentId);
    return;
  }
  if (input.submitBehavior === "preserve-and-lock" || input.draftSuperseded || !input.fingerprint) {
    clearMessageSubmissionIdentity(input.serverId, input.agentId);
    return;
  }
  if (isServerOutcomeUnknownError(input.error)) {
    const unknownOutcomeCount = (input.matchedUnknownOutcomeCount ?? 0) + 1;
    // Allow one retry with the same ID so a late turn settlement can deduplicate, then mint a fresh ID.
    if (unknownOutcomeCount >= 2) {
      clearMessageSubmissionIdentity(input.serverId, input.agentId);
      return;
    }
    saveMessageSubmissionIdentity({
      serverId: input.serverId,
      agentId: input.agentId,
      clientMessageId: input.clientMessageId,
      fingerprint: input.fingerprint,
      draftRevision: input.draftRevision,
      preparedImages: input.preparedImages,
      unknownOutcomeCount,
    });
    return;
  }
  if (
    isAmbiguousDeliveryError(input.error) ||
    (input.matchedRetry && isPreSendRetryError(input.error))
  ) {
    saveMessageSubmissionIdentity({
      serverId: input.serverId,
      agentId: input.agentId,
      clientMessageId: input.clientMessageId,
      fingerprint: input.fingerprint,
      draftRevision: input.draftRevision,
      preparedImages: input.preparedImages,
      unknownOutcomeCount: input.matchedUnknownOutcomeCount ?? 0,
    });
    return;
  }
  clearMessageSubmissionIdentity(input.serverId, input.agentId);
}

export interface ExecuteAgentMessageSubmissionInput {
  serverId: string;
  agentId: string;
  shouldUseAgentRetry: boolean;
  message: string;
  attachments: ComposerAttachment[];
  attachmentSubmitFormat?: ComposerAttachmentSubmitFormat;
  stagedProviderSwitch?: StagedProviderSwitch | null;
  hasExternalContent?: boolean;
  allowEmptySubmit?: boolean;
  submitBehavior?: "clear" | "preserve-and-lock";
  forceSend?: boolean;
  isAgentRunning: boolean;
  canSubmit: boolean;
  getDraftRevision: () => number;
  clearDraft: (lifecycle: "sent" | "abandoned") => void;
  setUserInput: (text: string) => void;
  setAttachments: (attachments: ComposerAttachment[]) => void;
  setSendError: (message: string | null) => void;
  setIsProcessing: (isProcessing: boolean) => void;
  failedToSendMessage?: string;
  onBeginDeliver?: (attachments: ComposerAttachment[]) => void;
  onCompleteSubmit?: (input: {
    result: AgentInputSubmitResult;
    outgoingAttachments: ComposerAttachment[];
  }) => void;
  onSubmitError?: (error: unknown) => void;
  queueMessage: (input: {
    message: string;
    attachments: ComposerAttachment[];
    retry?: MessageSubmissionRetryOptions;
  }) => Promise<void>;
  submitMessage: (input: {
    message: string;
    attachments: ComposerAttachment[];
    retry?: MessageSubmissionRetryOptions;
  }) => Promise<void>;
}

export async function executeAgentMessageSubmission(
  input: ExecuteAgentMessageSubmissionInput,
): Promise<AgentInputSubmitResult> {
  const fingerprint = input.shouldUseAgentRetry
    ? buildSubmissionFingerprint({
        text: input.message,
        attachments: input.attachments,
        attachmentSubmitFormat: input.attachmentSubmitFormat,
        stagedProviderSwitch: input.stagedProviderSwitch,
      })
    : null;
  const currentRevision = input.shouldUseAgentRetry ? input.getDraftRevision() : null;
  const existing =
    input.shouldUseAgentRetry && fingerprint
      ? getMessageSubmissionIdentity(input.serverId, input.agentId)
      : undefined;
  const matched =
    existing &&
    existing.fingerprint === fingerprint &&
    (existing.draftRevision === null || existing.draftRevision === currentRevision)
      ? existing
      : undefined;
  const clientMessageId = matched?.clientMessageId ?? generateMessageId();
  let preparedImages = matched?.preparedImages;
  let submitError: unknown = null;
  let clearedDraftRevision: number | null = null;
  let draftSuperseded = false;

  const retryOptions: MessageSubmissionRetryOptions | undefined = input.shouldUseAgentRetry
    ? {
        clientMessageId,
        preparedImages,
        onPreparedImages: (payload) => {
          preparedImages = payload;
        },
      }
    : undefined;

  const result = await submitAgentInput({
    message: input.message,
    attachments: input.attachments,
    hasExternalContent: input.hasExternalContent,
    allowEmptySubmit: input.allowEmptySubmit,
    forceSend: input.forceSend,
    submitBehavior: input.submitBehavior,
    isAgentRunning: input.isAgentRunning,
    canSubmit: input.canSubmit,
    queueMessage: async ({ message, attachments }) => {
      if (input.submitBehavior !== "preserve-and-lock") {
        clearedDraftRevision = input.getDraftRevision();
        input.onBeginDeliver?.(attachments);
      }
      await input.queueMessage({ message, attachments, retry: retryOptions });
    },
    submitMessage: async ({ message, attachments }) => {
      if (input.submitBehavior !== "preserve-and-lock") {
        clearedDraftRevision = input.getDraftRevision();
        input.onBeginDeliver?.(attachments);
      }
      await input.submitMessage({ message, attachments, retry: retryOptions });
    },
    clearDraft: input.clearDraft,
    getDraftRevision: input.getDraftRevision,
    setUserInput: input.setUserInput,
    setAttachments: input.setAttachments,
    setSendError: input.setSendError,
    setIsProcessing: input.setIsProcessing,
    onSubmitError: (error) => {
      submitError = error;
      draftSuperseded =
        input.submitBehavior !== "preserve-and-lock" &&
        clearedDraftRevision !== null &&
        input.getDraftRevision() !== clearedDraftRevision;
      input.onSubmitError?.(error);
    },
    failedToSendMessage: input.failedToSendMessage,
  });

  input.onCompleteSubmit?.({
    result,
    outgoingAttachments: input.attachments,
  });

  reconcileSubmissionIdentityAfterAttempt({
    serverId: input.serverId,
    agentId: input.agentId,
    shouldUseAgentRetry: input.shouldUseAgentRetry,
    submitBehavior: input.submitBehavior,
    draftSuperseded,
    result,
    error: submitError,
    clientMessageId,
    fingerprint,
    draftRevision:
      input.shouldUseAgentRetry && input.submitBehavior !== "preserve-and-lock"
        ? input.getDraftRevision()
        : null,
    preparedImages,
    matchedUnknownOutcomeCount: matched?.unknownOutcomeCount,
    matchedRetry: Boolean(matched),
  });

  return result;
}
