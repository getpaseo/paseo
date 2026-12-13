import type { SelectedFile } from "@/attachments/selected-file";
import { prepareImageAttachmentsForSend, withRetainedAttachments } from "@/attachments/service";
import { AUDIO_UPLOAD_MAX_BYTES, FILE_UPLOAD_MAX_BYTES } from "@/attachments/upload-limit";
import { resolveAudioMimeType } from "@/attachments/file-types";
import type { AgentProvider, ProviderOptions } from "@getpaseo/protocol/agent-types";
import { isLeadingSlashCommand } from "@getpaseo/protocol/timeline-turn";
import { optimisticEnqueueAgentMessage } from "@/agent-queue";
import type { SyncClient } from "@/sync";
import type {
  ActiveTurnBehavior,
  AgentActiveTurnBehavior,
  AgentAttachment,
  AgentSnapshotPayload,
  ForgeSearchItem,
  UploadedFileAttachment,
} from "@getpaseo/protocol/messages";
import { AgentProviderSwitchError } from "@getpaseo/client/internal/daemon-client";
import type { StagedProviderSwitch } from "@/composer/provider-switch";
import type {
  AttachmentMetadata,
  ComposerAttachment,
  UserComposerAttachment,
} from "@/attachments/types";
import { isWorkspaceAttachment } from "@/attachments/workspace-attachment-utils";
import { forgeItemKey } from "@/composer/attachments/forge-item-key";
import {
  splitComposerAttachmentsForSubmit,
  type ComposerAttachmentSubmitFormat,
} from "@/composer/attachments/submit";
import {
  createPendingProviderSwitchItem,
  createUserMessage,
  generateMessageId,
  toDaemonUploadedImageAttachments,
  type ProviderSwitchItem,
  type UserMessageItem,
} from "@/types/stream";
import type { MessageSubmissionRejectionOutcome } from "@/composer/submission/model";
import type { PickedImageAttachmentInput } from "@/hooks/image-attachment-picker";
import { i18n } from "@/i18n/i18next";

export interface AttachmentPersister {
  persistFromBlob: (input: {
    blob: Blob;
    mimeType: string;
    fileName: string | null;
  }) => Promise<AttachmentMetadata>;
  persistFromFileUri: (input: {
    uri: string;
    mimeType: string;
    fileName: string | null;
  }) => Promise<AttachmentMetadata>;
  persistFromDataUrl: (input: {
    dataUrl: string;
    mimeType: string;
    fileName: string | null;
  }) => Promise<AttachmentMetadata>;
  deleteAttachments: (metadata: AttachmentMetadata[]) => Promise<void> | void;
}

export interface ComposerSendClient {
  sendAgentMessage: (
    agentId: string,
    text: string,
    options: {
      messageId: string;
      activeTurnBehavior?: AgentActiveTurnBehavior;
      images?: Array<{ data: string; mimeType: string }>;
      attachments: ReturnType<typeof splitComposerAttachmentsForSubmit>["attachments"];
    },
  ) => Promise<unknown>;
  switchAgentProvider?: (
    agentId: string,
    options: {
      provider: AgentProvider;
      model?: string | null;
      modeId?: string | null;
      thinkingOptionId?: string | null;
      providerOptions?: ProviderOptions;
      text: string;
      messageId: string;
      images?: Array<{ data: string; mimeType: string }>;
      attachments?: ReturnType<typeof splitComposerAttachmentsForSubmit>["attachments"];
      activeTurnBehavior?: "queue";
    },
  ) => Promise<{ agent?: AgentSnapshotPayload }>;
  uploadFile: (input: { fileName: string; mimeType: string; bytes: Uint8Array }) => Promise<{
    requestId: string;
    file: UploadedFileAttachment | null;
    error: string | null;
  }>;
  getLastServerInfoMessage: () => { features?: { uploadedImageAttachments?: boolean } } | null;
  sync?: SyncClient["sync"];
}

export interface ComposerCancelClient {
  cancelAgent: (agentId: string) => Promise<void> | void;
}

