import type { SelectedFile } from "@/attachments/selected-file";
import {
  type ImageSendClient,
  type ImageUploadClient,
  type PreparedImagePayload,
  prepareImageAttachmentsForSend,
  withRetainedAttachments,
} from "@/attachments/service";
import { isAmbiguousDeliveryError } from "@/utils/daemon-connection-error";
import { assertUploadSize, getUploadMaxBytes } from "@/attachments/upload-limit";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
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

interface ComposerMessagePayload {
  messageId: string;
  images?: Array<{ data: string; mimeType: string }>;
  attachments: ReturnType<typeof splitComposerAttachmentsForSubmit>["attachments"];
}

export interface ComposerSendClient extends ImageSendClient {
  getLastServerInfoMessage: () => {
    features?: { uploadedImageAttachments?: boolean; imperativeProviderSwitch?: boolean };
  } | null;
  sendAgentMessage: (
    agentId: string,
    text: string,
    options: ComposerMessagePayload & {
      activeTurnBehavior?: AgentActiveTurnBehavior;
      providerSwitch?: StagedProviderSwitch;
    },
  ) => Promise<unknown>;
  switchAgentProvider: (
    agentId: string,
    target: StagedProviderSwitch,
  ) => Promise<{ agent: AgentSnapshotPayload }>;
  // COMPAT(legacyCompoundProviderSwitch): added in v0.23.0, remove after 2027-06-27.
  switchAgentProviderAndSendLegacy: (
    agentId: string,
    options: StagedProviderSwitch & ComposerMessagePayload & { text: string },
  ) => Promise<{ agent?: AgentSnapshotPayload; deliveryStatus?: "queued" }>;
  listAgentQueue: (agentId: string) => Promise<{ items: readonly unknown[] }>;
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

export async function uploadFileAttachments(input: {
  client: ImageUploadClient;
  files: SelectedFile[];
}): Promise<Extract<ComposerAttachment, { kind: "file" }>[]> {
  const result: Extract<ComposerAttachment, { kind: "file" }>[] = [];
  const prepared: Array<{ fileName: string; mimeType: string; bytes: Uint8Array }> = [];

  const maxBytes = getUploadMaxBytes(input.client);

  for (const file of input.files) {
    const bytes = await file.readBytes(maxBytes);
    assertUploadSize({
      fileName: file.fileName,
      size: bytes.byteLength,
      maxBytes,
    });
    prepared.push({
      fileName: file.fileName,
      mimeType: file.mimeType,
      bytes,
    });
  }

  for (const file of prepared) {
    const response = await input.client.uploadFile(file);
    if (response.error || !response.file) {
      throw new Error(response.error ?? "Upload failed.");
    }
    result.push({ kind: "file", attachment: response.file });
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
  clientMessageId?: string;
  attachments: ComposerAttachment[];
  attachmentSubmitFormat?: ComposerAttachmentSubmitFormat;
  uploadImages?: (images: AttachmentMetadata[]) => Promise<UploadedFileAttachment[] | undefined>;
  preparedImages?: PreparedImagePayload;
  onPreparedImages?: (payload: PreparedImagePayload) => void;
  submission: MessageSubmissionWriter;
  activeTurnBehavior?: ActiveTurnBehavior;
  currentProvider?: AgentProvider | null;
  currentModel?: string | null;
  stagedProviderSwitch?: StagedProviderSwitch | null;
  waitForAgentArchiveSettled?: () => Promise<void>;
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

/**
 * Moves an idle chat to the staged provider and sends the message there. The switch settles before
 * the message goes out, so a failed send leaves the chat on the new provider.
 */
async function switchProviderAndSend(
  input: DispatchComposerAgentMessageInput,
  stagedProviderSwitch: StagedProviderSwitch,
  message: ComposerMessagePayload,
): Promise<unknown> {
  const { client, agentId, text } = input;
  // COMPAT(legacyCompoundProviderSwitch): added in v0.23.0, remove after 2027-06-27 once daemon
  // floor >= v0.23.0. Older hosts only switch together with a prompt.
  if (client.getLastServerInfoMessage()?.features?.imperativeProviderSwitch !== true) {
    const result = await client.switchAgentProviderAndSendLegacy(agentId, {
      ...stagedProviderSwitch,
      ...message,
      text,
    });
    await settleSentProviderSwitch(input, result, result.agent);
    return result;
  }
  // Messages already waiting were written for the current provider, so the switch goes behind them.
  const { items } = await client.listAgentQueue(agentId);
  if (items.length > 0) {
    const result = await client.sendAgentMessage(agentId, text, {
      ...message,
      activeTurnBehavior: "queue",
      providerSwitch: stagedProviderSwitch,
    });
    await settleSentProviderSwitch(input, result);
    return result;
  }
  const { agent } = await client.switchAgentProvider(agentId, stagedProviderSwitch);
  await input.onProviderSwitchCommitted?.(agent);
  return await client.sendAgentMessage(agentId, text, {
    ...message,
    ...(input.activeTurnBehavior ? { activeTurnBehavior: input.activeTurnBehavior } : {}),
  });
}

/** Reports what the host did with a switch that travelled with its message. */
async function settleSentProviderSwitch(
  input: DispatchComposerAgentMessageInput,
  result: unknown,
  agent?: AgentSnapshotPayload,
): Promise<void> {
  if (isQueuedDeliveryResult(result)) {
    input.onProviderSwitchQueued?.();
    return;
  }
  await input.onProviderSwitchCommitted?.(agent);
}

export async function dispatchComposerAgentMessage(
  input: DispatchComposerAgentMessageInput,
): Promise<void> {
  const wirePayload = splitComposerAttachmentsForSubmit(input.attachments, {
    format: input.attachmentSubmitFormat,
  });
  const clientMessageId = input.clientMessageId ?? generateMessageId();
  const timestamp = new Date();
  const sent = separateUploadedImages(wirePayload.attachments);
  const userMessage = createUserMessage({
    clientMessageId,
    text: input.text,
    timestamp,
    images: [...wirePayload.images, ...sent.images],
    attachments: sent.attachments,
  });
  const pendingProviderSwitch = buildPendingProviderSwitch(input, clientMessageId, timestamp);
  input.submission.begin(
    input.agentId,
    userMessage,
    pendingProviderSwitch ? { providerSwitch: pendingProviderSwitch } : undefined,
  );
  try {
    await input.waitForAgentArchiveSettled?.();
    const imagePayload =
      input.preparedImages ?? (await prepareImagePayload(input, wirePayload.images));
    if (!input.preparedImages) input.onPreparedImages?.(imagePayload);
    const message: ComposerMessagePayload = {
      messageId: clientMessageId,
      ...(imagePayload.images ? { images: imagePayload.images } : {}),
      attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
    };
    const result = input.stagedProviderSwitch
      ? await switchProviderAndSend(input, input.stagedProviderSwitch, message)
      : await input.client.sendAgentMessage(input.agentId, input.text, {
          ...message,
          ...(input.activeTurnBehavior ? { activeTurnBehavior: input.activeTurnBehavior } : {}),
        });
    if (isQueuedDeliveryResult(result)) {
      input.submission.reject(input.agentId, clientMessageId);
      return;
    }
    input.submission.accept(input.agentId, clientMessageId);
  } catch (error) {
    const outcome = input.submission.reject(input.agentId, clientMessageId);
    if (outcome === "accepted" && isAmbiguousDeliveryError(error)) {
      return;
    }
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
    return await prepareImageAttachmentsForSend({
      client: input.client,
      images,
    });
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
  const sw = input.stagedProviderSwitch;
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
    "submission" | "activeTurnBehavior" | "onProviderSwitchCommitted"
  > & { onProviderSwitchQueued?: () => void },
): Promise<void> {
  const text = input.text.trim();
  if (!text && input.attachments.length === 0) return;
  const wirePayload = splitComposerAttachmentsForSubmit(input.attachments, {
    format: input.attachmentSubmitFormat,
  });
  const messageId = input.clientMessageId ?? generateMessageId();
  const optimistic = input.client.sync
    ? optimisticEnqueueAgentMessage(
        { sync: input.client.sync },
        input.agentId,
        buildOptimisticQueueItem({
          messageId,
          text,
          wirePayload,
          stagedProviderSwitch: input.stagedProviderSwitch,
        }),
      )
    : null;
  try {
    await input.waitForAgentArchiveSettled?.();
    const imagePayload =
      input.preparedImages ?? (await prepareImagePayload(input, wirePayload.images));
    if (!input.preparedImages) input.onPreparedImages?.(imagePayload);
    await input.client.sendAgentMessage(input.agentId, text, {
      messageId,
      activeTurnBehavior: "queue",
      ...(input.stagedProviderSwitch ? { providerSwitch: input.stagedProviderSwitch } : {}),
      ...(imagePayload.images ? { images: imagePayload.images } : {}),
      attachments: [...wirePayload.attachments, ...(imagePayload.attachments ?? [])],
    });
    optimistic?.commit();
    if (input.stagedProviderSwitch) input.onProviderSwitchQueued?.();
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
