import type { PaseoAgentQueueItem } from "@getpaseo/client";
import type { AgentProvider } from "@getpaseo/protocol/agent-types";
import type { AgentQueueModel } from "@/agent-queue";
import type { UserComposerAttachment } from "@/attachments/types";
import { separateUploadedImages, type MessageSubmissionWriter } from "@/composer/actions";
import type { SendBehavior } from "@/composer/input/state";
import { toStagedProviderSwitch, type StagedProviderSwitch } from "@/composer/provider-switch";
import { createPendingProviderSwitchItem, createUserMessage } from "@/types/stream";

export interface RestoredQueuedMessage {
  text: string;
  attachments: UserComposerAttachment[];
  /** The switch the message was queued with, to stage again. */
  providerSwitch: StagedProviderSwitch | null;
}

interface WithdrawInput {
  model: Pick<AgentQueueModel, "withdraw">;
  messageId: string;
  /** The message left the queue before the host got the request. */
  alreadySending: () => void;
}

/** Moves a queued message back into the composer. Only the host can say it is still queued. */
export async function editQueuedMessage(
  input: WithdrawInput & { restore: (message: RestoredQueuedMessage) => void },
): Promise<void> {
  const result = await input.model.withdraw(input.messageId);
  if (!result) return;
  if (!result.withdrawn) {
    input.alreadySending();
    return;
  }
  input.restore({
    text: result.item.text,
    attachments: (result.item.attachments ?? []).map((attachment) => ({
      kind: "agent_attachment",
      attachment,
    })),
    providerSwitch: result.item.providerSwitch
      ? toStagedProviderSwitch(result.item.providerSwitch)
      : null,
  });
}

export async function cancelQueuedMessage(input: WithdrawInput): Promise<void> {
  const result = await input.model.withdraw(input.messageId, { optimistic: true });
  if (result && !result.withdrawn) input.alreadySending();
}

function isUserSlashCommand(item: PaseoAgentQueueItem): boolean {
  return item.sender.kind === "user" && /^\/[^\s/]+(\s|$)/.test(item.text.trim());
}

/**
 * Mirrors server `delivery.ts:release` boundary rules so Send now optimistically hands off only
 * the first compatible FIFO group that the host will dispatch immediately.
 */
export function selectPromotedDispatchBatch(
  items: readonly PaseoAgentQueueItem[],
  messageId: string,
): PaseoAgentQueueItem[] {
  const targetIndex = items.findIndex((item) => item.id === messageId);
  if (targetIndex < 0) return [];
  const prefix = items.slice(0, targetIndex + 1).filter((item) => item.state === "queued");
  const [first] = prefix;
  if (!first) return [];
  // Promoting behind a queued provider switch does not jump over the switch.
  if (first.providerSwitch) {
    return first.id === messageId ? [first] : [];
  }
  const switchIndex = prefix.findIndex((item) => Boolean(item.providerSwitch));
  const segment = switchIndex < 0 ? prefix : prefix.slice(0, switchIndex);
  const [head] = segment;
  if (!head) return [];
  if (isUserSlashCommand(head)) return [head];
  const group: PaseoAgentQueueItem[] = [];
  for (const item of segment) {
    if (isUserSlashCommand(item)) break;
    group.push(item);
  }
  return group;
}

function buildOptimisticPromotedSwitch(
  item: PaseoAgentQueueItem,
  currentProvider: AgentProvider | null | undefined,
  currentModel: string | null | undefined,
  timestamp: Date,
) {
  if (
    !item.providerSwitch ||
    !currentProvider ||
    item.providerSwitch.provider === currentProvider
  ) {
    return undefined;
  }
  return createPendingProviderSwitchItem({
    clientMessageId: item.id,
    fromProvider: currentProvider,
    toProvider: item.providerSwitch.provider,
    fromModel: currentModel ?? null,
    toModel: item.providerSwitch.model ?? null,
    timestamp,
  });
}

function beginOptimisticPromotedSubmissions(input: {
  batch: readonly PaseoAgentQueueItem[];
  submission: MessageSubmissionWriter | undefined;
  agentId: string | undefined;
  activeTurnBehavior: "steer" | "interrupt";
  activeTurnId: string | null | undefined;
  currentProvider: AgentProvider | null | undefined;
  currentModel: string | null | undefined;
}): string[] {
  const { submission, agentId, batch } = input;
  if (!submission || !agentId || batch.length === 0) return [];
  const timestamp = new Date();
  const optimisticIds: string[] = [];
  for (const item of batch) {
    if (item.sender.kind !== "user") continue;
    const sent = separateUploadedImages(item.attachments ?? []);
    const steerTurnId =
      input.activeTurnBehavior === "steer" && input.activeTurnId && !item.providerSwitch
        ? input.activeTurnId
        : undefined;
    const userMessage = createUserMessage({
      clientMessageId: item.id,
      text: item.text,
      timestamp,
      images: sent.images,
      attachments: sent.attachments,
      ...(steerTurnId ? { turnId: steerTurnId } : {}),
    });
    const providerSwitch = buildOptimisticPromotedSwitch(
      item,
      input.currentProvider,
      input.currentModel,
      timestamp,
    );
    try {
      submission.begin(agentId, userMessage, providerSwitch ? { providerSwitch } : undefined);
      optimisticIds.push(item.id);
    } catch {
      // Already tracked as an in-flight submission.
    }
  }
  return optimisticIds;
}