export interface MessageSubmissionWriter {
  begin: (
    agentId: string,
    message: UserMessageItem,
    options?: { providerSwitch?: ProviderSwitchItem },
  ) => void;
  accept: (agentId: string, clientMessageId: string) => void;
  reject: (agentId: string, clientMessageId: string) => MessageSubmissionRejectionOutcome;
}

export async function pickAndPersistImages(input: {
  pickImages: () => Promise<PickedImageAttachmentInput[] | null>;
  persister: Pick<
    AttachmentPersister,
    "persistFromBlob" | "persistFromFileUri" | "persistFromDataUrl"
  >;
}): Promise<AttachmentMetadata[]> {
  const result = await input.pickImages();
  if (!result?.length) return [];
  return await Promise.all(
    result.map(async (picked) => {
      const fileName = picked.fileName ?? null;
      const mimeType = picked.mimeType;
      if (picked.source.kind === "blob") {
        return await input.persister.persistFromBlob({
          blob: picked.source.blob,
          mimeType,
          fileName,
        });
      }
      if (picked.source.kind === "data_url") {
        return await input.persister.persistFromDataUrl({
          dataUrl: picked.source.dataUrl,
          mimeType,
          fileName,
        });
      }
      return await input.persister.persistFromFileUri({
        uri: picked.source.uri,
        mimeType,
        fileName,
      });
    }),
  );
}

/**
 * Uploads picked files to the host. With `role: "audio"` each file must be audio within the audio
 * cap, and the attachment asks the host to let the model hear it instead of naming its path.
 */
export async function uploadFileAttachments(input: {
  client: Pick<ComposerSendClient, "uploadFile">;
  files: SelectedFile[];
  role?: "audio";
}): Promise<Extract<ComposerAttachment, { kind: "file" }>[]> {
  const result: Extract<ComposerAttachment, { kind: "file" }>[] = [];
  const prepared: Array<{ fileName: string; mimeType: string; bytes: Uint8Array }> = [];
  const isAudio = input.role === "audio";

  for (const file of input.files) {
    const mimeType = isAudio
      ? resolveAudioMimeType({ mimeType: file.mimeType, path: file.fileName })
      : file.mimeType;
    if (!mimeType) {
      throw new Error(i18n.t("composer.errors.notAudioFile", { fileName: file.fileName }));
    }
    const bytes = await file.readBytes();
    if (bytes.byteLength > (isAudio ? AUDIO_UPLOAD_MAX_BYTES : FILE_UPLOAD_MAX_BYTES)) {
      throw new Error(
        i18n.t("composer.errors.fileTooLarge", {
          size: isAudio ? "25MB" : "50MB",
          fileName: file.fileName,
        }),
      );
    }
    prepared.push({ fileName: file.fileName, mimeType, bytes });
  }

  for (const file of prepared) {
    const response = await input.client.uploadFile(file);
    if (response.error || !response.file) {
      throw new Error(response.error ?? "Upload failed.");
    }
    result.push({
      kind: "file",
      attachment: isAudio ? { ...response.file, role: "audio" } : response.file,
    });
  }

  return result;
}

export function removeComposerAttachmentAtIndex<T extends ComposerAttachment>(input: {
  attachments: T[];
  index: number;
  deleteAttachments: AttachmentPersister["deleteAttachments"];
}): T[] {
  const removed = input.attachments[input.index];
  if (removed?.kind === "image") {
    void input.deleteAttachments([removed.metadata]);
  }
  return input.attachments.filter((_, i) => i !== input.index);
}

export interface CancelComposerAgentInput {
  client: ComposerCancelClient | null;
  agentId: string;
  isAgentRunning: boolean;
  isConnected: boolean;
}

export function cancelComposerAgent(input: CancelComposerAgentInput): Promise<void> | null {
  if (!input.isAgentRunning) return null;
  if (!input.isConnected || !input.client) return null;
  try {
    return Promise.resolve(input.client.cancelAgent(input.agentId));
  } catch (error) {
    return Promise.reject(error);
  }
}

