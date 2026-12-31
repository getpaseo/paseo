import {
  AgentModeUnavailableError,
  AgentTurnBusyError,
  AgentTurnChangedError,
  AgentTurnStartTimeoutError,
  AgentTurnStartRejectedError,
  isCommand,
  takeOverOnceAccepted,
  type PromptDispatchDisposition,
  type PromptDispatchResult,
} from "../agent-prompt.js";
import type { PluginAccount } from "@getpaseo/plugin/server";
import {
  EMPTY_PLUGIN_ORIGIN,
  intersectDaemonCallers,
  resolveBuiltinServiceAccount,
  SYSTEM_PLUGIN_CALLER,
  type DaemonCaller,
} from "../../authorization/index.js";
import { randomUUID } from "node:crypto";
import type { UploadedImage, UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import type { AgentAttachment, QueuedProviderSwitch } from "@getpaseo/protocol/messages";
import type { AgentPromptContentBlock, AgentPromptInput } from "../agent-sdk-types.js";
import type { DeliveryEvidence, DeliveryKeys } from "../timeline/index.js";
import { resolveAgentPrompt, type ResolvedAgentPrompt } from "../prompt-attachments.js";
import {
  deliveryKeys,
  envelopeMessage,
  prepareAgentMessage,
  prepareAuthoredMessage,
  type AgentPromptSource,
} from "./envelope.js";
import {
  describeAgentMessage,
  type AgentMessageBehavior,
  type QueuedMessageReason,
} from "./guidance.js";
import { findSubmitted } from "./internal/submitted.js";
import {
  MAX_AGENT_QUEUE_DEPTH,
  toQueuedSenderFromIdentity,
  toUserMessageAuthor,
  type AgentMessageQueueStore,
  type EnqueueStoreInput,
  type PersistedQueuedMessage,
  type PromptCallerIdentity,
  type QueuedMessageSender,
  type QueuedMessageUrgency,
  type WithdrawStoreResult,
} from "./store.js";

/** A message's quiet window closes this long after the latest arrival. */
const QUIET_MS = 2000;
/** Steady arrivals cannot keep a quiet window open longer than this. */
const MAX_COLLECTING_MS = 10_000;
/** Bound how long an urgent enqueue awaits its immediate dispatch attempt before returning queued. */
const IMMEDIATE_DISPATCH_TIMEOUT_MS = 5_000;

interface Message {
  recipientId: string;
  messageId?: string;
  source?: AgentPromptSource;
  /** Unified sender account (human or service). Service accounts never stamp `user_message.author`. */
  author?: QueuedMessageSender;
  text: string;
  /** Uploaded images are references, read when the message is dispatched. */
  attachments?: readonly AgentAttachment[];
  sessionMode?: string;
  /** The recipient moves to this provider before the message runs there, alone. */
  providerSwitch?: QueuedProviderSwitch;
  unarchive?: boolean;
  direct?: boolean;
  clearPendingPermissions?: boolean;
  /** Absent: queue. */
  activeTurnBehavior?: AgentMessageBehavior;
  /** The sender's identity for retries of `messageId`. Another value under that id conflicts. */
  fingerprint?: string;
  beforeDispatch?: () => void;
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
}
export interface DispatchedAgentMessageReceipt {
  status: "dispatched";
  disposition: PromptDispatchDisposition;
  messageId: string;
  activeTurnBehavior: AgentMessageBehavior;
  /** What happened to the message. */
  guidance: string;
  dispatched: Promise<PromptDispatchDisposition>;
}
export interface QueuedAgentMessageReceipt {
  status: "queued";
  messageId: string;
  activeTurnBehavior: AgentMessageBehavior;
  /** What happens to the message, and how the sender can change it. */
  guidance: string;
  dispatched: Promise<PromptDispatchDisposition>;
}
export type AgentMessageReceipt = DispatchedAgentMessageReceipt | QueuedAgentMessageReceipt;
export type ProjectedAgentMessageReceipt =
  | {
      disposition: PromptDispatchDisposition;
      messageId: string;
      activeTurnBehavior: AgentMessageBehavior;
      guidance: string;
    }
  | {
      deliveryStatus: "queued";
      messageId: string;
      activeTurnBehavior: AgentMessageBehavior;
      guidance: string;
    };

/** Shared wire/tool projection for an observed agent message receipt. */
export function projectAgentMessageReceipt(
  receipt: AgentMessageReceipt,
): ProjectedAgentMessageReceipt {
  if (receipt.status === "queued") {
    return {
      deliveryStatus: "queued",
      messageId: receipt.messageId,
      activeTurnBehavior: receipt.activeTurnBehavior,
      guidance: receipt.guidance,
    };
  }
  return {
    disposition: receipt.disposition,
    messageId: receipt.messageId,
    activeTurnBehavior: receipt.activeTurnBehavior,
    guidance: receipt.guidance,
  };
}

export type DirectSendResult<Result extends PromptDispatchResult> =
  | Result
  | { disposition: "queued"; receipt: QueuedAgentMessageReceipt }
  | { disposition: "dispatched"; receipt: DispatchedAgentMessageReceipt };

function toDirectReceiptResult(
  receipt: AgentMessageReceipt,
):
  | { disposition: "queued"; receipt: QueuedAgentMessageReceipt }
  | { disposition: "dispatched"; receipt: DispatchedAgentMessageReceipt } {
  if (receipt.status === "queued") {
    return { disposition: "queued", receipt };
  }
  return { disposition: "dispatched", receipt };
}
/** What a queued message is. Urgency and the hold change while it waits. */
type QueuedContent = Omit<EnqueueStoreInput, "urgency" | "held">;
interface Admitted extends QueuedContent {
  /** claimed: a dispatch has it. It leaves the queue when the provider admits the prompt. */
  state: "queued" | "claimed" | "withdrawn" | "rejected";
  /** The behavior requested when this message was admitted. */
  requestedBehavior: AgentMessageBehavior;
  /** A steer or interrupt that was not released yet. After a Stop it waits like any other message. */
  urgency: QueuedMessageUrgency | null;
  /** A Stop found it in the queue. It waits for a prompt admitted after that Stop. */
  held: boolean;
  /** True when explicitly released by Send now (`promote`) and allowed to replace a non-steering turn. */
  promoted: boolean;
  /** True when an urgent non-replacing steer was refused with AgentTurnBusyError. */
  steerRefused: boolean;
  outOfBandDeclined: boolean;
  /** Settles once the store holds it. Nothing dispatches it before that. */
  saved: Promise<void>;
  /** In-flight immediate dispatch attempt shared by concurrent idempotent retries. */
  immediateAttempt: Promise<AgentMessageReceipt> | null;
  /** Error from the latest failed dispatch attempt for this message. */
  lastDispatchError?: unknown;
  directState?: "pending" | "rolling_back";
  receipt: AgentMessageReceipt;
  resolve(disposition: PromptDispatchDisposition): void;
  reject(error: unknown): void;
  beforeDispatch?: () => void;
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
}
/** A queued message with the provider prompt it becomes. */
interface Ready {
  message: Admitted;
  resolved: ResolvedAgentPrompt;
}
/**
 * A recipient's queue. A dispatch in flight for the recipient is its entry in `releasing`:
 * collecting → waiting → releasing, and Stop moves the queue to held.
 */
interface Inbox {
  /**
   * Admission order. A message stays, in its place, until the provider admits the prompt that
   * carries it, so a Stop or a later prompt always finds it here.
   */
  messages: Admitted[];
  phase:
    | "collecting" // The quiet window is open.
    | "waiting" // The window closed; released as soon as the recipient is idle.
    | "held"; // A Stop held it; released with the recipient's next prompt.
  /** Restored at startup, and the recipient's interrupted turn has not been resumed yet. */
  restoring: boolean;
  /** The quiet window while collecting, the busy retry while waiting. */
  cancelTimer(): void;
  cancelCap: (() => void) | null;
  /** A polling queue step is already in line behind the recipient's current operation. */
  advancing: boolean;
  /** Stops seen. A queue step reserved before a Stop is void, whatever is admitted afterwards. */
  stops: number;
}
interface DispatchRequest {
  recipientId: string;
  messageIds: readonly string[];
  prompt: AgentPromptInput;
  uploadedImages: readonly UploadedImage[];
  /** Per-message uploaded images so multi-row batches keep each image on the row that owns it. */
  uploadedImagesByMessageId: ReadonlyMap<string, readonly UploadedImage[]>;
  /** The account behind each person's message in the batch, so every row keeps its own author. */
  authorsByMessageId: ReadonlyMap<string, UserMessageAuthor>;
  /** Resolved live caller for the batch (single sender or system with intersected permissions). */
  caller: DaemonCaller;
  activeTurnBehavior: "steer" | "interrupt";
  idleOnly: boolean;
  /** True when this batch may interrupt/replace an active turn if steering is unavailable. */
  replaceRunning: boolean;
  /**
   * Claim this exact prompt at provider admission. A withdrawn message or a Stop that reached
   * the recipient first invalidates it.
   */
  admit(): boolean;
  sessionMode?: string;
  /** Set when the batch is the one message that carries it. */
  providerSwitch?: QueuedProviderSwitch;
  clearPendingPermissions: boolean;
  unarchive: boolean;
  rearchiveOnLoadFailure?: () => boolean;
}
/** A prompt that does not wait its turn: a person's, or the daemon's own. */
interface DirectPrompt {
  recipientId: string;
  prompt: AgentPromptInput;
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  /** Single caller identity; delivery derives the prompt's author. */
  identity?: PromptCallerIdentity;
  messageId?: string;
  sessionMode?: string;
  fingerprint?: string;
  unarchive?: boolean;
  /** It continues the turn the queue is waiting on, so it takes nothing queued with it. */
  resumesTurn?: boolean;
}
/** The provider prompt a direct prompt became. Unchanged when nothing was queued. */
interface JoinedPrompt {
  prompt: AgentPromptInput;
  uploadedImages: readonly UploadedImage[];
  /** Holds the prompt's author under its message id; empty without an author. */
  authorsByMessageId: ReadonlyMap<string, UserMessageAuthor>;
  messageId?: string;
  sessionMode?: string;
  unarchive: boolean;
}
/** The messages an error concerns. */
type ErrorContext = Pick<DispatchRequest, "recipientId" | "messageIds">;
export type RecipientStartupStatus =
  | { status: "deleted" }
  | { status: "active" | "archived"; clearedMessageIds?: readonly string[] };

interface Dependencies {
  /** Holds every admitted message until the provider takes it. */
  store: AgentMessageQueueStore;
  /** Where uploaded image attachments are read from at dispatch. */
  paseoHome?: string;
  /** What startup recovery may do with a recipient's saved messages. Absent: active. */
  recipientStatus?: (recipientId: string) => Promise<RecipientStartupStatus>;
  /** Called after startup recovery confirms durable removal of `clearedMessageIds` rows. */
  onClearedMessageIdsPurged?: (recipientId: string, ids: readonly string[]) => Promise<void> | void;
  /** The recipient's history, to tell which interrupted dispatches already reached it. */
  readDeliveryEvidence?: (recipientId: string, keys: DeliveryKeys) => Promise<DeliveryEvidence>;
  /** A message reached its recipient. Resolves before the message leaves the store. */
  onDelivered?: (
    message: Pick<EnqueueStoreInput, "recipientId" | "id" | "fingerprint">,
  ) => Promise<void>;
  /** Includes admitted starts and provider turns, including compaction. */
  isRunning?: (recipientId: string) => boolean;
  /** The recipient's provider can take a message into a running turn. */
  canSteer?: (recipientId: string) => boolean;
  managedCompletionsRequireNewTurn?: (recipientId: string) => Promise<boolean>;
  hasPendingPermission?: (recipientId: string) => boolean;
  /** Notify when recipient state changes; admission still checks whether it is idle. */
  subscribe?: (listener: (recipientId: string) => void) => () => void;
  /** The recipient accepted a person's or an agent's prompt. Daemon notices do not count. */
  onPrompt?: (recipientId: string) => boolean;
  /** Notify before a recipient's turn is stopped with no prompt replacing it. */
  onStop?: (listener: (recipientId: string) => void) => () => void;
  /** Notify whenever a recipient no longer has a ready follow-up so a pending turn claim can release. */
  onFollowUpCleared?: (recipientId: string) => void;
  tryRunOutOfBand?(
    request: DispatchRequest,
    onAccepted: () => boolean | void | Promise<boolean | void>,
  ): Promise<boolean>;
  /** Live account lookup for resolving queued batch sender identity at dispatch. */
  resolveSenderAccount?: (sender: QueuedMessageSender) => PluginAccount | null;
  /** Hand a batch to the recipient. Return the pending start for delivery to track. */
  dispatch(request: DispatchRequest): Promise<PromptDispatchResult>;
  /**
   * Bound prompt admission with waitForAgentRunStartWithTimeout. Omit for an unbounded wait.
   * Preserve AgentTurnStartTimeoutError so delivery keeps the batch claimed while the
   * provider can still start it. Other failures return the batch to the queue.
   */
  awaitStart?(recipientId: string, started: Promise<void>): Promise<void>;
  onError(error: unknown, context: ErrorContext): void;
  /** Return a cancellation function. Production uses the daemon's event loop. */
  schedule?: (
    delayMs: number,
    callback: () => void,
    kind?: "quiet" | "collecting" | "dispatch_deadline",
  ) => () => void;
}
export const RECIPIENT_CLOSURE_REASONS = ["archived", "deleted"] as const;
export type RecipientClosureReason = (typeof RECIPIENT_CLOSURE_REASONS)[number];
export type AgentMessageRemovalReason = "withdrawn" | RecipientClosureReason;

export class AgentMessageWithdrawnError extends DOMException {
  readonly reason: AgentMessageRemovalReason;

  constructor(reason: AgentMessageRemovalReason) {
    super("Agent message withdrawn", "AbortError");
    this.reason = reason;
  }
}

export interface AgentMessageDelivery {
  /**
   * Restore the queues saved before the daemon stopped. Call before finish subscriptions,
   * change request watches and clients can ask about a recipient.
   */
  start(options?: {
    /** Resolves once the recipient's restart resume was sent or abandoned. */
    waitForResume?: (recipientId: string) => Promise<void>;
  }): Promise<void>;
  /**
   * Admit a message and resolve once it is saved. A queued one waits for the running turn to
   * end; a steer or an interrupt releases at once, and human or promoted ones take queued items
   * ahead of them.
   */
  enqueue(message: Message): Promise<AgentMessageReceipt>;
  /** Commit the queue row and subscription cursor together before exposing the item. */
  enqueueManagedCompletion(
    message: {
      recipientId: string;
      messageId: string;
      text: string;
      source: Extract<AgentPromptSource, { kind: "agent-notification" }> & {
        managedCompletion: true;
      };
    },
    commit: (message: EnqueueStoreInput) => "inserted" | "duplicate" | "full",
  ): "inserted" | "duplicate" | "full";
  /**
   * Send a prompt directly without sweeping queued messages. Queued messages remain in the queue
   * and dispatch once the turn settles. A non-command prompt that starts after a Stop reopens any
   * Stop-held queue so it drains after this turn.
   */
  sendDirect<Result extends PromptDispatchResult>(
    direct: DirectPrompt,
    send: (joined: JoinedPrompt) => Promise<Result>,
  ): Promise<DirectSendResult<Result>>;
  /**
   * Run an operation on the recipient that starts no turn, in its place among the prompts sent to
   * it. A prompt admitted meanwhile reaches the recipient after the operation.
   */
  runInOrder<Result>(recipientId: string, operation: () => Promise<Result>): Promise<Result>;
  /** The saved queue in delivery order. `held`: it waits for the recipient's next prompt. */
  list(
    recipientId: string,
    options?: { visibleOnly: boolean },
  ): Promise<{ held: boolean; items: PersistedQueuedMessage[] }>;
  /** Settles with the delivery of a message still in the queue. Undefined once it has left. */
  dispatchOf(recipientId: string, messageId: string): Promise<unknown> | undefined;
  /** Take one message back, unless a dispatch already has it. */
  withdraw(recipientId: string, messageId: string): Promise<WithdrawStoreResult>;
  /** Release a message now, with everything queued before it. */
  promote(
    recipientId: string,
    messageId: string,
    urgency: QueuedMessageUrgency,
  ): Promise<
    | { status: "promoted"; dispatched: Promise<readonly string[]> }
    | { status: "not_found" | "already_dispatching" }
  >;
  /** Drop the recipient's queue because the recipient is archived or deleted. */
  clearRecipient(
    recipientId: string,
    reason: RecipientClosureReason,
    options?: { actorAgentId?: string; recipientTitle?: string | null },
  ): Promise<void>;
  /** Message IDs currently queued in memory or awaiting startup purge after a failed clear. */
  pendingMessageIds(recipientId: string): string[];
  /** Sources of messages currently queued in memory for `recipientId`. */
  pendingMessageSources(recipientId: string): Array<AgentPromptSource | null>;
  /** Message IDs whose durable clear failed and still require startup purge. */
  unclearedMessageIds(recipientId: string): string[];
  /** Remove matching messages that the queue still owns before dispatcher handoff. */
  withdrawPending(recipientId: string, matches: (source: AgentPromptSource) => boolean): number;
  /** The recipient's saved queue changed. */
  onChange(listener: (recipientId: string, hasCapacity?: boolean) => void): () => void;
  /** A message was admitted to a recipient's queue. */
  onEnqueued(
    listener: (message: {
      recipientId: string;
      id: string;
      source: AgentPromptSource | null;
    }) => void,
  ): () => void;
  /** A message left the queue without being delivered. */
  onWithdrawn(
    listener: (message: {
      recipientId: string;
      recipientTitle?: string | null;
      id: string;
      reason: AgentMessageRemovalReason;
      source: AgentPromptSource | null;
      actorAgentId?: string;
      /** True when startup purged a row whose live archive already announced withdrawal. */
      alreadyAnnounced?: boolean;
    }) => void | Promise<void>,
  ): () => void;
  /**
   * Messages and dispatches that will proceed without a new prompt. Held messages do not count.
   * Pass `{ includeNotifications: false }` to exclude all finish notices (`agent-notification`),
   * or `{ excludeNotificationFrom }` to exclude only `agent-notification` items from those agents.
   */
  hasPending(
    recipientId: string,
    options?: {
      includeNotifications?: boolean;
      excludeNotificationFrom?: ReadonlySet<string>;
    },
  ): boolean;
  /** True when an unheld queued message is ready to drain as soon as the current turn finishes. */
  hasReadyFollowUp(recipientId: string): boolean;
  /** Wake the recipient's queue immediately after its foreground turn finishes. */
  notifyTurnEnded(recipientId: string): void;
  /** Stop admission and wait for the dispatches in flight. The rest of the queue stays saved. */
  close(): Promise<void>;
  /** Completion waits include admitted messages, but return at permission checkpoints and holds. */
  waitForDispatch(recipientId: string, signal: AbortSignal): Promise<void>;
}

const isQueued = (message: Admitted): boolean => message.state === "queued";
const isManagedCompletion = (message: Admitted): boolean =>
  message.source?.kind === "agent-notification" && message.source.managedCompletion === true;
const isWithdrawn = (message: Admitted): boolean => message.state === "withdrawn";
const isUrgent = (message: Admitted): boolean => isQueued(message) && message.urgency !== null;
const isHumanQueued = (message: Admitted): boolean =>
  message.source === null && message.urgency === null;
const isDirectUrgent = (message: Admitted): boolean =>
  isUrgent(message) && (message.promoted || message.source === null);
const canInterruptOrDirectSteer = (message: Admitted): boolean =>
  isUrgent(message) && (message.urgency === "interrupt" || isDirectUrgent(message));
const isOfferable = (message: Admitted): boolean =>
  isQueued(message) &&
  !message.outOfBandDeclined &&
  message.sessionMode === undefined &&
  message.providerSwitch === undefined;
const offerable = ({ message }: Ready): boolean => isOfferable(message);

/** The provider reads a person's command itself, so queuing one asks for no turn. */
const isOwnCommand = (message: {
  source: AgentPromptSource | null | undefined;
  text: string;
}): boolean => message.source === null && isCommand(message.text);

function combine(prompts: AgentPromptInput[]): AgentPromptInput {
  return prompts.every((entry) => typeof entry === "string")
    ? prompts.join("\n\n")
    : prompts.flatMap((entry): AgentPromptContentBlock[] =>
        typeof entry === "string" ? [{ type: "text", text: entry }] : entry,
      );
}

function envelopeEntry({ message, resolved }: Ready): AgentPromptInput {
  return envelopeMessage(resolved.prompt, message.source, message.id).prompt;
}

function formatBatch(batch: Ready[]): AgentPromptInput {
  if (batch.length === 1) {
    const [{ message, resolved }] = batch as [Ready];
    return prepareAgentMessage(resolved.prompt, message.source ?? undefined, message.id).prompt;
  }
  return combine(batch.map(envelopeEntry));
}

const uploadedImagesOf = (batch: Ready[]): UploadedImage[] =>
  batch.flatMap(({ resolved }) => resolved.uploadedImages);
const uploadedImagesByMessageIdOf = (
  batch: Ready[],
): ReadonlyMap<string, readonly UploadedImage[]> =>
  new Map(batch.map(({ message, resolved }) => [message.id, resolved.uploadedImages]));
const authorsByMessageIdOf = (batch: Ready[]): ReadonlyMap<string, UserMessageAuthor> =>
  new Map(
    batch.flatMap(({ message }) => {
      // An agent's message or service account never reads as a person's, whatever else it carries.
      const author = message.source ? undefined : toUserMessageAuthor(message.author);
      return author ? [[message.id, author] as const] : [];
    }),
  );
const messagesOf = (batch: Ready[]): Admitted[] => batch.map(({ message }) => message);
const idsOf = (messages: Admitted[]): string[] => messages.map((message) => message.id);

/** What precedes the first provider switch: the part meant for the current provider. */
function beforeSwitch(messages: Admitted[]): Admitted[] {
  const index = messages.findIndex((message) => message.providerSwitch);
  return index < 0 ? messages : messages.slice(0, index);
}

interface DispatchBoundary {
  readonly prompt: AgentPromptInput;
  readonly source: AgentPromptSource | null | undefined;
  readonly sessionMode?: string;
  readonly providerSwitch?: QueuedProviderSwitch;
}

function travelsAlone(entry: DispatchBoundary): boolean {
  return Boolean(entry.providerSwitch) || isCommand(entry.prompt);
}

function hasConflictingSessionMode(input: {
  groupMode: string | undefined;
  nextMode: string | undefined;
}): boolean {
  // An explicit sessionMode switches modes for this message and onward, so it cannot coalesce
  // onto an earlier group with either a different mode or an unset (implicit) mode.
  return input.nextMode !== undefined && input.groupMode !== input.nextMode;
}

/**
 * Provider switches, explicitly conflicting session modes and commands require
 * separate, ordered dispatches.
 */
function dispatchGroups<Entry>(input: {
  entries: readonly Entry[];
  boundaryOf: (entry: Entry) => DispatchBoundary;
}): Entry[][] {
  const groups: Entry[][] = [];
  let group: Entry[] = [];
  let mode: string | undefined;
  for (const entry of input.entries) {
    const boundary = input.boundaryOf(entry);
    if (travelsAlone(boundary)) {
      if (group.length) {
        groups.push(group);
        group = [];
        mode = undefined;
      }
      groups.push([entry]);
      continue;
    }
    if (
      group.length > 0 &&
      hasConflictingSessionMode({ groupMode: mode, nextMode: boundary.sessionMode })
    ) {
      groups.push(group);
      group = [];
      mode = undefined;
    }
    group.push(entry);
    mode ??= boundary.sessionMode;
  }
  if (group.length) groups.push(group);
  return groups;
}

function boundaryOfAdmitted(message: Admitted): DispatchBoundary {
  return {
    prompt: message.text,
    source: message.source,
    sessionMode: message.sessionMode,
    providerSwitch: message.providerSwitch,
  };
}

function modeGroups(messages: readonly Admitted[]): Admitted[][] {
  return dispatchGroups({ entries: messages, boundaryOf: boundaryOfAdmitted });
}

/**
 * Owns the order in which prompts reach a recipient. Delivery order equals admission order:
 * commands can run out of band and new-turn-only completions sit out a running turn's sweep.
 *
 * Every prompt for a recipient takes its place when it is admitted, and one operation at a
 * time acts on the queue. A message stays in the queue until the provider admits the prompt
 * that carries it, so agent messages, a person's prompts, and Stop all decide over the same list.
 *
 * The store holds the same queue. A message is saved before admission resolves, marked
 * dispatching before a provider can receive it, and removed once the provider admitted it.
 * The in-memory list decides order and timing; the store decides what survives the daemon.
 */
export function createAgentMessageDelivery(dependencies: Dependencies): AgentMessageDelivery {
  const { store } = dependencies;
  const schedule =
    dependencies.schedule ??
    ((delayMs, callback) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    });
  const inboxes = new Map<string, Inbox>();
  const unclearedIds = new Map<string, Set<string>>();
  const releasing = new Map<string, Promise<void>>();
  /** Settled receipts retained while `recordDelivered` + `store.remove` finish asynchronously. */
  const completingReceipts = new Map<
    string,
    { fingerprint: string | undefined; receipt: AgentMessageReceipt }
  >();
  /** Active bounded-wait timers cancelled immediately when delivery closes. */
  const cancelPendingWaits = new Set<() => void>();
  /** Store writes that no caller awaits. Shutdown waits for them. */
  const writes = new Set<Promise<void>>();
  const changeListeners = new Set<Parameters<AgentMessageDelivery["onChange"]>[0]>();
  const enqueuedListeners = new Set<Parameters<AgentMessageDelivery["onEnqueued"]>[0]>();
  const withdrawnListeners = new Set<Parameters<AgentMessageDelivery["onWithdrawn"]>[0]>();
  let closed = false;
  let closing: Promise<void> | undefined;

  const isRunning = (recipientId: string): boolean =>
    Boolean(dependencies.isRunning?.(recipientId));
  const canSteer = (recipientId: string): boolean =>
    dependencies.canSteer ? dependencies.canSteer(recipientId) : true;
  const isHeld = (recipientId: string): boolean => inboxes.get(recipientId)?.phase === "held";

  function noteUnclearedIds(recipientId: string, ids: Iterable<string>): void {
    const existing = unclearedIds.get(recipientId) ?? new Set<string>();
    for (const id of ids) existing.add(id);
    if (existing.size) unclearedIds.set(recipientId, existing);
  }

  function report(error: unknown, recipientId: string, messageIds: readonly string[] = []): void {
    dependencies.onError(error, { recipientId, messageIds });
  }

  function changed(recipientId: string): void {
    const hasCapacity = (inboxes.get(recipientId)?.messages.length ?? 0) < MAX_AGENT_QUEUE_DEPTH;
    for (const listener of changeListeners) {
      try {
        listener(recipientId, hasCapacity);
      } catch (error) {
        report(error, recipientId);
      }
    }
  }

  function announceEnqueued(
    recipientId: string,
    id: string,
    source: AgentPromptSource | null,
  ): void {
    for (const listener of enqueuedListeners)
      try {
        listener({ recipientId, id, source });
      } catch (error) {
        report(error, recipientId, [id]);
      }
  }

  async function announceWithdrawn(
    recipientId: string,
    id: string,
    reason: AgentMessageRemovalReason,
    source: AgentPromptSource | null,
    options?: { actorAgentId?: string; alreadyAnnounced?: boolean; recipientTitle?: string | null },
  ): Promise<void> {
    for (const listener of withdrawnListeners)
      try {
        await listener({
          recipientId,
          ...(options?.recipientTitle !== undefined
            ? { recipientTitle: options.recipientTitle }
            : {}),
          id,
          reason,
          source,
          ...(options?.actorAgentId ? { actorAgentId: options.actorAgentId } : {}),
          ...(options?.alreadyAnnounced ? { alreadyAnnounced: true } : {}),
        });
      } catch (error) {
        report(error, recipientId, [id]);
      }
  }

  /** A store write whose failure is reported. The queue in memory carries on without it. */
  function write(
    operation: Promise<unknown>,
    recipientId: string,
    messageIds: readonly string[] = [],
  ): Promise<void> {
    const written = operation.then(
      () => changed(recipientId),
      (error) => report(error, recipientId, messageIds),
    );
    writes.add(written);
    void written.then(() => writes.delete(written));
    return written;
  }

  /** Tells whether a Stop has reached the recipient since this call. */
  function watchForStop(inbox: Inbox): () => boolean {
    const seen = inbox.stops;
    return () => inbox.stops !== seen;
  }

  function requestFor(
    recipientId: string,
    batch: Ready[],
    stopped: () => boolean,
    options: {
      idleOnly: boolean;
      activeTurnBehavior?: QueuedMessageUrgency;
      allowReplace?: boolean;
    },
  ): DispatchRequest {
    const { idleOnly, activeTurnBehavior, allowReplace = false } = options;
    const messages = messagesOf(batch);
    const resolvedBehavior =
      activeTurnBehavior ??
      (messages.some((message) => message.urgency === "interrupt") ? "interrupt" : "steer");
    return {
      recipientId,
      idleOnly,
      admit() {
        if (messages.some(isWithdrawn) || stopped()) return false;
        for (const message of messages) message.state = "claimed";
        return true;
      },
      rearchiveOnLoadFailure: () => {
        // Restoring the archive clears the whole inbox, including later admissions.
        const pending = inboxes.get(recipientId)?.messages;
        const item = pending?.[0];
        if (pending?.length !== 1 || item?.directState !== "pending" || !messages.includes(item))
          return false;
        // Commit before native archive work can cross the queued reply deadline.
        item.directState = "rolling_back";
        return true;
      },
      messageIds: idsOf(messages),
      prompt: formatBatch(batch),
      uploadedImages: uploadedImagesOf(batch),
      uploadedImagesByMessageId: uploadedImagesByMessageIdOf(batch),
      authorsByMessageId: authorsByMessageIdOf(batch),
      caller: resolveBatchCaller(messages.map((message) => message.author)),
      // A batch that waited for the turn to end is dispatched idle-only, so it never steers.
      activeTurnBehavior: resolvedBehavior,
      replaceRunning: !idleOnly && (resolvedBehavior === "interrupt" || allowReplace),
      // Every message in a batch belongs to one compatible mode group.
      sessionMode: messages.findLast((message) => message.sessionMode)?.sessionMode,
      providerSwitch: messages[0]?.providerSwitch,
      clearPendingPermissions: messages.some((message) => message.clearPendingPermissions),
      unarchive: messages.some((message) => message.unarchive),
    };
  }

  function resolveBatchCaller(senders: readonly (QueuedMessageSender | undefined)[]): DaemonCaller {
    const resolveSenderAccount = dependencies.resolveSenderAccount;
    if (senders.length === 0) {
      return SYSTEM_PLUGIN_CALLER;
    }
    const resolveOne = (sender: QueuedMessageSender | undefined): DaemonCaller => {
      if (!sender) {
        return SYSTEM_PLUGIN_CALLER;
      }
      const account =
        (sender.service ? resolveBuiltinServiceAccount(sender.accountId) : null) ??
        resolveSenderAccount?.(sender) ??
        null;
      if (!account) {
        return SYSTEM_PLUGIN_CALLER;
      }
      return { account, origin: sender.origin ?? EMPTY_PLUGIN_ORIGIN };
    };
    let merged = resolveOne(senders[0]);
    for (let index = 1; index < senders.length; index += 1) {
      merged = intersectDaemonCallers(merged, resolveOne(senders[index]));
    }
    return merged;
  }

  function clearCap(inbox: Inbox): void {
    inbox.cancelCap?.();
    inbox.cancelCap = null;
  }

  function retire(recipientId: string, inbox: Inbox): void {
    inbox.cancelTimer();
    clearCap(inbox);
    if (inboxes.get(recipientId) === inbox) inboxes.delete(recipientId);
  }

  /** The message reached its end: delivered, failed, or withdrawn. */
  function settle(message: Admitted, state: "claimed" | "rejected" | "withdrawn"): void {
    message.state = state;
    const inbox = inboxes.get(message.recipientId);
    const index = inbox?.messages.indexOf(message) ?? -1;
    if (!inbox || index < 0) return;
    inbox.messages.splice(index, 1);
    if (!inbox.messages.length) retire(message.recipientId, inbox);
    notifyIfFollowUpCleared(message.recipientId);
  }

  interface CompletionContext {
    activeTurnBehavior?: AgentMessageBehavior;
    interruptedRunningTurn: boolean;
  }

  function claim(
    message: Admitted,
    disposition: PromptDispatchDisposition,
    completion: CompletionContext,
  ): DispatchedAgentMessageReceipt | null {
    if (isWithdrawn(message)) return null;
    const receipt = dispatchedReceiptFor(message, disposition, completion);
    message.receipt = receipt;
    settle(message, "claimed");
    try {
      message.onDispatch?.(disposition);
    } catch (error) {
      report(error, message.recipientId, [message.id]);
    }
    message.resolve(disposition);
    return receipt;
  }

  function fail(message: Admitted, error: unknown): void {
    if (isWithdrawn(message)) return;
    settle(message, "rejected");
    message.reject(error);
  }

  function withdrawFromInbox(message: Admitted, reason: AgentMessageRemovalReason): void {
    settle(message, "withdrawn");
    message.reject(new AgentMessageWithdrawnError(reason));
  }

  /** The provider may receive these from here on. Returns the ones that are still saved. */
  async function markDispatching(recipientId: string, batch: Ready[]): Promise<Ready[]> {
    if (!batch.length) return [];
    const requested = idsOf(messagesOf(batch));
    try {
      const marked = await store.markDispatching(recipientId, requested, new Date().toISOString());
      changed(recipientId);
      const ids = new Set(marked.map((record) => record.id));
      return batch.filter(({ message }) => ids.has(message.id));
    } catch (error) {
      // Unsaved, nothing goes to the provider. The messages stay queued.
      report(error, recipientId, requested);
      return [];
    }
  }

  /** A dispatch that did not happen leaves its messages queued, each still in its place. */
  async function handBack(recipientId: string, messages: Admitted[]): Promise<void> {
    if (!messages.length) return;
    const ids = idsOf(messages);
    const reverted = write(store.revertDispatching(recipientId, ids), recipientId, ids);
    for (const message of messages) if (message.state === "claimed") message.state = "queued";
    await reverted;
  }

  function completionKey(recipientId: string, id: string): string {
    return `${recipientId}\0${id}`;
  }

  function dispatchedReceiptFor(
    message: Admitted,
    disposition: PromptDispatchDisposition,
    completion: CompletionContext,
  ): DispatchedAgentMessageReceipt {
    const activeTurnBehavior: AgentMessageBehavior =
      disposition === "steered"
        ? "steer"
        : (completion.activeTurnBehavior ?? message.urgency ?? message.requestedBehavior);
    return {
      status: "dispatched",
      disposition,
      messageId: message.id,
      activeTurnBehavior,
      guidance: describeAgentMessage({
        status: "dispatched",
        disposition,
        activeTurnBehavior,
        interruptedRunningTurn: completion.interruptedRunningTurn,
      }),
      dispatched: message.receipt.dispatched,
    };
  }

  function describeQueuedMessage(
    recipientId: string,
    source: AgentPromptSource | null,
    options: { reason: QueuedMessageReason; activeTurnBehavior: AgentMessageBehavior },
  ): Pick<AgentMessageReceipt, "activeTurnBehavior" | "guidance"> {
    return {
      activeTurnBehavior: options.activeTurnBehavior,
      guidance: describeAgentMessage({
        status: "queued",
        reason: options.reason,
        activeTurnBehavior: options.activeTurnBehavior,
        running: isRunning(recipientId),
        canSteer: canSteer(recipientId),
        immediateWhenIdle: !source,
      }),
    };
  }

  function resolveEffectiveBehavior(
    recipientId: string,
    requestedBehavior: AgentMessageBehavior,
  ): AgentMessageBehavior {
    if (requestedBehavior === "steer" && isRunning(recipientId) && !canSteer(recipientId)) {
      return "queue";
    }
    return requestedBehavior;
  }

  function queuedReceiptFor(
    message: Admitted,
    options: { reason: QueuedMessageReason; activeTurnBehavior: AgentMessageBehavior },
  ): Extract<AgentMessageReceipt, { status: "queued" }> {
    return {
      status: "queued",
      messageId: message.id,
      ...describeQueuedMessage(message.recipientId, message.source, options),
      dispatched: message.receipt.dispatched,
    };
  }

  function overrideQueuedReceipt(
    item: Admitted,
  ): Extract<AgentMessageReceipt, { status: "queued" }> | null {
    const inbox = inboxes.get(item.recipientId);
    if (item.held || inbox?.phase === "held") {
      return queuedReceiptFor(item, { reason: "held", activeTurnBehavior: "queue" });
    }
    if (inbox?.restoring) {
      return queuedReceiptFor(item, { reason: "restoring", activeTurnBehavior: "queue" });
    }
    if (item.steerRefused) {
      return queuedReceiptFor(item, { reason: "steer_refused", activeTurnBehavior: "queue" });
    }
    return null;
  }

  function classifyPostAttemptQueuedReceipt(
    item: Admitted,
    timedOut: boolean,
  ): Extract<AgentMessageReceipt, { status: "queued" }> {
    const override = overrideQueuedReceipt(item);
    if (override) return override;
    if (resolveEffectiveBehavior(item.recipientId, item.requestedBehavior) === "queue") {
      return queuedReceiptFor(item, { reason: "queued", activeTurnBehavior: "queue" });
    }
    if (timedOut) {
      return queuedReceiptFor(item, {
        reason: "dispatch_pending",
        activeTurnBehavior: item.urgency ?? "queue",
      });
    }
    return queuedReceiptFor(item, { reason: "blocked", activeTurnBehavior: "queue" });
  }

  /** The provider admitted these, or already had them. */
  async function complete(
    recipientId: string,
    messages: Admitted[],
    disposition: PromptDispatchDisposition,
    completion: CompletionContext,
  ): Promise<void> {
    if (!messages.length) return;
    const ids = idsOf(messages);
    const completionEntries: Array<{
      key: string;
      entry: { fingerprint: string | undefined; receipt: AgentMessageReceipt };
    }> = [];
    for (const message of messages) {
      const receipt = claim(message, disposition, completion);
      if (!receipt) continue;
      const key = completionKey(recipientId, message.id);
      const entry = { fingerprint: message.fingerprint, receipt };
      completingReceipts.set(key, entry);
      completionEntries.push({ key, entry });
    }
    // The record goes only after the delivery is recorded elsewhere, so a retry finds one of them.
    const removed = write(
      recordDelivered(messages).then(() => store.remove(recipientId, ids)),
      recipientId,
      ids,
    );
    void removed.finally(() => {
      for (const { key, entry } of completionEntries) {
        if (completingReceipts.get(key) === entry) completingReceipts.delete(key);
      }
    });
    await removed;
  }

  async function recordDelivered(messages: Admitted[]): Promise<void> {
    for (const message of messages)
      try {
        await dependencies.onDelivered?.(message);
      } catch (error) {
        report(error, message.recipientId, [message.id]);
      }
  }

  /** These can never be delivered. They leave the queue so later messages are not stuck. */
  async function discard(recipientId: string, messages: Admitted[], error: unknown): Promise<void> {
    const ids = idsOf(messages);
    const removed = write(store.remove(recipientId, ids), recipientId, ids);
    for (const message of messages) fail(message, error);
    report(error, recipientId, ids);
    await removed;
  }

  /** The saved messages of a batch that are still queued, as the prompts they become. */
  async function prepare(recipientId: string, batch: Admitted[]): Promise<Ready[]> {
    await Promise.allSettled(batch.map((message) => message.saved));
    const ready: Ready[] = [];
    for (const message of batch.filter(isQueued)) {
      try {
        const resolved = await resolveAgentPrompt({
          paseoHome: dependencies.paseoHome,
          text: message.text,
          attachments: message.attachments,
        });
        ready.push({ message, resolved });
      } catch (error) {
        await discard(recipientId, [message], error);
      }
    }
    return ready.filter(({ message }) => isQueued(message));
  }

  /** One operation per recipient at a time, whether the queue or a person started it. */
  function run(recipientId: string, operation: () => Promise<void>): void {
    const previous = releasing.get(recipientId) ?? Promise.resolve();
    // An operation reports its own failure. The recipient's next one runs regardless.
    const tracked = previous
      .then(operation)
      .catch(() => undefined)
      .then(() => rest(recipientId));
    releasing.set(recipientId, tracked);
    void tracked.then(() => {
      if (releasing.get(recipientId) === tracked) {
        releasing.delete(recipientId);
        notifyIfFollowUpCleared(recipientId);
      }
      return undefined;
    });
  }

  function hasReadyFollowUp(recipientId: string): boolean {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || inbox.phase !== "waiting" || inbox.restoring) return false;
    if (dependencies.hasPendingPermission?.(recipientId)) return false;
    return inbox.messages.some(isQueued);
  }

  function notifyIfFollowUpCleared(recipientId: string): void {
    if (!hasReadyFollowUp(recipientId)) {
      dependencies.onFollowUpCleared?.(recipientId);
    }
  }

  /** After an operation, a waiting queue keeps polling for the turn to end. */
  function rest(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || inbox.advancing || inbox.phase !== "waiting") return;
    inbox.cancelTimer();
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId), "quiet");
  }

  async function clearUrgency(recipientId: string, messages: Admitted[]): Promise<void> {
    if (!messages.length) return;
    for (const message of messages) {
      message.urgency = null;
      message.promoted = false;
    }
    const ids = idsOf(messages);
    await write(store.clearUrgency(recipientId, ids), recipientId, ids);
  }

  async function confirmQueuedStart(
    recipientId: string,
    started: Promise<void>,
    messages: Admitted[],
    completion: CompletionContext,
  ): Promise<boolean> {
    try {
      await (dependencies.awaitStart?.(recipientId, started) ?? started);
      return true;
    } catch (error) {
      if (error instanceof AgentTurnStartTimeoutError) {
        void trackLateStart(error, started, recipientId, messages, completion);
        return false;
      }
      if (!(error instanceof Error) || error.name === "AbortError") throw error;
      throw new AgentTurnStartRejectedError(error.message, { cause: error });
    }
  }

  // The deadline releases the recipient lane, but the provider still owns this batch.
  // Keep it dispatching so reopening the queue cannot submit it a second time.
  async function trackLateStart(
    error: AgentTurnStartTimeoutError,
    start: Promise<void>,
    recipientId: string,
    messages: Admitted[],
    completion: CompletionContext,
  ): Promise<void> {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || messages.every(isWithdrawn)) return;
    hold(recipientId, inbox);
    report(error, recipientId, idsOf(messages));
    let started = false;
    try {
      await start;
      started = true;
    } catch {
      // A refused start follows the existing held queue policy.
    }
    if (closed) return;
    run(recipientId, async () => {
      if (closed || inboxes.get(recipientId) !== inbox) return;
      const remaining = messages.filter((message) => !isWithdrawn(message));
      if (started) await complete(recipientId, remaining, "turn_started", completion);
      else await handBack(recipientId, remaining);
    });
  }

  /** Return `"retry"` to loop with remaining messages, or `"done"` once handled. */
  async function handleDispatchError(input: {
    error: unknown;
    recipientId: string;
    messages: Admitted[];
    request: DispatchRequest;
    stopped: () => boolean;
  }): Promise<"retry" | "busy" | "done"> {
    const { error, recipientId, messages, request, stopped } = input;
    // A Stop reached the recipient before the provider admitted the prompt.
    if (stopped()) {
      await handBack(recipientId, messages);
      return "done";
    }
    if (
      !(error instanceof AgentTurnBusyError) &&
      !(error instanceof AgentTurnChangedError) &&
      !(error instanceof AgentMessageWithdrawnError)
    ) {
      for (const message of messages) message.lastDispatchError = error;
    }
    // A withdrawal invalidated this exact prompt, or a steer's turn ended first: try again.
    if (messages.some(isWithdrawn) || error instanceof AgentTurnChangedError) {
      await handBack(recipientId, messages);
      return "retry";
    }
    // Only the messages that asked for the mode can never be delivered. The rest go on.
    if (error instanceof AgentModeUnavailableError) {
      const unavailable = messages.filter((message) => message.sessionMode !== undefined);
      if (unavailable.length) {
        await discard(recipientId, unavailable, error);
        await handBack(
          recipientId,
          messages.filter((message) => message.sessionMode === undefined),
        );
        return "retry";
      }
    }
    if (error instanceof AgentTurnBusyError) {
      await handBack(recipientId, messages);
      // A non-replacing steer that found a busy/non-steering turn drops its urgency so it
      // waits for turn end rather than spinning immediately.
      if (!request.idleOnly && !request.replaceRunning && request.activeTurnBehavior === "steer") {
        for (const message of messages) message.steerRefused = true;
        await clearUrgency(recipientId, messages);
      }
      return "busy";
    }
    // Shutdown cut this dispatch off. The next start tries it again.
    if (closed) {
      await handBack(recipientId, messages);
      return "done";
    }
    // Transient timeouts, non-fatal RPC failures, and rejected turn starts stay queued
    // and hold until the next user prompt instead of dropping batches.
    await handBack(recipientId, messages);
    const inbox = inboxes.get(recipientId);
    if (inbox) hold(recipientId, inbox);
    report(error, recipientId, request.messageIds);
    return "done";
  }

  /** Dispatch one batch. A batch that finds the recipient stopped, or busy when idle-only, stays queued. */
  async function deliver(
    recipientId: string,
    batch: Admitted[],
    stopped: () => boolean,
    options: {
      idleOnly: boolean;
      activeTurnBehavior?: QueuedMessageUrgency;
      allowReplace?: boolean;
      onDispatched?: (ids: readonly string[]) => void;
    },
  ): Promise<"busy" | void> {
    for (;;) {
      const prepared = await prepare(recipientId, batch);
      if (!prepared.length || stopped() || closed) return;
      const dispatching = await markDispatching(recipientId, prepared);
      if (!dispatching.length) return;
      const messages = messagesOf(dispatching);
      if (stopped() || closed) return handBack(recipientId, messages);
      if (messages.some(isWithdrawn)) {
        await handBack(recipientId, messages);
        continue;
      }
      const request = requestFor(recipientId, dispatching, stopped, options);
      const completion = {
        activeTurnBehavior: request.activeTurnBehavior,
        interruptedRunningTurn: isRunning(recipientId),
      };
      for (const message of messages) message.lastDispatchError = undefined;
      try {
        for (const message of messages) {
          message.beforeDispatch?.();
        }
        const result = await dependencies.dispatch(request);
        if (
          result.disposition === "turn_started" &&
          !(await confirmQueuedStart(recipientId, result.started, messages, completion))
        )
          return;
        await complete(recipientId, messages, result.disposition, completion);
        options.onDispatched?.(idsOf(messages));
        return;
      } catch (error) {
        const outcome = await handleDispatchError({
          error,
          recipientId,
          messages,
          request,
          stopped,
        });
        if (outcome === "retry") continue;
        if (outcome === "busy") return "busy";
        return;
      }
    }
  }

  /** A provider may run a command beside the turn. Each message is offered once, alone. */
  async function offerOutOfBand(
    recipientId: string,
    candidates: Admitted[],
    stopped: () => boolean,
    stillDue: () => boolean = () => true,
    onDispatched?: (ids: readonly string[]) => void,
  ): Promise<void> {
    const tryRunOutOfBand = dependencies.tryRunOutOfBand;
    if (!tryRunOutOfBand) return;
    const due = (): boolean => !closed && !stopped() && stillDue();
    for (const candidate of candidates) {
      if (!due()) return;
      if (!isOfferable(candidate)) continue;
      const prepared = (await prepare(recipientId, [candidate])).filter(offerable);
      if (!due() || !prepared.length) continue;
      const [ready] = prepared as [Ready];
      const { message } = ready;
      if (!isQueued(message)) continue;
      const request = requestFor(recipientId, [ready], stopped, { idleOnly: true });
      let acceptedByProvider = false;
      let marked = false;
      try {
        const accepted = await tryRunOutOfBand(request, async () => {
          acceptedByProvider = true;
          if (isWithdrawn(message) || stopped()) return false;
          const dispatching = await markDispatching(recipientId, [ready]);
          if (!dispatching.length) return false;
          marked = true;
          if (!request.admit()) {
            await handBack(recipientId, [message]);
            return false;
          }
          message.beforeDispatch?.();
          return true;
        });
        if (accepted) {
          await complete(recipientId, [message], "out_of_band", {
            activeTurnBehavior: request.activeTurnBehavior,
            interruptedRunningTurn: isRunning(recipientId),
          });
          onDispatched?.([message.id]);
        } else if (!acceptedByProvider) {
          message.outOfBandDeclined = true;
        }
      } catch (error) {
        if (isWithdrawn(message) || (stopped() && isQueued(message))) {
          if (marked) await handBack(recipientId, [message]);
        } else {
          await discard(recipientId, [message], error);
        }
      }
    }
  }

  /**
   * Dispatch what the latest steer or interrupt releases: it does not jump the queue, so
   * everything admitted before it goes first. The first compatible boundary group runs now
   * (respecting provider switches, conflicting session modes and commands), and
   * later groups follow as turns end. False when nothing may go into the running turn.
   */
  function selectReleasePrefix(
    prefix: Admitted[],
    excludeManaged: boolean,
  ): {
    segment: Admitted[];
    effectivePrefix: Admitted[];
    bypassesHeld: boolean;
  } | null {
    const eligible = excludeManaged
      ? prefix.filter((message) => !isManagedCompletion(message))
      : prefix;
    const unheldPrefix = eligible.filter((message) => !message.held);
    // A direct prompt must still reopen a held notice even when it cannot carry it.
    const bypassesHeld =
      unheldPrefix.length > 0 &&
      prefix.some((message) => message.held) &&
      unheldPrefix.every((message) => message.source === null && isUrgent(message));
    const effectivePrefix = bypassesHeld ? unheldPrefix : eligible;
    const [first] = effectivePrefix;
    // Only releasing the switch itself replaces the running turn with it.
    if (!first || (first.providerSwitch && !isUrgent(first))) return null;
    // Do not jump over a queued provider switch ahead of urgent items.
    const segment = first.providerSwitch ? effectivePrefix : beforeSwitch(effectivePrefix);
    return { segment, effectivePrefix, bypassesHeld };
  }

  function selectRelease(ahead: Admitted[], running: boolean, protectManaged: boolean) {
    const last = ahead.findLastIndex(isUrgent);
    if (last < 0) return null;
    const prefix = ahead.slice(0, last + 1).filter(isQueued);
    const selected = selectReleasePrefix(prefix, running && protectManaged);
    if (!selected) return null;
    const { segment, effectivePrefix, bypassesHeld } = selected;
    const behavior: QueuedMessageUrgency = effectivePrefix.some(
      (message) => message.urgency === "interrupt",
    )
      ? "interrupt"
      : "steer";
    const sweepsHumanQueued = effectivePrefix.some(isDirectUrgent);
    const replaceActiveTurn = behavior === "interrupt" || sweepsHumanQueued;
    // While a turn is running, agent steers and interrupts leave human-queued items untouched.
    // Once idle, release in strict FIFO order so agent steers never overtake waiting human items.
    const released =
      sweepsHumanQueued || !running
        ? segment
        : segment.filter((message) => !isHumanQueued(message));
    const [head] = released;
    if (!head) return null;
    const now = head.providerSwitch ? [head] : (modeGroups(released)[0] ?? []);
    return { released, head, now, effectivePrefix, behavior, replaceActiveTurn, bypassesHeld };
  }

  async function release(
    recipientId: string,
    ahead: Admitted[],
    stopped: () => boolean,
    protectManaged: boolean,
    onDispatched?: (ids: readonly string[]) => void,
  ): Promise<boolean> {
    const running = isRunning(recipientId);
    const selected = selectRelease(ahead, running, protectManaged);
    if (!selected) return false;
    const { released, head, now, effectivePrefix, behavior, replaceActiveTurn, bypassesHeld } =
      selected;
    // A non-steering provider keeps agent/finish steer messages queued until turn end rather
    // than interrupting it. Human promotions ("Send now") and interrupts still replace it.
    if (running && behavior === "steer" && !replaceActiveTurn && !canSteer(recipientId)) {
      await clearUrgency(recipientId, released);
      return false;
    }
    // The rest follows when the turn these start ends. Persist the downgrade before dispatching
    // so a daemon restart while the first group runs does not revive consumed urgency.
    const nowIds = new Set(idsOf(now));
    const deferred = effectivePrefix.filter(
      (message) => isUrgent(message) && !nowIds.has(message.id),
    );
    // If another turn wins idle admission, the urgent sender still owns its release.
    const newTurnOnly = protectManaged && now.some(isManagedCompletion);
    if (!newTurnOnly) await clearUrgency(recipientId, deferred);
    let dispatchedAny = false;
    const outcome = await deliver(recipientId, now, stopped, {
      idleOnly: newTurnOnly || (!replaceActiveTurn && isHumanQueued(head)),
      activeTurnBehavior: behavior,
      allowReplace: replaceActiveTurn,
      onDispatched: (ids) => {
        if (ids.length > 0) dispatchedAny = true;
        onDispatched?.(ids);
      },
    });
    if (newTurnOnly) {
      if (outcome === "busy" && isRunning(recipientId) && !stopped() && !closed) {
        return release(recipientId, ahead, stopped, protectManaged, onDispatched);
      }
      if (dispatchedAny) await clearUrgency(recipientId, deferred);
    }
    if (bypassesHeld && dispatchedAny) {
      await settleBypassedHeld(recipientId, now, stopped);
    }
    return true;
  }

  async function settleBypassedHeld(
    recipientId: string,
    dispatched: Admitted[],
    stopped: () => boolean,
  ): Promise<void> {
    if (dispatched.some((message) => !isOwnCommand(message))) {
      await reopenHeld(recipientId, stopped);
    } else {
      holdIfNothingReopensIt(recipientId);
    }
  }

  /**
   * Move the queue forward: a steer or an interrupt takes it now, a closed window once the turn
   * has ended.
   * `ahead` is what was admitted before this step got in line; it leaves later messages alone.
   */
  async function advance(
    recipientId: string,
    inbox: Inbox,
    ahead: Admitted[],
    stopped: () => boolean,
    onDispatched?: (ids: readonly string[]) => void,
  ): Promise<void> {
    await Promise.allSettled(ahead.map((message) => message.saved));
    if (stopped() || inbox.restoring) return;
    const protectManaged =
      ahead.some(isManagedCompletion) &&
      Boolean(await dependencies.managedCompletionsRequireNewTurn?.(recipientId));
    if (stopped() || closed) return;
    const urgent = ahead.filter(
      (message) => isUrgent(message) && !(protectManaged && isManagedCompletion(message)),
    );
    if (urgent.length) {
      // A command the provider runs beside the turn replaces nothing, so it takes nothing along.
      await offerOutOfBand(recipientId, beforeSwitch(urgent), stopped, () => true, onDispatched);
      holdIfNothingReopensIt(recipientId);
      if (await release(recipientId, ahead, stopped, protectManaged, onDispatched)) return;
    }
    const waiting = (): boolean => inbox.phase === "waiting" && !inbox.restoring;
    if (!waiting()) return;
    const running = (): boolean => waiting() && isRunning(recipientId);
    if (running() && dependencies.tryRunOutOfBand) {
      const prefix = beforeSwitch(ahead);
      const candidates = protectManaged
        ? prefix.filter((message) => !isManagedCompletion(message))
        : prefix;
      await offerOutOfBand(recipientId, candidates, stopped, running, onDispatched);
    }
    // Later mode groups stay queued for the turn ends that follow.
    if (waiting() && !isRunning(recipientId))
      await deliver(recipientId, modeGroups(ahead.filter(isQueued))[0] ?? [], stopped, {
        idleOnly: true,
        onDispatched,
      });
  }

  /**
   * Line up a queue step behind the recipient's current operation, for what is queued now.
   * A Stop voids the steps reserved before it: what they covered waits for the next prompt.
   */
  function lineUp(
    recipientId: string,
    inbox: Inbox,
    hooks?: {
      onStart?: () => void;
      onDispatched?: (ids: readonly string[]) => void;
      onDone?: () => void;
    },
  ): void {
    const ahead = [...inbox.messages];
    const stopped = watchForStop(inbox);
    run(recipientId, async () => {
      hooks?.onStart?.();
      try {
        if (!stopped()) await advance(recipientId, inbox, ahead, stopped, hooks?.onDispatched);
      } finally {
        hooks?.onDone?.();
      }
    });
  }

  /** Polling lines up one step at a time; a steer or an interrupt always reserves its own place. */
  function nudge(recipientId: string, inbox: Inbox): void {
    if (inbox.advancing) return;
    inbox.advancing = true;
    lineUp(recipientId, inbox, {
      onStart: () => {
        inbox.advancing = false;
      },
    });
  }

  /** The quiet window closed, a retry came due, or the recipient settled. */
  function attempt(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || inbox.phase === "held" || inbox.restoring) return;
    inbox.cancelTimer();
    clearCap(inbox);
    inbox.phase = "waiting";
    const running = isRunning(recipientId);
    if (running) inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId), "quiet");
    const hasSteerableUrgent = inbox.messages.some(
      (message) =>
        canInterruptOrDirectSteer(message) || (isUrgent(message) && canSteer(recipientId)),
    );
    const hasOfferable = Boolean(dependencies.tryRunOutOfBand) && inbox.messages.some(isOfferable);
    if (running && !hasOfferable && !hasSteerableUrgent) return;
    nudge(recipientId, inbox);
  }

  function emptyInbox(): Inbox {
    return {
      messages: [],
      phase: "waiting",
      restoring: false,
      cancelTimer: () => {},
      cancelCap: null,
      advancing: false,
      stops: 0,
    };
  }

  function admit(
    item: Admitted,
  ): { kind: "scheduled"; done: Promise<void> } | { kind: "restoring" } | { kind: "queued" } {
    const inbox = inboxes.get(item.recipientId) ?? emptyInbox();
    inboxes.set(item.recipientId, inbox);
    inbox.messages.push(item);
    inbox.cancelTimer();
    const batchesInQuietWindow =
      item.source?.kind === "agent-notification" && item.urgency !== "interrupt";
    if (item.urgency && !batchesInQuietWindow) {
      // A steer or an interrupt closes the window and releases at once without waiting for the
      // quiet spell; reserving its place now stops a later prompt from overtaking it.
      clearCap(inbox);
      inbox.phase = "waiting";
      if (inbox.restoring) {
        return { kind: "restoring" };
      }
      return { kind: "scheduled", done: lineUpAttempt(item.recipientId, inbox) };
    }
    if (!item.source) {
      // A non-agent queued message skips the coalescing quiet window: it starts a turn now if the
      // recipient is idle, or waits for the running turn to end.
      clearCap(inbox);
      inbox.phase = "waiting";
      attempt(item.recipientId);
      return { kind: "queued" };
    }
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(item.recipientId), "quiet");
    const hasWaitingHuman =
      inbox.phase === "waiting" &&
      inbox.messages.some((entry) => isQueued(entry) && entry.source === null);
    if (inbox.phase === "collecting" || (hasWaitingHuman && inbox.cancelCap)) {
      return { kind: "queued" };
    }
    // Keep `waiting` intact when a human prompt is waiting so turn end drains immediately, while
    // still capping continuous finish reports at MAX_COLLECTING_MS.
    if (!hasWaitingHuman) inbox.phase = "collecting";
    inbox.cancelCap = schedule(MAX_COLLECTING_MS, () => attempt(item.recipientId), "collecting");
    return { kind: "queued" };
  }

  function createAdmitted(
    content: QueuedContent,
    state: Pick<Admitted, "urgency" | "held" | "requestedBehavior">,
    receipt: Pick<AgentMessageReceipt, "activeTurnBehavior" | "guidance">,
  ): Admitted {
    let resolve!: Admitted["resolve"];
    let reject!: Admitted["reject"];
    const dispatched = new Promise<PromptDispatchDisposition>((accepted, failed) => {
      resolve = accepted;
      reject = failed;
    });
    void dispatched.catch(() => undefined);
    return {
      ...content,
      ...state,
      receipt: { status: "queued", messageId: content.id, ...receipt, dispatched },
      resolve,
      reject,
      state: "queued",
      promoted: false,
      steerRefused: false,
      outOfBandDeclined: false,
      saved: Promise.resolve(),
      immediateAttempt: null,
    };
  }

  function receiptFor(
    recipientId: string,
    activeTurnBehavior: AgentMessageBehavior,
    source: AgentPromptSource | null,
  ): Pick<AgentMessageReceipt, "activeTurnBehavior" | "guidance"> {
    return describeQueuedMessage(recipientId, source, { reason: "queued", activeTurnBehavior });
  }

  function storeInput(item: Admitted): EnqueueStoreInput {
    return {
      recipientId: item.recipientId,
      id: item.id,
      enqueuedAt: item.enqueuedAt,
      text: item.text,
      attachments: item.attachments,
      source: item.source,
      ...(item.author ? { author: item.author } : {}),
      sessionMode: item.sessionMode,
      providerSwitch: item.providerSwitch,
      unarchive: item.unarchive,
      clearPendingPermissions: item.clearPendingPermissions,
      fingerprint: item.fingerprint,
      urgency: item.urgency,
      held: item.held,
    };
  }

  /** The store is called before this first yields. */
  async function save(item: Admitted): Promise<void> {
    const { recipientId, id } = item;
    try {
      if (!item.text.trim() && !item.attachments.length) {
        throw new Error("Agent message is empty");
      }
      const result = await store.enqueue(storeInput(item));
      if (result.status === "conflict") throw new Error("agent_request_key_conflict");
      if (result.status === "full")
        throw new Error(`Agent ${recipientId} already has ${result.limit} queued messages`);
      if (isWithdrawn(item)) {
        // Withdrawn while an async store.enqueue was in flight; clean up so it cannot replay.
        void write(store.remove(recipientId, [id]), recipientId, [id]);
        return;
      }
      // A dispatch the store never saw removed already reached the recipient.
      if (result.status === "duplicate" && result.record.state === "dispatching") {
        claim(item, "turn_started", { interruptedRunningTurn: false });
      }
      changed(recipientId);
    } catch (error) {
      fail(item, error);
      throw error;
    }
  }

  function prepareDirectPrompt(direct: DirectPrompt): JoinedPrompt {
    const own = prepareAuthoredMessage({
      prompt: direct.prompt,
      source: direct.source,
      id: direct.messageId,
      author: toUserMessageAuthor(toQueuedSenderFromIdentity(direct.identity)),
    });
    return {
      prompt: own.prompt,
      uploadedImages: direct.uploadedImages ?? [],
      authorsByMessageId: own.authorsByMessageId,
      messageId: own.messageId,
      sessionMode: direct.sessionMode,
      unarchive: direct.unarchive !== false,
    };
  }

  /**
   * The stopped recipient stays stopped. Its queue, steers and interrupts included, waits until
   * a later prompt reopens it or a queued item is promoted.
   */
  function hold(recipientId: string, inbox: Inbox): void {
    inbox.cancelTimer();
    clearCap(inbox);
    inbox.phase = "held";
    inbox.stops++;
    for (const message of inbox.messages) {
      message.urgency = null;
      message.promoted = false;
      message.held = true;
    }
    void write(store.markHeld(recipientId), recipientId);
    notifyIfFollowUpCleared(recipientId);
  }

  /** A prompt admitted after a Stop unpauses any held queue so it drains after this turn. */
  async function reopenHeld(recipientId: string, stopped: () => boolean): Promise<void> {
    const inbox = inboxes.get(recipientId);
    if (closed || stopped() || !inbox) return;
    if (inbox.phase !== "held" && !inbox.messages.some((message) => message.held)) return;
    for (const message of inbox.messages) message.held = false;
    inbox.phase = "waiting";
    if (inbox.messages.length) {
      await write(store.clearHeld(recipientId), recipientId);
    } else {
      changed(recipientId);
    }
    if (!closed && !stopped() && !isRunning(recipientId)) {
      attempt(recipientId);
    }
  }

  /** Without a message admitted since the Stop, the queue is held again. */
  function holdIfNothingReopensIt(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (inbox?.messages.every((message) => message.held)) hold(recipientId, inbox);
  }

  /** Settle the dispatches a crash or shutdown interrupted, from what the history shows. */
  async function reconcile(recipientId: string, interrupted: Admitted[]): Promise<void> {
    const queued = interrupted.filter(isQueued);
    let evidence: DeliveryEvidence = { matches: [], lastPrompt: null };
    try {
      const keys = deliveryKeys(idsOf(queued));
      evidence = (await dependencies.readDeliveryEvidence?.(recipientId, keys)) ?? evidence;
    } catch (error) {
      // Without a history, send again: a repeat is recoverable and a lost message is not.
      report(error, recipientId, idsOf(interrupted));
    }
    const submitted = findSubmitted(evidence, queued);
    await complete(
      recipientId,
      queued.filter((message) => submitted.has(message.id)),
      "turn_started",
      { interruptedRunningTurn: false },
    );
    await handBack(
      recipientId,
      queued.filter((message) => !submitted.has(message.id)),
    );
  }

  /**
   * The recipient's restart resume is over, so its restored queue may move. Only the first call
   * moves it. `reserve` takes the queue step the caller already has in mind; otherwise an urgent
   * message gets one. Returns the step it reserved.
   */
  function releaseRestored(
    recipientId: string,
    inbox: Inbox,
    reserve?: () => Promise<void>,
  ): Promise<void> | null {
    if (!inbox.restoring) return null;
    inbox.restoring = false;
    if (closed || inboxes.get(recipientId) !== inbox) return null;
    if (reserve) return reserve();
    if (inbox.messages.some(isUrgent)) return lineUpAttempt(recipientId, inbox);
    attempt(recipientId);
    return null;
  }

  function restore(
    recipientId: string,
    records: PersistedQueuedMessage[],
    waitForResume: ((recipientId: string) => Promise<void>) | undefined,
  ): void {
    const existing = inboxes.get(recipientId);
    const admitted = new Set(existing?.messages.map((message) => message.id));
    const saved = records.filter((record) => !admitted.has(record.id));
    if (!saved.length) return;
    const restored = saved.map(
      ({ seq: _seq, state: _state, dispatchAttemptedAt: _at, ...record }) => {
        const item = createAdmitted(
          record,
          {
            urgency: record.urgency,
            held: record.held,
            requestedBehavior: record.urgency ?? "queue",
          },
          receiptFor(recipientId, record.urgency ?? "queue", record.source),
        );
        return item;
      },
    );
    const inbox = existing ?? emptyInbox();
    if (!existing && saved.every((record) => record.held)) inbox.phase = "held";
    inbox.messages.unshift(...restored);
    inbox.restoring = true;
    inboxes.set(recipientId, inbox);
    const interrupted = restored.filter((_, index) => saved[index]!.state === "dispatching");
    if (interrupted.length) run(recipientId, () => reconcile(recipientId, interrupted));
    void Promise.resolve(waitForResume?.(recipientId))
      .catch((error) => report(error, recipientId))
      .then(() => releaseRestored(recipientId, inbox));
  }

  const unsubscribe = dependencies.subscribe?.((recipientId) => {
    if (inboxes.get(recipientId)?.phase === "waiting" && !isRunning(recipientId))
      attempt(recipientId);
  });
  const unsubscribeStop = dependencies.onStop?.((recipientId) => {
    const inbox = inboxes.get(recipientId);
    if (inbox) hold(recipientId, inbox);
  });

  async function drain(): Promise<void> {
    const saves = Array.from(inboxes.values()).flatMap((inbox) =>
      inbox.messages.map((message) => message.saved),
    );
    await Promise.allSettled([...saves, ...releasing.values()]);
    await Promise.all(writes);
  }

  /**
   * The recipient takes a new turn's request. A queue restored for after its restart resume
   * stops waiting when the request replaces that resume.
   */
  function takeOver(recipientId: string, reserve?: () => Promise<void>): Promise<void> | null {
    if (!dependencies.onPrompt?.(recipientId)) return null;
    const inbox = inboxes.get(recipientId);
    return inbox ? releaseRestored(recipientId, inbox, reserve) : null;
  }

  /** The daemon's own notices do not take the recipient over. */
  function isRequest(source: AgentPromptSource | null | undefined): boolean {
    return !source || source.kind === "agent-message";
  }

  /** Reserve the recipient's next queue step; resolves when that step is over. */
  function lineUpAttempt(
    recipientId: string,
    inbox: Inbox,
    onDispatched?: (ids: readonly string[]) => void,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      lineUp(recipientId, inbox, { onDispatched, onDone: resolve });
    });
  }

  const isDispatched = (message: Admitted): boolean => message.receipt.status === "dispatched";

  async function awaitImmediateAttempt(
    item: Admitted,
    attemptDone: Promise<void>,
  ): Promise<AgentMessageReceipt> {
    await item.saved;
    if (isDispatched(item)) return item.receipt;
    type WaitOutcome =
      | { kind: "dispatched" }
      | { kind: "settled_error"; error: unknown }
      | { kind: "attempt_done" }
      | { kind: "timeout" };
    const dispatchedWait: Promise<WaitOutcome> = item.receipt.dispatched.then(
      () => ({ kind: "dispatched" as const }),
      (error: unknown) => ({ kind: "settled_error" as const, error }),
    );
    const doneWait: Promise<WaitOutcome> = attemptDone.then(() => ({
      kind: "attempt_done" as const,
    }));
    let cancelTimeout: (() => void) | undefined;
    const timeoutWait = new Promise<WaitOutcome>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        cancelPendingWaits.delete(cancel);
        resolve({ kind: "timeout" });
      };
      const cancelScheduled = schedule(IMMEDIATE_DISPATCH_TIMEOUT_MS, finish, "dispatch_deadline");
      const cancel = () => {
        cancelScheduled();
        finish();
      };
      cancelPendingWaits.add(cancel);
      cancelTimeout = () => {
        settled = true;
        cancelScheduled();
        cancelPendingWaits.delete(cancel);
      };
    });
    let outcome: WaitOutcome;
    try {
      outcome = await Promise.race([dispatchedWait, doneWait, timeoutWait]);
      if (outcome.kind === "timeout" && item.directState === "rolling_back") {
        outcome = await Promise.race([dispatchedWait, doneWait]);
      }
    } finally {
      cancelTimeout?.();
    }
    if (outcome.kind === "settled_error") {
      if (
        outcome.error instanceof AgentMessageWithdrawnError &&
        outcome.error.reason === "archived"
      ) {
        await attemptDone;
        if (item.lastDispatchError !== undefined) throw item.lastDispatchError;
      }
      throw outcome.error;
    }
    if (outcome.kind === "dispatched" || isDispatched(item)) {
      return item.receipt;
    }
    const receipt = classifyPostAttemptQueuedReceipt(item, outcome.kind === "timeout");
    item.receipt = receipt;
    if (item.directState && outcome.kind !== "timeout" && item.lastDispatchError !== undefined) {
      const result = await withdraw(item.recipientId, item.id);
      if (result.status === "withdrawn") throw item.lastDispatchError;
    }
    return receipt;
  }

  function findDuplicate(
    recipientId: string,
    id: string,
    fingerprint: string | undefined,
  ):
    | { kind: "completing"; receipt: AgentMessageReceipt }
    | { kind: "queued"; item: Admitted }
    | null {
    const completing = completingReceipts.get(completionKey(recipientId, id));
    if (completing) {
      if (completing.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
      return { kind: "completing", receipt: completing.receipt };
    }
    const queued = inboxes.get(recipientId)?.messages.find((entry) => entry.id === id);
    if (!queued) return null;
    if (queued.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
    return { kind: "queued", item: queued };
  }

  async function receiptForQueuedDuplicate(queued: Admitted): Promise<AgentMessageReceipt> {
    await queued.saved;
    if (queued.immediateAttempt) return await queued.immediateAttempt;
    if (isDispatched(queued)) return queued.receipt;
    if (isQueued(queued)) {
      const override = overrideQueuedReceipt(queued);
      if (override) return override;
    }
    return queued.receipt;
  }

  function awaitDuplicate(
    duplicate: NonNullable<ReturnType<typeof findDuplicate>>,
  ): Promise<AgentMessageReceipt> {
    return duplicate.kind === "completing"
      ? Promise.resolve(duplicate.receipt)
      : receiptForQueuedDuplicate(duplicate.item);
  }

  function startImmediateAttempt(item: Admitted, attemptDone: Promise<void>): void {
    const immediateAttempt = awaitImmediateAttempt(item, attemptDone).finally(() => {
      if (item.immediateAttempt === immediateAttempt) item.immediateAttempt = null;
    });
    void immediateAttempt.catch(() => undefined);
    item.immediateAttempt = immediateAttempt;
  }

  function buildAdmittedItem(
    message: Message,
    id: string,
    attachments: AgentAttachment[],
  ): Admitted {
    const requestedBehavior = message.activeTurnBehavior ?? "queue";
    const activeTurnBehavior = resolveEffectiveBehavior(message.recipientId, requestedBehavior);
    const source = message.source ?? null;
    const urgency: QueuedMessageUrgency | null =
      activeTurnBehavior === "queue" ? null : activeTurnBehavior;
    const item = createAdmitted(
      {
        recipientId: message.recipientId,
        id,
        enqueuedAt: new Date().toISOString(),
        text: message.text,
        attachments,
        source,
        ...(message.author ? { author: message.author } : {}),
        sessionMode: message.sessionMode,
        providerSwitch: message.providerSwitch,
        unarchive: message.unarchive !== false,
        clearPendingPermissions: message.clearPendingPermissions === true,
        fingerprint: message.fingerprint,
      },
      { urgency, held: false, requestedBehavior },
      receiptFor(message.recipientId, activeTurnBehavior, source),
    );
    item.beforeDispatch = message.beforeDispatch;
    item.onDispatch = message.onDispatch;
    return item;
  }

  async function withdraw(recipientId: string, messageId: string): Promise<WithdrawStoreResult> {
    const result = await store.withdraw(recipientId, messageId);
    const message = inboxes.get(recipientId)?.messages.find((entry) => entry.id === messageId);
    if (result.status === "withdrawn") {
      if (message) withdrawFromInbox(message, "withdrawn");
      holdIfNothingReopensIt(recipientId);
      changed(recipientId);
      await announceWithdrawn(recipientId, messageId, "withdrawn", result.item.source);
    }
    // The provider admitted it and the store already let it go.
    if (result.status === "not_found" && message?.state === "claimed")
      return { status: "already_dispatching" };
    return result;
  }

  async function enqueueMessage(message: Message): Promise<AgentMessageReceipt> {
    if (closed) throw new Error("Agent message delivery is closed");
    const { recipientId, fingerprint } = message;
    const attachments = [...(message.attachments ?? [])];
    if (!message.text.trim() && !attachments.length) {
      throw new Error("Agent message is empty");
    }
    const id = message.messageId ?? randomUUID();
    // Restoring the archive clears the inbox. Admit later sends after that clear.
    const first = inboxes.get(recipientId)?.messages[0];
    if (first?.directState === "rolling_back" && first.immediateAttempt) {
      await first.immediateAttempt.catch(() => undefined);
      return enqueueMessage(message);
    }
    const duplicate = findDuplicate(recipientId, id, fingerprint);
    if (duplicate) return await awaitDuplicate(duplicate);

    const item = buildAdmittedItem(message, id, attachments);
    if (message.direct) item.directState = "pending";
    try {
      return await admitAndWait(item);
    } finally {
      if (item.directState) {
        item.directState = undefined;
        changed(recipientId);
      }
    }
  }

  async function admitAndWait(item: Admitted): Promise<AgentMessageReceipt> {
    const { recipientId, id } = item;
    const admitted = admit(item);
    item.saved = save(item);
    item.saved.catch(() => undefined);
    if (admitted.kind === "scheduled") {
      startImmediateAttempt(item, admitted.done);
    }
    await item.saved;
    announceEnqueued(recipientId, id, item.source);
    const asksForTurn = isRequest(item.source) && !isOwnCommand(item);
    const released = asksForTurn ? takeOver(recipientId) : null;
    if (isDispatched(item)) {
      return item.receipt;
    }
    if (admitted.kind === "restoring" && released) {
      // It was held for the resume it has just replaced, so it goes now.
      startImmediateAttempt(item, released);
    } else if (admitted.kind === "restoring") {
      const receipt = queuedReceiptFor(item, {
        reason: "restoring",
        activeTurnBehavior: "queue",
      });
      item.receipt = receipt;
      return receipt;
    }
    return item.immediateAttempt ? await item.immediateAttempt : item.receipt;
  }

  return {
    async start({ waitForResume } = {}) {
      const queues = new Map<string, PersistedQueuedMessage[]>();
      for (const record of await store.listAll()) {
        const queue = queues.get(record.recipientId) ?? [];
        queue.push(record);
        queues.set(record.recipientId, queue);
      }
      for (const [recipientId, records] of queues) {
        const recipient = (await dependencies.recipientStatus?.(recipientId)) ?? {
          status: "active" as const,
        };
        const clearedIds =
          recipient.status === "deleted" || !recipient.clearedMessageIds?.length
            ? null
            : new Set(recipient.clearedMessageIds);
        const purged = records.filter(
          (record) =>
            recipient.status === "deleted" ||
            (clearedIds !== null && clearedIds.has(record.id)) ||
            (recipient.status === "archived" && !record.unarchive),
        );
        if (purged.length) {
          const purgedIds = purged.map((record) => record.id);
          await store.remove(recipientId, purgedIds);
          if (clearedIds !== null) {
            const removedClearedIds = purgedIds.filter((id) => clearedIds.has(id));
            if (removedClearedIds.length) {
              await dependencies.onClearedMessageIdsPurged?.(recipientId, removedClearedIds);
            }
          }
          const reason = recipient.status === "deleted" ? "deleted" : "archived";
          for (const record of purged)
            await announceWithdrawn(recipientId, record.id, reason, record.source, {
              alreadyAnnounced: clearedIds !== null && clearedIds.has(record.id),
            });
        }
        restore(
          recipientId,
          records.filter((record) => !purged.includes(record)),
          waitForResume,
        );
      }
    },
    enqueue(message) {
      return enqueueMessage(message);
    },
    enqueueManagedCompletion(message, commit) {
      if (closed) throw new Error("Agent message delivery is closed");
      if (inboxes.get(message.recipientId)?.messages[0]?.directState === "rolling_back") {
        throw new Error("Recipient archive is being restored");
      }
      const item = buildAdmittedItem({ ...message, unarchive: false }, message.messageId, []);
      const status = commit(storeInput(item));
      if (status === "inserted") {
        admit(item);
        changed(item.recipientId);
        announceEnqueued(item.recipientId, item.id, item.source);
      }
      return status;
    },
    async sendDirect<Result extends PromptDispatchResult>(
      direct: DirectPrompt,
      send: (joined: JoinedPrompt) => Promise<Result>,
    ): Promise<DirectSendResult<Result>> {
      const { recipientId } = direct;
      // A retried direct send whose earlier attempt was queued must return that queued entry
      // rather than duplicating or interrupting the turn ahead of it.
      if (direct.messageId) {
        const duplicate = findDuplicate(recipientId, direct.messageId, direct.fingerprint);
        if (duplicate) {
          return toDirectReceiptResult(await awaitDuplicate(duplicate));
        }
      }

      const stopsBefore = inboxes.get(recipientId)?.stops ?? 0;
      const stopped = () => (inboxes.get(recipientId)?.stops ?? 0) !== stopsBefore;
      const hasHeldMessages = (): boolean =>
        Boolean(inboxes.get(recipientId)?.messages.some((message) => message.held));
      return new Promise<DirectSendResult<Result>>((resolve, reject) => {
        run(recipientId, async () => {
          let result: Result;
          let joined: JoinedPrompt;
          try {
            joined = prepareDirectPrompt(direct);
            result = await send(joined);
          } catch (error) {
            reject(error);
            return;
          }
          if (!direct.resumesTurn && isRequest(direct.source)) {
            // Beside this step, so later operations do not wait for the turn to start.
            void takeOverOnceAccepted({
              prompt: joined.prompt,
              result,
              takeOver: () => void takeOver(recipientId),
            });
          }
          resolve(result);
          const mayReopenHeld = !direct.resumesTurn && !isCommand(direct.prompt);
          if (mayReopenHeld && hasHeldMessages() && result.disposition === "turn_started") {
            try {
              await (dependencies.awaitStart?.(recipientId, result.started) ?? result.started);
            } catch {
              return;
            }
          }
          if (mayReopenHeld) {
            await reopenHeld(recipientId, stopped);
          }
        });
      });
    },
    runInOrder<Result>(recipientId: string, operation: () => Promise<Result>): Promise<Result> {
      return new Promise<Result>((resolve, reject) => {
        run(recipientId, async () => {
          try {
            resolve(await operation());
          } catch (error) {
            reject(error);
          }
        });
      });
    },
    async list(recipientId, options) {
      const records = await store.listByRecipient(recipientId);
      const hidden = new Set(unclearedIds.get(recipientId));
      if (options?.visibleOnly) {
        for (const message of inboxes.get(recipientId)?.messages ?? []) {
          if (message.directState) hidden.add(message.id);
        }
      }
      const items = records.filter((item) => !hidden.has(item.id));
      return { held: isHeld(recipientId), items };
    },
    dispatchOf(recipientId, messageId) {
      return inboxes.get(recipientId)?.messages.find((message) => message.id === messageId)?.receipt
        .dispatched;
    },
    withdraw,
    async promote(recipientId, messageId, urgency) {
      if (closed) throw new Error("Agent message delivery is closed");
      const before = inboxes.get(recipientId);
      const stopped = before ? watchForStop(before) : () => false;
      const protectManaged =
        before?.messages.some(isManagedCompletion) &&
        Boolean(await dependencies.managedCompletionsRequireNewTurn?.(recipientId));
      if (stopped()) throw new Error("Queue promotion stopped");
      const result = await store.promote(recipientId, messageId, urgency, protectManaged);
      if (result.status !== "promoted") return { status: result.status };
      // Send now is a person asking for the turn, whoever wrote the message.
      const asksForTurn = result.promoted.some((record) => !isOwnCommand(record));
      const inbox = inboxes.get(recipientId);
      // A Stop that arrived during the write holds the queue it just released.
      if (!inbox || stopped()) {
        if (asksForTurn) void takeOver(recipientId);
        changed(recipientId);
        return { status: "promoted", dispatched: Promise.resolve([]) };
      }
      const promoted = new Set(result.promoted.map((record) => record.id));
      const released = new Set<string>();
      for (const record of result.items) {
        if (record.state === "queued" && !record.held) released.add(record.id);
        if (record.id === messageId) break;
      }
      for (const message of inbox.messages) {
        if (!released.has(message.id)) continue;
        message.held = false;
        if (!promoted.has(message.id)) continue;
        message.urgency = urgency;
        message.promoted = true;
      }
      inbox.cancelTimer();
      clearCap(inbox);
      inbox.phase = "waiting";
      const dispatchedIds: string[] = [];
      const sendPromoted = (): Promise<void> =>
        lineUpAttempt(recipientId, inbox, (ids) => {
          dispatchedIds.push(...ids);
        });
      // A takeover that releases a restored queue sends the promoted messages as that release.
      const takeover = asksForTurn ? takeOver(recipientId, sendPromoted) : null;
      const dispatched = (takeover ?? sendPromoted()).then(() => {
        if (dispatchedIds.length === 0) changed(recipientId);
        return dispatchedIds;
      });
      return { status: "promoted", dispatched };
    },
    async clearRecipient(recipientId, reason, options) {
      // A copy: withdrawing takes the message out of the inbox.
      const inboxMessages = inboxes.get(recipientId)?.messages.slice() ?? [];
      for (const message of inboxMessages) withdrawFromInbox(message, reason);
      let removed: PersistedQueuedMessage[] = [];
      let clearFailed = false;
      try {
        removed = await store.clearRecipient(recipientId);
      } catch (error) {
        clearFailed = true;
        throw error;
      } finally {
        const sourcesById = new Map<string, AgentPromptSource | null>();
        for (const message of inboxMessages) sourcesById.set(message.id, message.source);
        for (const record of removed) {
          if (!sourcesById.has(record.id)) sourcesById.set(record.id, record.source);
        }
        if (clearFailed) {
          if (sourcesById.size) noteUnclearedIds(recipientId, sourcesById.keys());
        } else {
          unclearedIds.delete(recipientId);
        }
        if (sourcesById.size) {
          changed(recipientId);
          for (const [id, source] of sourcesById) {
            await announceWithdrawn(recipientId, id, reason, source, {
              actorAgentId: options?.actorAgentId,
              recipientTitle: options?.recipientTitle,
            });
          }
        }
      }
    },
    pendingMessageIds(recipientId) {
      const ids = new Set<string>(unclearedIds.get(recipientId));
      for (const message of inboxes.get(recipientId)?.messages ?? []) ids.add(message.id);
      return Array.from(ids);
    },
    pendingMessageSources(recipientId) {
      return (inboxes.get(recipientId)?.messages ?? []).map((message) => message.source);
    },
    unclearedMessageIds(recipientId) {
      return Array.from(unclearedIds.get(recipientId) ?? []);
    },
    withdrawPending(recipientId, matches) {
      const withdrawn = (inboxes.get(recipientId)?.messages ?? []).filter(
        (message) => isQueued(message) && message.source !== null && matches(message.source),
      );
      if (!withdrawn.length) return 0;
      for (const message of withdrawn) withdrawFromInbox(message, "withdrawn");
      const ids = idsOf(withdrawn);
      void write(store.remove(recipientId, ids), recipientId, ids);
      for (const message of withdrawn)
        void announceWithdrawn(recipientId, message.id, "withdrawn", message.source);
      holdIfNothingReopensIt(recipientId);
      return withdrawn.length;
    },
    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    onEnqueued(listener) {
      enqueuedListeners.add(listener);
      return () => enqueuedListeners.delete(listener);
    },
    onWithdrawn(listener) {
      withdrawnListeners.add(listener);
      return () => withdrawnListeners.delete(listener);
    },
    hasPending(recipientId, options) {
      const inbox = inboxes.get(recipientId);
      if (!inbox || inbox.phase === "held") return false;
      return inbox.messages.some((message) => {
        if (
          options?.includeNotifications === false &&
          message.source?.kind === "agent-notification"
        ) {
          return false;
        }
        if (
          options?.excludeNotificationFrom &&
          message.source?.kind === "agent-notification" &&
          options.excludeNotificationFrom.has(message.source.agentId)
        ) {
          return false;
        }
        return true;
      });
    },
    hasReadyFollowUp,
    notifyTurnEnded(recipientId) {
      const inbox = inboxes.get(recipientId);
      if (closed || !inbox || inbox.phase !== "waiting" || inbox.restoring) return;
      if (!isRunning(recipientId)) attempt(recipientId);
    },
    async waitForDispatch(recipientId, signal) {
      signal.throwIfAborted();
      const waiting = Array.from(inboxes.get(recipientId)?.messages ?? [], (message) =>
        message.receipt.dispatched.catch((error) => {
          if (message.state !== "withdrawn") throw error;
          return undefined;
        }),
      );
      let unsubscribeCheckpoint: (() => void) | undefined;
      let onChange: ((agentId: string) => void) | undefined;
      const checkpoint = new Promise<void>((resolve) => {
        const check = (agentId: string) => {
          if (agentId !== recipientId) return;
          if (dependencies.hasPendingPermission?.(recipientId) || isHeld(recipientId)) resolve();
        };
        unsubscribeCheckpoint = dependencies.subscribe?.(check);
        // A refused turn start holds the queue after the recipient's last state event.
        onChange = check;
        changeListeners.add(check);
        check(recipientId);
      });
      let aborted!: () => void;
      const cancellation = new Promise<never>((_resolve, reject) => {
        aborted = () => reject(new DOMException("Wait aborted", "AbortError"));
        signal.addEventListener("abort", aborted, { once: true });
      });
      try {
        await Promise.race([
          Promise.all([releasing.get(recipientId), ...waiting]),
          cancellation,
          checkpoint,
        ]);
      } finally {
        signal.removeEventListener("abort", aborted);
        unsubscribeCheckpoint?.();
        if (onChange) changeListeners.delete(onChange);
      }
    },
    close() {
      if (closing) return closing;
      closed = true;
      unsubscribe?.();
      unsubscribeStop?.();
      for (const cancel of cancelPendingWaits) cancel();
      for (const [recipientId, inbox] of inboxes) {
        inbox.cancelTimer();
        clearCap(inbox);
        dependencies.onFollowUpCleared?.(recipientId);
      }
      closing = drain();
      return closing;
    },
  };
}
