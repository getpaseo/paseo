import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import type { AttachmentMetadata } from "@/attachments/types";
import type { ComposerSendClient } from "@/composer/actions";
import { isQueuedDeliveryResult } from "@/composer/submission/model";
import { createUserMessage } from "@/types/stream";
import { createMessageSubmissionWriter } from "@/composer/submission/writer";
import { encodeAttachmentsForSend, prepareImageAttachmentsForSend } from "@/attachments/service";
import { withDeliveryLock } from "./lock";
import {
  refreshOutbox,
  removeOutboxItem,
  updateOutboxItem,
  useOutboxStore,
  type OutboxItem,
} from "./store";

export type OutboxDeliveryClient = Pick<ComposerSendClient, "sendAgentMessage"> &
  Partial<Pick<DaemonClient, "getAgentMessageDeliveryStatus" | "uploadFile" | "isRelayed">> & {
    getLastServerInfoMessage?: () => {
      features?: { agentMessageQueue?: boolean; uploadedImageAttachments?: boolean };
    } | null;
    readonly isConnected: boolean;
    fetchAgent(agentId: string): Promise<{
      agent: Pick<AgentSnapshotPayload, "status" | "activeTurn">;
    } | null>;
  };

const inFlight = new Set<string>();
const activeAgents = new Set<string>();
const drains = new Set<string>();

function beginOutboxSubmission(item: OutboxItem) {
  const submission = createMessageSubmissionWriter(item.serverId);
  const session = useSessionStore.getState().sessions[item.serverId];
  const timeline = [
    ...(session?.agentStreamTail.get(item.agentId) ?? []),
    ...(session?.agentStreamHead.get(item.agentId) ?? []),
  ];
  if (
    !timeline.some(
      (row) =>
        row.kind === "user_message" &&
        (row.clientMessageId === item.id || row.messageId === item.id),
    )
  ) {
    submission.begin(
      item.agentId,
      createUserMessage({
        clientMessageId: item.id,
        text: item.text,
        timestamp: new Date(item.createdAt),
        images: item.images,
        attachments: item.attachments,
        ...(item.activeTurnBehavior === "steer" && item.activeTurnId
          ? { turnId: item.activeTurnId }
          : {}),
      }),
    );
    return submission;
  }
}

function requestOptions(item: OutboxItem) {
  const behavior = item.queuedOnHost ? ("queue" as const) : item.activeTurnBehavior;
  return {
    messageId: item.id,
    ...(behavior ? { activeTurnBehavior: behavior } : {}),
    images: item.wireImages ?? [],
    attachments: item.wireAttachments ?? item.attachments,
  };
}

function definitelyUnsent(error: unknown): boolean {
  return (
    error instanceof Error &&
    "deliveryOutcome" in error &&
    (error.deliveryOutcome === "not_submitted" || error.deliveryOutcome === "rejected")
  );
}

async function readyToDeliver(item: OutboxItem, client: OutboxDeliveryClient): Promise<boolean> {
  await getHostRuntimeStore().whenAgentArchiveSettled(item.serverId, item.agentId);
  if (!client.isConnected) return false;
  if (item.queuedOnHost) return supportsHostQueue(client);
  if (item.sendBehavior && item.sendBehavior !== "queue") return client.isConnected;
  const current = await client.fetchAgent(item.agentId);
  return (
    client.isConnected &&
    current !== null &&
    current.agent.status !== "running" &&
    !current.agent.activeTurn
  );
}