export interface DispatchComposerAgentMessageInput {
  client: ComposerSendClient;
  agentId: string;
  text: string;
  attachments: ComposerAttachment[];
  attachmentSubmitFormat?: ComposerAttachmentSubmitFormat;
  uploadImages?: (images: AttachmentMetadata[]) => Promise<UploadedFileAttachment[] | undefined>;
  submission: MessageSubmissionWriter;
  activeTurnBehavior?: ActiveTurnBehavior;
  activeTurnId?: string;
  supportsActiveTurnSteering?: boolean;
  currentProvider?: AgentProvider | null;
  currentModel?: string | null;
  stagedProviderSwitch?: StagedProviderSwitch | null;
  onProviderSwitchCommitted?: (agent: AgentSnapshotPayload | undefined) => void | Promise<void>;
  onProviderSwitchQueued?: () => void;
}

function buildPendingProviderSwitch(
  input: DispatchComposerAgentMessageInput,
  clientMessageId: string,
  timestamp: Date,
): ProviderSwitchItem | undefined {
  if (
    !input.stagedProviderSwitch ||
    !input.client.switchAgentProvider ||
    !input.currentProvider ||
    input.stagedProviderSwitch.provider === input.currentProvider
  ) {
    return undefined;
  }
  return createPendingProviderSwitchItem({
    clientMessageId,
    fromProvider: input.currentProvider,
    toProvider: input.stagedProviderSwitch.provider,
    fromModel: input.currentModel ?? null,
    toModel: input.stagedProviderSwitch.model,
    timestamp,
  });
}

function isQueuedDeliveryResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "deliveryStatus" in result &&
    result.deliveryStatus === "queued"
  );
}

export function resolveOptimisticSteerTurnId(input: {
  activeTurnBehavior?: ActiveTurnBehavior;
  activeTurnId?: string;
  stagedProviderSwitch?: StagedProviderSwitch | null;
  supportsActiveTurnSteering?: boolean;
  text: string;
}): string | undefined {
  if (input.activeTurnBehavior !== "steer") return undefined;
  if (!input.activeTurnId) return undefined;
  if (input.stagedProviderSwitch) return undefined;
  // COMPAT(supportsActiveTurnSteering): added in v0.21.1, remove after 2027-06-12 once daemon floor >= v0.21.1.
  if (input.supportsActiveTurnSteering === false) return undefined;
  if (isLeadingSlashCommand(input.text)) return undefined;
  return input.activeTurnId;
}

export async function dispatchComposerAgentMessage(
  input: DispatchComposerAgentMessageInput,
): Promise<void> {
  const wirePayload = splitComposerAttachmentsForSubmit(input.attachments, {
    format: input.attachmentSubmitFormat,
  });
  const clientMessageId = generateMessageId();
  const timestamp = new Date();
  const sent = separateUploadedImages(wirePayload.attachments);
  const optimisticTurnId = resolveOptimisticSteerTurnId({
    activeTurnBehavior: input.activeTurnBehavior,
    activeTurnId: input.activeTurnId,
    stagedProviderSwitch: input.stagedProviderSwitch,
    supportsActiveTurnSteering: input.supportsActiveTurnSteering,
    text: input.text,
  });
  const userMessage = createUserMessage({
    clientMessageId,
    text: input.text,
    timestamp,
    images: [...wirePayload.images, ...sent.images],
    attachments: sent.attachments,
    ...(optimisticTurnId ? { turnId: optimisticTurnId } : {}),
  });
  const pendingProviderSwitch = buildPendingProviderSwitch(input, clientMessageId, timestamp);
  input.submission.begin(
    input.agentId,
    userMessage,
    pendingProviderSwitch ? { providerSwitch: pendingProviderSwitch } : undefined,
  );
  try {
    const imagePayload = await prepareImagePayload(input, wirePayload.images);
    if (input.stagedProviderSwitch && input.client.switchAgentProvider) {
      const result = await input.client.switchAgentProvider(input.agentId, {
        provider: input.stagedProviderSwitch.provider,
        model: input.stagedProviderSwitch.model,
        modeId: input.stagedProviderSwitch.modeId,
        thinkingOptionId: input.stagedProviderSwitch.thinkingOptionId,
        providerOptions: input.stagedProviderSwitch.providerOptions,
        text: input.text,
        messageId: clientMessageId,
        ...(imagePayload.images ? { images: imagePayload.images } : {}),
        attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
      });
      if (isQueuedDeliveryResult(result)) {
        input.submission.reject(input.agentId, clientMessageId);
        input.onProviderSwitchQueued?.();
        return;
      }
      input.submission.accept(input.agentId, clientMessageId);
      await input.onProviderSwitchCommitted?.(result.agent);
      return;
    }
    const result = await input.client.sendAgentMessage(input.agentId, input.text, {
      messageId: clientMessageId,
      ...(input.activeTurnBehavior ? { activeTurnBehavior: input.activeTurnBehavior } : {}),
      ...(imagePayload.images ? { images: imagePayload.images } : {}),
      attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
    });
    if (isQueuedDeliveryResult(result)) {
      input.submission.reject(input.agentId, clientMessageId);
      return;
    }
    input.submission.accept(input.agentId, clientMessageId);
  } catch (error) {
    input.submission.reject(input.agentId, clientMessageId);
    if (error instanceof AgentProviderSwitchError && error.agent) {
      await input.onProviderSwitchCommitted?.(error.agent);
    }
    throw error;
  }
}

