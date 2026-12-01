import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import type { PreparedImagePayload } from "@/attachments/service";
import type { ComposerAttachment } from "@/attachments/types";
import {
  splitComposerAttachmentsForSubmit,
  type ComposerAttachmentSubmitFormat,
} from "@/composer/attachments/submit";
import type { StagedProviderSwitch } from "@/composer/provider-switch";

export interface ComposerRetryRecord {
  serverId: string;
  agentId: string;
  clientMessageId: string;
  fingerprint: string;
  preparedImages?: PreparedImagePayload;
}

const retryRecords = new Map<string, ComposerRetryRecord>();

function retryKey(serverId: string, agentId: string): string {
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

/**
 * Only failures where the transport may already have delivered the request to the daemon
 * preserve `clientMessageId` on an unchanged retry. Definite rejections and pre-send
 * errors mint a fresh ID on the next attempt.
 */
export function isAmbiguousDeliveryError(error: unknown): boolean {
  if (error instanceof DaemonConnectionError && error.outcome === "unknown") {
    return true;
  }
  return error instanceof Error && error.message === "agent_request_outcome_unknown";
}

export function buildComposerRetryFingerprint(input: {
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

export function saveComposerRetryIdentity(record: ComposerRetryRecord): void {
  retryRecords.set(retryKey(record.serverId, record.agentId), record);
}

export function getComposerRetryIdentity(
  serverId: string,
  agentId: string,
): ComposerRetryRecord | undefined {
  return retryRecords.get(retryKey(serverId, agentId));
}

export function clearComposerRetryIdentity(serverId: string, agentId: string): void {
  retryRecords.delete(retryKey(serverId, agentId));
}

export function resetAllComposerRetryIdentities(): void {
  retryRecords.clear();
}