/** Reads evidence only. Neither a missing row nor an unknown receipt authorizes resending. */
export async function checkOutboxItem(input: {
  item: OutboxItem;
  client: OutboxDeliveryClient;
}): Promise<void> {
  const { item, client } = input;
  if (inFlight.has(item.id) || !client.isConnected) return;
  inFlight.add(item.id);
  try {
    await updateOutboxItem(item.id, (current) => ({
      ...current,
      status: "checking",
      error: undefined,
    }));
    if (!client.getAgentMessageDeliveryStatus)
      throw new Error("Update the Paseo host to check message delivery status.");
    // New attempts retain the exact wire images. Legacy interrupted attempts may lack them.
    if (!item.wireImages && !item.wireAttachments && item.images.length)
      throw new Error(
        "Delivery is unconfirmed. The original image payload is unavailable; check the conversation.",
      );
    const result = await client.getAgentMessageDeliveryStatus({
      agentId: item.agentId,
      text: item.text,
      ...requestOptions(item),
    });
    if (result.status === "accepted") {
      settleOutboxSubmission(createMessageSubmissionWriter(item.serverId), item, result);
      await removeOutboxItem(item.id);
    } else {
      const checks = (item.statusChecks ?? 0) + 1;
      let status: OutboxItem["status"] = "needs_review";
      if (result.status === "rejected") status = "failed";
      else if (result.status === "in_flight" && checks < 30) status = "in_flight";
      await updateOutboxItem(item.id, (current) => ({
        ...current,
        status,
        statusChecks: checks,
        error: result.failure?.message,
      }));
    }
  } catch (error) {
    await updateOutboxItem(item.id, (current) => ({
      ...current,
      status: "needs_review",
      error: error instanceof Error ? error.message : String(error),
    }));
  } finally {
    inFlight.delete(item.id);
  }
}

interface DeliveryInput {
  item: OutboxItem;
  client: OutboxDeliveryClient;
  encode?: (
    images: AttachmentMetadata[],
  ) => Promise<Array<{ data: string; mimeType: string }> | undefined>;
}
function supportsHostQueue(client: OutboxDeliveryClient) {
  return client.getLastServerInfoMessage?.()?.features?.agentMessageQueue === true;
}
async function prepareDelivery(item: OutboxItem, input: DeliveryInput) {
  const { client } = input;
  let images = item.wireImages;
  let attachments = item.wireAttachments;
  if (!images && !attachments) {
    if (
      item.images.length &&
      !input.encode &&
      client.uploadFile &&
      client.getLastServerInfoMessage?.()?.features?.uploadedImageAttachments
    ) {
      const payload = await prepareImageAttachmentsForSend({
        client: {
          isRelayed: client.isRelayed ?? true,
          uploadFile: client.uploadFile.bind(client),
          getLastServerInfoMessage: client.getLastServerInfoMessage.bind(client),
        },
        images: item.images,
      });
      if (payload.attachments?.length !== item.images.length)
        throw new Error("Could not prepare every outbox attachment.");
      attachments = [...item.attachments, ...payload.attachments];
    } else {
      images = (await (input.encode ?? encodeAttachmentsForSend)(item.images)) ?? [];
      if (images.length !== item.images.length)
        throw new Error("Could not read every outbox image.");
      if (JSON.stringify(images).length > 512_000)
        throw new Error("Update the host to send large saved images.");
    }
  }
  const queuedOnHost = item.queuedOnHost;
  const prepared = { ...item, wireImages: images, wireAttachments: attachments, queuedOnHost };
  await updateOutboxItem(item.id, (current) => ({
    ...current,
    wireImages: images,
    wireAttachments: attachments,
    queuedOnHost,
    status: "sending",
    error: undefined,
  }));
  return prepared;
}
export function deliverOutboxItem(input: DeliveryInput) {
  return withDeliveryLock(input.item, async () => {
    await refreshOutbox();
    return deliverLocked(input);
  });
}
function pinDeliveryMode(item: OutboxItem, client: OutboxDeliveryClient) {
  // A retry has to use the same mode as its original wire request, even after a host upgrade.
  const queuedOnHost =
    item.queuedOnHost ?? (item.sendBehavior === "queue" && supportsHostQueue(client));
  return { ...item, queuedOnHost };
}