async function prepareImagePayload(
  input: Pick<DispatchComposerAgentMessageInput, "client" | "uploadImages">,
  images: AttachmentMetadata[],
) {
  return await withRetainedAttachments(images, async () => {
    if (input.uploadImages) return { attachments: await input.uploadImages(images) };
    return await prepareImageAttachmentsForSend({ client: input.client, images });
  });
}

/** Images the host already holds render as images, the way its timeline echo does. */
function separateUploadedImages(attachments: AgentAttachment[]) {
  const uploads: UploadedFileAttachment[] = [];
  const rest: AgentAttachment[] = [];
  for (const attachment of attachments) {
    if (attachment.type === "uploaded_file" && attachment.role === "image") {
      uploads.push(attachment);
    } else {
      rest.push(attachment);
    }
  }
  const images = toDaemonUploadedImageAttachments(
    uploads.map(({ id, fileName, mimeType, size, path }) => ({
      id,
      fileName,
      mimeType,
      size,
      path,
    })),
  );
  return { images: images ?? [], attachments: rest };
}

function buildOptimisticQueueItem(input: {
  messageId: string;
  text: string;
  wirePayload: ReturnType<typeof splitComposerAttachmentsForSubmit>;
  stagedProviderSwitch: StagedProviderSwitch | null | undefined;
  canSwitchProvider: boolean;
}) {
  const attachments: AgentAttachment[] = [
    ...input.wirePayload.attachments,
    ...input.wirePayload.images.map(
      (image): UploadedFileAttachment => ({
        type: "uploaded_file",
        id: image.id,
        fileName: image.fileName ?? "image",
        mimeType: image.mimeType,
        size: 0,
        path: "",
        role: "image",
      }),
    ),
  ];
  const sw = input.canSwitchProvider ? input.stagedProviderSwitch : null;
  const providerSwitch = sw
    ? {
        provider: sw.provider,
        ...(sw.model !== null ? { model: sw.model } : {}),
        ...(sw.modeId !== null ? { modeId: sw.modeId } : {}),
        ...(sw.thinkingOptionId !== null ? { thinkingOptionId: sw.thinkingOptionId } : {}),
        ...(sw.providerOptions ? { providerOptions: sw.providerOptions } : {}),
      }
    : undefined;
  return {
    id: input.messageId,
    enqueuedAt: new Date().toISOString(),
    text: input.text,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(providerSwitch ? { providerSwitch } : {}),
    sender: { kind: "user" as const },
    held: false,
    state: "queued" as const,
  };
}

/**
 * Hands a message to the host's queue. The timeline gets no row until the host dispatches it;
 * until then the queue track shows it optimistically while the send is in flight. A staged
 * provider switch goes with the message: the host switches when the message's turn comes.
 */
