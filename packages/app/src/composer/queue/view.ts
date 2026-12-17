import type { PaseoAgentQueueItem } from "@getpaseo/client";
import type { TFunction } from "i18next";
import type { AgentQueueSnapshot } from "@/agent-queue";

export interface QueueRowView {
  id: string;
  icon: "agent" | "change_request" | null;
  /** Who or what queued the message. Null for the user's own messages. */
  label: string | null;
  preview: string;
  attachmentLabel: string | null;
  /** Names the provider the chat moves to when this message is sent. */
  switchLabel: string | null;
  canEdit: boolean;
  disabled: boolean;
}

export interface QueueView {
  /** In send order: the first row goes next. */
  rows: QueueRowView[];
  notice: string | null;
}

interface PresentQueueContext {
  t: TFunction;
  /** The current title of an agent this app knows about. */
  agentTitle: (agentId: string, serverId?: string) => string | null;
  providerLabel: (provider: string) => string;
  /** Accepted message ids already committed to the live timeline (only hides `dispatching` rows). */
  deliveredIds?: ReadonlySet<string>;
}

export function presentQueue(queue: AgentQueueSnapshot, context: PresentQueueContext): QueueView {
  let anyDelivered = false;
  const visibleItems = context.deliveredIds?.size
    ? queue.items.filter((item) => {
        if (item.state === "dispatching" && context.deliveredIds!.has(item.id)) {
          anyDelivered = true;
          return false;
        }
        return true;
      })
    : queue.items;
  return {
    rows: visibleItems.map((item) => ({
      id: item.id,
      ...presentSender(item, context),
      attachmentLabel: item.attachments?.length
        ? context.t("composer.queue.attachmentCount", { count: item.attachments.length })
        : null,
      switchLabel: item.providerSwitch
        ? context.t("composer.queue.switchesTo", {
            provider: context.providerLabel(item.providerSwitch.provider),
          })
        : null,
      canEdit: item.sender.kind === "user",
      disabled: item.state === "dispatching" || queue.busy.has(item.id),
    })),
    notice:
      queue.held && visibleItems.length > 0 && !anyDelivered
        ? context.t("composer.queue.paused")
        : null,
  };
}

function presentSender(
  item: PaseoAgentQueueItem,
  { t, agentTitle }: PresentQueueContext,
): Pick<QueueRowView, "icon" | "label" | "preview"> {
  const { sender } = item;
  if (sender.kind === "user") {
    return { icon: null, label: null, preview: item.text };
  }
  if (sender.kind === "change_request_update") {
    const isMergeRequest = sender.url.includes("/merge_requests/");
    return {
      icon: "change_request",
      label: t("composer.queue.changeRequestUpdate", { context: isMergeRequest ? "mr" : "" }),
      preview: sender.url,
    };
  }
  if (sender.kind === "system") {
    return {
      icon: "agent",
      label: sender.label,
      preview: item.text.replace(/\s+/g, " ").trim(),
    };
  }
  const title = agentTitle(sender.agentId, sender.serverId) || sender.title || sender.agentId;
  // Messages written for agents open with blank lines and markup. Run them together so the
  // two preview lines carry text.
  const preview = item.text.replace(/\s+/g, " ").trim();
  if (sender.kind === "agent_message") {
    return { icon: "agent", label: t("composer.queue.sentBy", { title }), preview };
  }
  return { icon: "agent", label: t(NOTIFICATION_KEYS[sender.event], { title }), preview };
}

const NOTIFICATION_KEYS = {
  finished: "composer.queue.agentFinished",
  errored: "composer.queue.agentErrored",
  "permission-required": "composer.queue.agentNeedsPermission",
  closed: "composer.queue.agentClosed",
} as const;