function canStartDelivery(id: string, agentKey: string, client: OutboxDeliveryClient) {
  return !inFlight.has(id) && !activeAgents.has(agentKey) && client.isConnected;
}
async function deliverLocked(input: DeliveryInput): Promise<boolean> {
  const { client } = input;
  // Read current persisted state so a stale Retry closure cannot resubmit an uncertain attempt.
  const storedItem = useOutboxStore
    .getState()
    .items.find((current) => current.id === input.item.id);
  const first = useOutboxStore
    .getState()
    .items.find(
      (row) => row.serverId === input.item.serverId && row.agentId === input.item.agentId,
    );
  if (!storedItem || first !== storedItem || ["checking", "sending"].includes(storedItem.status))
    return false;
  let item: OutboxItem = storedItem;
  if (item.status === "needs_review" || item.status === "in_flight") {
    await checkOutboxItem({ item, client });
    return false;
  }
  const agentKey = `${item.serverId}:${item.agentId}`;
  if (!canStartDelivery(item.id, agentKey, client)) return false;
  inFlight.add(item.id);
  activeAgents.add(agentKey);
  let invoked = false;
  let submission: ReturnType<typeof createMessageSubmissionWriter> | undefined;
  try {
    item = pinDeliveryMode(item, client);
    if (!(await readyToDeliver(item, client))) {
      await updateOutboxItem(item.id, (current) => ({
        ...current,
        status: "pending",
        error: undefined,
      }));
      return false;
    }
    item = await prepareDelivery(item, input);
    if (!useOutboxStore.getState().items.some((current) => current.id === item.id)) return false;
    if (!client.isConnected) {
      await updateOutboxItem(item.id, (current) => ({ ...current, status: "pending" }));
      return false;
    }
    if (!item.queuedOnHost) submission = beginOutboxSubmission(item);
    invoked = true;
    const result = await client.sendAgentMessage(item.agentId, item.text, requestOptions(item));
    settleOutboxSubmission(submission, item, result);
    await removeOutboxItem(item.id);
  } catch (error) {
    const failed = !invoked || definitelyUnsent(error);
    if (failed) submission?.reject(item.agentId, item.id);
    else submission?.release?.(item.agentId, item.id);
    await updateOutboxItem(item.id, (current) => ({
      ...current,
      status: failed ? "failed" : "needs_review",
      error: error instanceof Error ? error.message : String(error),
    }));
  } finally {
    inFlight.delete(item.id);
    activeAgents.delete(agentKey);
  }
  await checkLatestUncertainItem(item.id, client);
  return true;
}

function settleOutboxSubmission(
  submission: ReturnType<typeof beginOutboxSubmission>,
  item: OutboxItem,
  result: unknown,
) {
  // A host can defer even a direct send. Only its queue should represent that message.
  if (isQueuedDeliveryResult(result)) submission?.reject(item.agentId, item.id);
  else submission?.accept(item.agentId, item.id);
}

async function checkLatestUncertainItem(id: string, client: OutboxDeliveryClient): Promise<void> {
  const latest = useOutboxStore.getState().items.find((current) => current.id === id);
  if (
    latest?.status === "needs_review" &&
    client.isConnected &&
    client.getAgentMessageDeliveryStatus
  )
    await checkOutboxItem({ item: latest, client });
}

export async function drainPendingOutbox(input: {
  serverId: string;
  client: OutboxDeliveryClient;
  checkUnknown?: boolean;
}): Promise<void> {
  if (drains.has(input.serverId)) return;
  drains.add(input.serverId);
  try {
    // On reconnect, reconcile uncertain attempts before considering new pending messages.
    const uncertain = useOutboxStore
      .getState()
      .items.filter(
        (item) =>
          item.serverId === input.serverId &&
          (item.status === "in_flight" ||
            (input.checkUnknown !== false && item.status === "needs_review")),
      );
    for (const item of uncertain)
      await withDeliveryLock(item, async () => {
        await refreshOutbox();
        const latest = useOutboxStore.getState().items.find((row) => row.id === item.id);
        if (latest && (latest.status === "in_flight" || latest.status === "needs_review"))
          await checkOutboxItem({ item: latest, client: input.client });
      });
    const deferredAgents = new Set<string>();
    while (input.client.isConnected) {
      const consideredAgents = new Set<string>();
      const next = useOutboxStore.getState().items.find((item) => {
        if (item.serverId !== input.serverId || consideredAgents.has(item.agentId)) return false;
        consideredAgents.add(item.agentId);
        return (
          item.status === "pending" && !inFlight.has(item.id) && !deferredAgents.has(item.agentId)
        );
      });
      if (!next) break;
      const attempted = await deliverOutboxItem({ item: next, client: input.client });
      if (!attempted || !next.sendBehavior || next.sendBehavior === "queue")
        deferredAgents.add(next.agentId);
    }
  } finally {
    drains.delete(input.serverId);
  }
}