function settleOptimisticPromotedSubmissions(
  submission: MessageSubmissionWriter | undefined,
  agentId: string | undefined,
  ids: readonly string[],
  outcome: "accept" | "reject",
): void {
  if (!submission || !agentId) return;
  for (const id of ids) {
    if (outcome === "accept") submission.accept(agentId, id);
    else submission.reject(agentId, id);
  }
}

/**
 * Watches promoted rows after the host schedules delivery so optimistic timeline submissions roll
 * back if delivery fails (host returns rows to a held queue) or only an earlier subgroup actually
 * dispatches (e.g. a server-only session-mode boundary keeps a later row queued).
 */
function watchPromotedSubmissions(input: {
  model: Pick<AgentQueueModel, "getSnapshot" | "subscribe">;
  submission: MessageSubmissionWriter | undefined;
  agentId: string | undefined;
  batchIds: readonly string[];
  optimisticIds: readonly string[];
}): void {
  const { model, submission, agentId, batchIds, optimisticIds } = input;
  if (!submission || !agentId || optimisticIds.length === 0) return;

  const remaining = new Set(optimisticIds);
  let unsubscribe: (() => void) | null = null;

  const reconcile = (): void => {
    const snapshot = model.getSnapshot();
    const byId = new Map(snapshot.items.map((item) => [item.id, item]));

    for (let index = 0; index < batchIds.length; index += 1) {
      const id = batchIds[index];
      if (!remaining.has(id)) continue;
      const item = byId.get(id);
      if (!item) {
        remaining.delete(id);
        continue;
      }
      if (item.state !== "queued" || snapshot.busy.has(id)) {
        continue;
      }
      const earlierAdvanced = batchIds.slice(0, index).some((earlierId) => {
        const earlier = byId.get(earlierId);
        return !earlier || earlier.state === "dispatching";
      });
      if (snapshot.held || earlierAdvanced) {
        submission.reject(agentId, id);
        remaining.delete(id);
      }
    }

    if (remaining.size === 0 && unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  };

  reconcile();
  if (remaining.size > 0) {
    unsubscribe = model.subscribe(reconcile);
  }
}

export async function sendQueuedMessageNow(input: {
  model: Pick<AgentQueueModel, "promote" | "getSnapshot"> &
    Partial<Pick<AgentQueueModel, "subscribe">>;
  agentId?: string;
  messageId: string;
  sendBehavior: SendBehavior;
  submission?: MessageSubmissionWriter;
  activeTurnId?: string | null;
  currentProvider?: AgentProvider | null;
  currentModel?: string | null;
  onMessageSent?: () => void;
}): Promise<void> {
  const snapshot = input.model.getSnapshot();
  const target = snapshot.items.find((entry) => entry.id === input.messageId);
  if (!target || target.state === "dispatching" || snapshot.busy.has(input.messageId)) {
    return;
  }

  const activeTurnBehavior = input.sendBehavior === "interrupt" ? "interrupt" : "steer";
  const batch = selectPromotedDispatchBatch(snapshot.items, input.messageId);
  const optimisticIds = beginOptimisticPromotedSubmissions({
    batch,
    submission: input.submission,
    agentId: input.agentId,
    activeTurnBehavior,
    activeTurnId: input.activeTurnId,
    currentProvider: input.currentProvider,
    currentModel: input.currentModel,
  });

  if (batch.length > 0) {
    input.onMessageSent?.();
  }

  const optimisticSet = new Set(optimisticIds);
  const removeIds = batch.map((item) => item.id);
  const waitForRemovalIds = removeIds.filter((id) => !optimisticSet.has(id));

  try {
    const result = await input.model.promote(input.messageId, activeTurnBehavior, {
      removeIds,
      waitForRemovalIds,
    });
    settleOptimisticPromotedSubmissions(
      input.submission,
      input.agentId,
      optimisticIds,
      result?.promoted ? "accept" : "reject",
    );
    if (result?.promoted && input.model.subscribe) {
      watchPromotedSubmissions({
        model: { getSnapshot: input.model.getSnapshot, subscribe: input.model.subscribe },
        submission: input.submission,
        agentId: input.agentId,
        batchIds: removeIds,
        optimisticIds,
      });
    }
  } catch (error) {
    settleOptimisticPromotedSubmissions(input.submission, input.agentId, optimisticIds, "reject");
    throw error;
  }
}
