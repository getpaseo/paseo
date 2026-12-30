import type { UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type { AgentAttachment, QueuedProviderSwitch } from "@getpaseo/protocol/messages";
import type { PluginAccount, PluginCallOrigin } from "@getpaseo/plugin/server";
import { parsePluginClientId } from "../../plugins/plugin-session-identity.js";
import type { AgentPromptSource } from "./envelope.js";

/** Maximum number of persisted queued/dispatching messages allowed per recipient. */
export const MAX_AGENT_QUEUE_DEPTH = 100;

export type QueuedMessageState = "queued" | "dispatching";
export type QueuedMessageUrgency = "steer" | "interrupt";

/**
 * Homogeneous sender account persisted in `agent_message_queue_items.author_json` for both human
 * and service callers. Legacy rows carry only `{ accountId, label, avatarRevision? }`.
 */
export interface QueuedMessageSender {
  accountId: string;
  /** Human display snapshot captured at enqueue so deleted human accounts keep attribution. */
  label?: string;
  avatarRevision?: string | null;
  /** True for service accounts (`plugin:<id>`, `"schedule"`, `"system"`, etc.). */
  service?: boolean;
  /** Author kind persisted for plugin service accounts so queued prompts keep their stamp. */
  kind?: UserMessageAuthor["kind"];
  /** Plugin behind a `kind: "plugin"` sender, without the `plugin:` prefix. */
  pluginId?: string;
  /** Call origin captured at enqueue for `PluginHookContext.origin` at dispatch. */
  origin?: PluginCallOrigin;
  /** Session permission ceiling captured at enqueue so live resolution can never widen. */
  permissionCeiling?: DaemonPermission[];
}

/**
 * Single caller identity for a direct prompt. When `caller` is present, delivery derives the
 * stored `QueuedMessageSender` if the prompt must queue; otherwise `author` preserves legacy
 * human display attribution without an RPC caller.
 */
export type PromptCallerIdentity =
  | {
      caller: { account: PluginAccount; origin: PluginCallOrigin };
      author?: UserMessageAuthor;
      permissionCeiling?: readonly DaemonPermission[];
    }
  | {
      caller?: undefined;
      author: UserMessageAuthor;
    };

/** Builds a persisted queue sender from a complete caller and optional display/ceiling bounds. */
export function toQueuedSender(
  caller: { account: PluginAccount; origin: PluginCallOrigin },
  options?: {
    author?: UserMessageAuthor;
    permissionCeiling?: readonly DaemonPermission[];
  },
): QueuedMessageSender {
  // Plugin service accounts keep their display stamp; other service accounts stay unstamped.
  const pluginId = caller.account.service ? parsePluginClientId(caller.account.id) : null;
  let author: UserMessageAuthor | undefined;
  if (pluginId) {
    author =
      options?.author ??
      ({
        accountId: caller.account.id,
        label: caller.account.label,
        kind: "plugin",
        pluginId,
      } as UserMessageAuthor);
  } else if (!caller.account.service) {
    author = options?.author;
  }
  return {
    accountId: caller.account.id,
    ...(caller.account.service ? { service: true } : {}),
    ...(author ? { label: author.label, avatarRevision: author.avatarRevision } : {}),
    ...(pluginId ? { kind: "plugin" as const, pluginId } : {}),
    ...(Object.keys(caller.origin).length > 0 ? { origin: caller.origin } : {}),
    ...(options?.permissionCeiling !== undefined
      ? { permissionCeiling: [...options.permissionCeiling] }
      : {}),
  };
}

/** Converts a `PromptCallerIdentity` to the persisted `QueuedMessageSender` shape. */
export function toQueuedSenderFromIdentity(
  identity: PromptCallerIdentity | undefined,
): QueuedMessageSender | undefined {
  if (!identity) return undefined;
  return identity.caller
    ? toQueuedSender(identity.caller, {
        author: identity.author,
        permissionCeiling: identity.permissionCeiling,
      })
    : identity.author;
}

/** Extracts chat attribution from a queued sender: humans and plugin service accounts only. */
export function toUserMessageAuthor(
  sender: QueuedMessageSender | undefined,
): UserMessageAuthor | undefined {
  if (!sender || !sender.label) {
    return undefined;
  }
  if (sender.service === true) {
    const pluginId = sender.pluginId ?? parsePluginClientId(sender.accountId);
    if (!pluginId) {
      return undefined;
    }
    return {
      accountId: sender.accountId,
      label: sender.label,
      ...(sender.avatarRevision !== undefined ? { avatarRevision: sender.avatarRevision } : {}),
      kind: "plugin",
      pluginId,
    };
  }
  const pluginId =
    sender.kind === "plugin"
      ? (sender.pluginId ?? parsePluginClientId(sender.accountId) ?? undefined)
      : undefined;
  return {
    accountId: sender.accountId,
    label: sender.label,
    ...(sender.avatarRevision !== undefined ? { avatarRevision: sender.avatarRevision } : {}),
    ...(pluginId ? { kind: "plugin" as const, pluginId } : {}),
  };
}

export interface PersistedQueuedMessage {
  id: string;
  recipientId: string;
  seq: number;
  enqueuedAt: string;
  text: string;
  attachments: AgentAttachment[];
  source: AgentPromptSource | null;
  /** Unified sender account (human or service), persisted in `author_json`. */
  author?: QueuedMessageSender;
  sessionMode?: string;
  /** The recipient moves to this provider before the message runs there, alone. */
  providerSwitch?: QueuedProviderSwitch;
  unarchive: boolean;
  clearPendingPermissions: boolean;
  urgency: QueuedMessageUrgency | null;
  held: boolean;
  state: QueuedMessageState;
  dispatchAttemptedAt?: string;
  fingerprint?: string;
}

export type EnqueueStoreInput = Omit<
  PersistedQueuedMessage,
  "seq" | "state" | "dispatchAttemptedAt"
>;

export type EnqueueStoreResult =
  | { status: "inserted"; record: PersistedQueuedMessage }
  | { status: "duplicate"; record: PersistedQueuedMessage }
  | { status: "conflict" }
  | { status: "full"; limit: number };

export type PromoteStoreResult =
  | {
      status: "promoted";
      /** Queued items in prefix `0..k` that were promoted, in ascending `seq` order. */
      promoted: PersistedQueuedMessage[];
      /** Full recipient queue after promotion, in ascending `seq` order. */
      items: PersistedQueuedMessage[];
    }
  | { status: "not_found" }
  | { status: "already_dispatching" };

export type WithdrawStoreResult =
  | { status: "withdrawn"; item: PersistedQueuedMessage }
  | { status: "not_found" }
  | { status: "already_dispatching" };

/**
 * Durable persistence boundary for per-recipient queued messages.
 * Implementations serialize mutations per recipient and own sequence assignment,
 * idempotency/conflict checks, capacity enforcement, and atomic state transitions.
 */
export interface AgentMessageQueueStore {
  listAll(): Promise<PersistedQueuedMessage[]>;
  listByRecipient(recipientId: string): Promise<PersistedQueuedMessage[]>;
  enqueue(input: EnqueueStoreInput): Promise<EnqueueStoreResult>;
  markDispatching(
    recipientId: string,
    ids: readonly string[],
    attemptedAt: string,
  ): Promise<PersistedQueuedMessage[]>;
  revertDispatching(recipientId: string, ids: readonly string[]): Promise<void>;
  markHeld(recipientId: string): Promise<PersistedQueuedMessage[]>;
  clearHeld(recipientId: string): Promise<void>;
  clearUrgency(recipientId: string, ids: readonly string[]): Promise<void>;
  promote(
    recipientId: string,
    targetId: string,
    urgency: QueuedMessageUrgency,
  ): Promise<PromoteStoreResult>;
  withdraw(recipientId: string, id: string): Promise<WithdrawStoreResult>;
  remove(recipientId: string, ids: readonly string[]): Promise<void>;
  clearRecipient(recipientId: string): Promise<PersistedQueuedMessage[]>;
}