export async function enqueueComposerAgentMessage(
  input: Omit<
    DispatchComposerAgentMessageInput,
    | "submission"
    | "activeTurnBehavior"
    | "activeTurnId"
    | "supportsActiveTurnSteering"
    | "onProviderSwitchCommitted"
  > & { onProviderSwitchQueued?: () => void },
): Promise<void> {
  const text = input.text.trim();
  if (!text && input.attachments.length === 0) return;
  const wirePayload = splitComposerAttachmentsForSubmit(input.attachments, {
    format: input.attachmentSubmitFormat,
  });
  const messageId = generateMessageId();
  const optimistic = input.client.sync
    ? optimisticEnqueueAgentMessage(
        { sync: input.client.sync },
        input.agentId,
        buildOptimisticQueueItem({
          messageId,
          text,
          wirePayload,
          stagedProviderSwitch: input.stagedProviderSwitch,
          canSwitchProvider: Boolean(input.client.switchAgentProvider),
        }),
      )
    : null;
  try {
    const imagePayload = await prepareImagePayload(input, wirePayload.images);
    const queued = {
      messageId,
      activeTurnBehavior: "queue" as const,
      ...(imagePayload.images ? { images: imagePayload.images } : {}),
      attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
    };
    if (input.stagedProviderSwitch && input.client.switchAgentProvider) {
      await input.client.switchAgentProvider(input.agentId, {
        ...input.stagedProviderSwitch,
        ...queued,
        text,
      });
      optimistic?.commit();
      input.onProviderSwitchQueued?.();
      return;
    }
    await input.client.sendAgentMessage(input.agentId, text, queued);
    optimistic?.commit();
  } catch (error) {
    optimistic?.rollback();
    throw error;
  }
}

export interface OpenComposerAttachmentInput {
  attachment: ComposerAttachment;
  setLightboxMetadata: (metadata: AttachmentMetadata) => void;
  openWorkspaceAttachment: (input: { attachment: ComposerAttachment }) => boolean;
  openExternalUrl: (url: string) => void;
}

export function openComposerAttachment(input: OpenComposerAttachmentInput): void {
  if (input.attachment.kind === "image") {
    input.setLightboxMetadata(input.attachment.metadata);
    return;
  }
  if (input.attachment.kind === "file" || input.attachment.kind === "workspace_file") {
    return;
  }
  if (input.attachment.kind === "agent_attachment") {
    // An uploaded image opens through its pill, which holds the downloaded copy.
    if ("url" in input.attachment.attachment) {
      input.openExternalUrl(input.attachment.attachment.url);
    }
    return;
  }
  if (isWorkspaceAttachment(input.attachment)) {
    input.openWorkspaceAttachment({ attachment: input.attachment });
    return;
  }
  input.openExternalUrl(input.attachment.item.url);
}

export function buildForgeAttachment(item: ForgeSearchItem): UserComposerAttachment {
  return item.kind === "change_request"
    ? { kind: "forge_change_request", item }
    : { kind: "forge_issue", item };
}

export function toggleForgeAttachment(
  current: UserComposerAttachment[],
  item: ForgeSearchItem,
): UserComposerAttachment[] {
  const matches = (attachment: UserComposerAttachment) => isSameForgeItem(attachment, item);
  if (current.some(matches)) {
    return current.filter((attachment) => !matches(attachment));
  }
  return [...current, buildForgeAttachment(item)];
}

interface ToggleForgeAttachmentFromPickerInput {
  current: UserComposerAttachment[];
  item: ForgeSearchItem;
  markForgeAttachmentRemoved: (attachment: UserComposerAttachment) => void;
}

export function toggleForgeAttachmentFromPicker({
  current,
  item,
  markForgeAttachmentRemoved,
}: ToggleForgeAttachmentFromPickerInput): UserComposerAttachment[] {
  const existingAttachment = current.find((attachment) => isSameForgeItem(attachment, item));
  if (existingAttachment) {
    markForgeAttachmentRemoved(existingAttachment);
  }
  return toggleForgeAttachment(current, item);
}

export function findForgeItemByOption(
  items: readonly ForgeSearchItem[],
  optionId: string,
): ForgeSearchItem | undefined {
  return items.find((candidate) => `${candidate.kind}:${candidate.number}` === optionId);
}

export function isAttachmentSelectedForForgeItem(
  current: readonly ComposerAttachment[],
  item: ForgeSearchItem,
): boolean {
  return current.some((attachment) => isSameForgeItem(attachment, item));
}

function isSameForgeItem(attachment: ComposerAttachment, item: ForgeSearchItem): boolean {
  return forgeItemKey(attachment) === `${item.kind}:${item.number}`;
}
