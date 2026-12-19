import {
  AgentModeUnavailableError,
  AgentTurnBusyError,
  AgentTurnChangedError,
  ArchivedAgentMessageError,
  type PromptDispatchDisposition,
  type PromptDispatchResult,
} from "../agent-prompt.js";
import { randomUUID } from "node:crypto";
import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import type {
  AgentAttachment,
  AgentMessageDeliveryClass,
  AgentMessageOriginTransport,
  QueuedProviderSwitch,
  UploadedFileAttachment,
} from "@getpaseo/protocol/messages";
import type {
  AgentPromptContentBlock,
  AgentPromptInput,
  AgentTimelineItem,
} from "../agent-sdk-types.js";
import { resolveAgentPrompt, type ResolvedAgentPrompt } from "../prompt-attachments.js";
import { envelopeMessage, prepareAgentMessage, type AgentPromptSource } from "./envelope.js";
import { describeAgentMessage, type AgentMessageBehavior } from "./guidance.js";
import { findSubmitted } from "./internal/submitted.js";
import {
  computeSteerEligibleAtMs,
  evaluateAgentQueueReadiness,
  isExternalReviewLabels,
  resolveMaxQueueWaitMs,
} from "./soft-steer.js";
import type {
  AgentMessageQueueStore,
  EnqueueStoreInput,
  PersistedQueuedMessage,
  QueuedMessageUrgency,
  WithdrawStoreResult,
} from "./store.js";

/** A message's quiet window closes this long after the latest arrival. */
const QUIET_MS = 2000;
/** Steady arrivals cannot keep a quiet window open longer than this. */
const MAX_COLLECTING_MS = 10_000;
/** Cooldown after a cooperative soft steer receives AgentTurnBusyError. */
const SOFT_STEER_BUSY_RETRY_MS = 5000;
/** Maximum safe 32-bit signed delay for Node.js timers (avoids 1ms overflow clamping). */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** Exponential backoff delays (ms) for bounded retries of failed dispatches. */
const DEFAULT_DISPATCH_FAILURE_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000];

interface Message {
  recipientId: string;
  messageId?: string;
  source?: AgentPromptSource;
  text: string;
  /** Uploaded images are references, read when the message is dispatched. */
  attachments?: readonly AgentAttachment[];
  sessionMode?: string;
  /** The recipient moves to this provider before the message runs there, alone. */
  providerSwitch?: QueuedProviderSwitch;
  /** Optional 4-class cooperative tool-boundary soft-steer policy class (0..3). */
  deliveryClass?: AgentMessageDeliveryClass;
  /** Optional soft-steer age threshold in ms (null disables soft-steer promotion). */
  maxQueueWaitMs?: number | null;
  /** Transport origin for soft-steer eligibility; non-local origins never soft-steer. */
  originTransport?: AgentMessageOriginTransport;
  unarchive?: boolean;
  clearPendingPermissions?: boolean;
  /** Absent: queue. */
  activeTurnBehavior?: AgentMessageBehavior;
  /** The sender's identity for retries of `messageId`. Another value under that id conflicts. */
  fingerprint?: string;
  legacyFingerprint?: string;
  beforeDispatch?: () => void;
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
}
export interface AgentMessageReceipt {
  status: "queued";
  messageId: string;
  activeTurnBehavior: AgentMessageBehavior;
  /** What happens to the message, and how the sender can change it. */
  guidance: string;
  dispatched: Promise<PromptDispatchDisposition>;
}
export type DirectSendResult<Result extends PromptDispatchResult> =
  | Result
  | { disposition: "queued"; receipt: AgentMessageReceipt };
/** What a queued message is. Urgency and the hold change while it waits. */
type QueuedContent = Omit<EnqueueStoreInput, "urgency" | "held" | "insertBeforeId">;
interface Admitted extends QueuedContent {
  /** claimed: a dispatch has it. It leaves the queue when the provider admits the prompt. */
  state: "queued" | "claimed" | "withdrawn" | "rejected";
  /** A steer or interrupt that was not released yet. After a Stop it waits like any other message. */
  urgency: QueuedMessageUrgency | null;
  /** Legacy held flag (always false for active queues; healed on startup restore). */
  held: boolean;
  /** True when explicitly released by Send now (`promote`) and allowed to replace a non-steering turn. */
  promoted: boolean;
  outOfBandDeclined: boolean;
  /** Cached numeric timestamp parsed once from `enqueuedAt`. */
  enqueuedAtMs: number;
  /** Earliest timestamp (ms) to retry cooperative soft steer after a busy rejection. */
  softSteerRetryAfterMs: number | null;
  /** Consecutive dispatch failures seen in this daemon run. */
  dispatchFailures: number;
  /** True while waiting for a scheduled backoff timer after a dispatch failure. */
  retryCoolingDown: boolean;
  /** Settles once the store holds it. Nothing dispatches it before that. */
  saved: Promise<void>;
  /** True once the record exists in the store (for ordering concurrent lazy saves). */
  persisted: boolean;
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
 * collecting → waiting → releasing; Stop voids in-flight urgency without holding the queue.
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
    | "held"; // Legacy phase retained for compatibility; active queues stay collecting/waiting.
  /** Restored at startup, and the recipient's interrupted turn has not been resumed yet. */
  restoring: boolean;
  /** The quiet window while collecting, the busy retry while waiting. */
  cancelTimer(): void;
  cancelCap: (() => void) | null;
  /** Timer for aged Class 0/1/2/3 soft-steer promotion or nosteer lease expiry. */
  cancelSoftSteerTimer: (() => void) | null;
  /** Timer for bounded backoff retry after a dispatch failure. */
  cancelRetryTimer: (() => void) | null;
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
  activeTurnBehavior: "steer" | "interrupt";
  idleOnly: boolean;
  /** True when this batch may only steer an active turn and must never start an idle turn. */
  steerOnly: boolean;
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
}
/** A prompt that does not wait its turn: a person's, or the daemon's own. */
interface DirectPrompt {
  recipientId: string;
  prompt: AgentPromptInput;
  /** Raw message text when the caller has it, used if queueing behind a boundary. */
  text?: string;
  /** Raw message attachments when the caller has them, used if queueing behind a boundary. */
  attachments?: readonly AgentAttachment[];
  /** Lazy attachment persistence invoked only when a direct prompt is queued behind a boundary. */
  resolveAttachments?: () => Promise<AgentAttachment[]>;
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  messageId?: string;
  sessionMode?: string;
  providerSwitch?: QueuedProviderSwitch;
  activeTurnBehavior?: QueuedMessageUrgency;
  clearPendingPermissions?: boolean;
  fingerprint?: string;
  unarchive?: boolean;
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
  /** It continues the turn the queue is waiting on, so it takes nothing queued with it. */
  resumesTurn?: boolean;
}
/** The provider prompt a direct prompt became. Unchanged when nothing was queued. */
interface JoinedPrompt {
  prompt: AgentPromptInput;
  uploadedImages: readonly UploadedImage[];
  messageId?: string;
  sessionMode?: string;
  unarchive: boolean;
}
/** The messages an error concerns. */
type ErrorContext = Pick<DispatchRequest, "recipientId" | "messageIds">;
/** Context reported once queued messages exhaust bounded dispatch retries. */
export interface DeliveryFailureReport {
  recipientId: string;
  messages: readonly Pick<PersistedQueuedMessage, "id" | "source" | "text">[];
  error: unknown;
  attempts: number;
}
interface Dependencies {
  /** Holds every admitted message until the provider takes it. */
  store: AgentMessageQueueStore;
  /** Where uploaded image attachments are read from at dispatch. */
  paseoHome?: string;
  /** What startup recovery may do with a recipient's saved messages. Absent: active. */
  recipientStatus?: (recipientId: string) => Promise<"active" | "archived" | "deleted">;
  /** The recipient's history, to tell which interrupted dispatches already reached it. */
  readHistory?: (recipientId: string) => Promise<readonly AgentTimelineItem[]>;
  /** A message reached its recipient. Resolves before the message leaves the store. */
  onDelivered?: (
    message: Pick<EnqueueStoreInput, "recipientId" | "id" | "fingerprint">,
  ) => Promise<void>;
  /** Includes admitted starts and provider turns, including compaction. */
  isRunning?: (recipientId: string) => boolean;
  /** A failed provider needs to recover before the automatic queue can run again. */
  isProviderFailed?: (recipientId: string) => boolean;
  /** A running recipient that can accept a queued prompt without interrupting its turn. */
  canSteerDeferredTurn?: (recipientId: string) => boolean;
  /** The recipient's provider can take a message into a running turn. */
  canSteer?: (recipientId: string) => boolean;
  /** True while the recipient is actively compacting context. */
  isCompacting?: (recipientId: string) => boolean;
  hasPendingPermission?: (recipientId: string) => boolean;
  /** Count of pending permission/question cards for readiness checks. */
  pendingPermissionsCount?: (recipientId: string) => number;
  /** Agent labels for ADE soft-steer guardrails (`ade.nosteer_until`, `ade.kind`). */
  getAgentLabels?: (agentId: string) => Readonly<Record<string, string>> | undefined;
  /** Clock for soft-steer age thresholds. Defaults to Date.now. */
  now?: () => number;
  /** Notify when recipient state changes; dispatch still checks current turn readiness. */
  subscribe?: (listener: (recipientId: string) => void) => () => void;
  /** Notify before a recipient's turn is stopped with no prompt replacing it. */
  onStop?: (listener: (recipientId: string) => void) => () => void;
  /** Notify whenever a recipient no longer has a ready follow-up so a pending turn claim can release. */
  onFollowUpCleared?: (recipientId: string) => void;
  tryRunOutOfBand?(
    request: DispatchRequest,
    onAccepted: () => boolean | void | Promise<boolean | void>,
  ): Promise<boolean>;
  /** Hand a batch to the recipient. Resolves once the provider admitted it. */
  dispatch(request: DispatchRequest): Promise<PromptDispatchDisposition>;
  /** Bound the wait for the provider to admit a direct prompt. Unbounded when absent. */
  awaitStart?(recipientId: string, started: Promise<void>): Promise<void>;
  onError(error: unknown, context: ErrorContext): void;
  /** Called once queued messages exhaust bounded dispatch retries and are discarded. */
  onDeliveryFailed?: (failure: DeliveryFailureReport) => void | Promise<void>;
  /** Backoff delays (ms) for retrying failed dispatches. Defaults to [5000, 15000, 45000]. */
  dispatchFailureRetryDelaysMs?: readonly number[];
  /** Return a cancellation function. Production uses the daemon's event loop. */
  schedule?: (delayMs: number, callback: () => void) => () => void;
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
   * Admit a message and resolve once it is saved. A queued one waits for idle or a passive
   * deferred turn. A steer or an interrupt releases at once, and human or promoted ones take
   * queued items ahead of them.
   */
  enqueue(message: Message): Promise<AgentMessageReceipt>;
  /**
   * Send a prompt directly without sweeping queued messages. Queued messages remain in the queue
   * and dispatch once the turn settles. A direct provider switch behind queued messages
   * for the current provider queues behind them so they run on the current provider first.
   */
  sendDirect<Result extends PromptDispatchResult>(
    direct: DirectPrompt,
    send: (joined: JoinedPrompt) => Promise<Result>,
  ): Promise<DirectSendResult<Result>>;
  /** The saved queue in delivery order. `held`: it waits for the recipient's next prompt. */
  list(recipientId: string): Promise<{ held: boolean; items: PersistedQueuedMessage[] }>;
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
  clearRecipient(recipientId: string): Promise<void>;
  /** Remove matching messages that the queue still owns before dispatcher handoff. */
  withdrawPending(recipientId: string, matches: (source: AgentPromptSource) => boolean): number;
  /** The recipient's saved queue changed. */
  onChange(listener: (recipientId: string) => void): () => void;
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
    listener: (message: { recipientId: string; id: string }) => void | Promise<void>,
  ): () => void;
  /**
   * Messages and dispatches that will proceed without a new prompt. Held messages do not count.
   * Pass `{ includeNotifications: false }` to exclude finish notices (`agent-notification`).
   */
  hasPending(recipientId: string, options?: { includeNotifications?: boolean }): boolean;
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
  !message.held &&
  !message.retryCoolingDown &&
  !message.outOfBandDeclined &&
  message.sessionMode === undefined &&
  message.providerSwitch === undefined;
const offerable = ({ message }: Ready): boolean => isOfferable(message);

/**
 * Providers read a command from the raw start of the prompt: a slash and a name with no
 * second slash in it. A path such as `/tmp/build.log` is plain text.
 */
function isCommand(prompt: AgentPromptInput): boolean {
  const first = typeof prompt === "string" ? prompt : prompt[0];
  if (typeof first !== "string" && first?.type !== "text") return false;
  const text = typeof first === "string" ? first : first.text;
  return /^\/[^\s/]+(\s|$)/.test(text.trim());
}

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
  return Boolean(entry.providerSwitch) || (!entry.source && isCommand(entry.prompt));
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
 * Provider switches, explicitly conflicting session modes and non-agent commands require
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

function toUploadedImageAttachments(
  uploadedImages: readonly UploadedImage[] | undefined,
): Array<UploadedFileAttachment & { role: "image" }> {
  return (uploadedImages ?? []).map((image) => ({
    type: "uploaded_file",
    role: "image",
    id: image.id,
    fileName: image.fileName,
    mimeType: image.mimeType,
    size: image.size,
    path: image.path,
  }));
}

function isPlainTextBlock(block: AgentPromptContentBlock): block is { type: "text"; text: string } {
  return block.type === "text" && !("contextKind" in block);
}

function directQueueContent(direct: DirectPrompt): {
  text: string;
  attachments: AgentAttachment[];
} {
  if (direct.text !== undefined || direct.attachments !== undefined) {
    return {
      text: direct.text ?? "",
      attachments: [...(direct.attachments ?? [])],
    };
  }
  const uploadedAttachments = toUploadedImageAttachments(direct.uploadedImages);
  if (typeof direct.prompt === "string") {
    return { text: direct.prompt, attachments: uploadedAttachments };
  }
  const textParts: string[] = [];
  const otherAttachments: AgentAttachment[] = [];
  for (const block of direct.prompt) {
    if (isPlainTextBlock(block)) {
      textParts.push(block.text);
    } else if (block.type !== "image") {
      otherAttachments.push(block);
    }
  }
  return {
    text: textParts.join("\n\n"),
    attachments: [...uploadedAttachments, ...otherAttachments],
  };
}

/**
 * Owns the order in which prompts reach a recipient. Delivery order equals admission order:
 * only a prefix of the queue is ever dispatched, except a command a provider runs out of band.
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
  const currentTimeMs = dependencies.now ?? Date.now;
  const schedule =
    dependencies.schedule ??
    ((delayMs, callback) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    });
  const inboxes = new Map<string, Inbox>();
  const releasing = new Map<string, Promise<void>>();
  /** Store writes that no caller awaits. Shutdown waits for them. */
  const writes = new Set<Promise<void>>();
  const changeListeners = new Set<(recipientId: string) => void>();
  const enqueuedListeners = new Set<Parameters<AgentMessageDelivery["onEnqueued"]>[0]>();
  const withdrawnListeners = new Set<Parameters<AgentMessageDelivery["onWithdrawn"]>[0]>();
  let closed = false;
  let closing: Promise<void> | undefined;

  const isRunning = (recipientId: string): boolean =>
    Boolean(dependencies.isRunning?.(recipientId));
  const isProviderFailed = (recipientId: string): boolean =>
    Boolean(dependencies.isProviderFailed?.(recipientId));
  const isCompacting = (recipientId: string): boolean =>
    Boolean(dependencies.isCompacting?.(recipientId));
  const isBusy = (recipientId: string): boolean =>
    isRunning(recipientId) || isCompacting(recipientId);
  const canSteer = (recipientId: string): boolean =>
    dependencies.canSteer ? dependencies.canSteer(recipientId) : true;
  const isHeld = (recipientId: string): boolean => {
    const inbox = inboxes.get(recipientId);
    return Boolean(
      inbox &&
      (inbox.phase === "held" ||
        (inbox.messages.length > 0 && inbox.messages.every((message) => message.held))),
    );
  };
  const pendingPermissionsCount = (recipientId: string): number => {
    if (dependencies.pendingPermissionsCount) {
      return dependencies.pendingPermissionsCount(recipientId);
    }
    return dependencies.hasPendingPermission?.(recipientId) ? 1 : 0;
  };
  const recipientReadiness = (recipientId: string, nowMs = currentTimeMs()) =>
    evaluateAgentQueueReadiness({
      isRunning: isRunning(recipientId),
      isCompacting: Boolean(dependencies.isCompacting?.(recipientId)),
      canSteer: canSteer(recipientId),
      pendingPermissionsCount: pendingPermissionsCount(recipientId),
      labels: dependencies.getAgentLabels?.(recipientId),
      nowMs,
    });

  function hasRemoteSourceServerId(source: AgentPromptSource | null): boolean {
    return Boolean(source && "serverId" in source && source.serverId);
  }

  function softSteerDueAtMs(message: Admitted): number | null {
    if (!isQueued(message) || message.held || message.retryCoolingDown || message.urgency !== null)
      return null;
    if (!message.source || message.providerSwitch || message.sessionMode !== undefined) return null;
    if (message.source.kind === "change-request-update") return null;
    if (
      message.source.kind === "agent-message" &&
      !message.source.serverId &&
      isExternalReviewLabels(dependencies.getAgentLabels?.(message.source.agentId))
    ) {
      return null;
    }
    const baseDueMs = computeSteerEligibleAtMs({
      enqueuedAt: message.enqueuedAtMs,
      deliveryClass: message.deliveryClass,
      maxQueueWaitMs: message.maxQueueWaitMs,
      originTransport: message.originTransport,
      hasSource: true,
      hasRemoteServerId: hasRemoteSourceServerId(message.source),
      isChangeRequestUpdate: false,
    });
    if (baseDueMs === null) return null;
    return Math.max(baseDueMs, message.softSteerRetryAfterMs ?? 0);
  }

  function collectAgedSoftSteerBatch(
    recipientId: string,
    messages: Admitted[],
    nowMs: number,
  ): Admitted[] {
    let aged: Admitted[] | null = null;
    for (const message of messages) {
      if (!isQueued(message) || message.held) continue;
      if (message.providerSwitch || message.sessionMode !== undefined) break;
      const dueAtMs = softSteerDueAtMs(message);
      if (dueAtMs !== null && dueAtMs <= nowMs) {
        if (aged === null) {
          if (recipientReadiness(recipientId, nowMs).readiness.steerBlockedReason !== null) {
            return [];
          }
          aged = [];
        }
        aged.push(message);
      }
    }
    return aged ?? [];
  }

  /** The mode group that leaves next. Later groups stay queued for the turn ends that follow. */
  const headGroup = (messages: Admitted[]): Admitted[] =>
    modeGroups(messages.filter((message) => isQueued(message) && !message.held))[0] ?? [];

  /** Guarded steers keep the current provider and mode; switches and mode changes wait for idle. */
  const canSteerDeferred = (recipientId: string, group: Admitted[]): boolean =>
    group.length > 0 &&
    !group.some((message) => message.sessionMode || message.providerSwitch) &&
    Boolean(dependencies.canSteerDeferredTurn?.(recipientId));

  function report(error: unknown, recipientId: string, messageIds: readonly string[] = []): void {
    dependencies.onError(error, { recipientId, messageIds });
  }

  function changed(recipientId: string): void {
    for (const listener of changeListeners) listener(recipientId);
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

  async function announceWithdrawn(recipientId: string, id: string): Promise<void> {
    for (const listener of withdrawnListeners)
      try {
        await listener({ recipientId, id });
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
      softSteer?: boolean;
    },
  ): DispatchRequest {
    const { idleOnly, activeTurnBehavior, allowReplace = false, softSteer = false } = options;
    const messages = messagesOf(batch);
    const resolvedBehavior = softSteer
      ? "steer"
      : (activeTurnBehavior ??
        (messages.some((message) => message.urgency === "interrupt") ? "interrupt" : "steer"));
    return {
      recipientId,
      idleOnly,
      steerOnly: softSteer,
      admit() {
        if (messages.some(isWithdrawn) || stopped() || isProviderFailed(recipientId)) return false;
        for (const message of messages) message.state = "claimed";
        return true;
      },
      messageIds: idsOf(messages),
      prompt: formatBatch(batch),
      uploadedImages: uploadedImagesOf(batch),
      uploadedImagesByMessageId: uploadedImagesByMessageIdOf(batch),
      // Idle-only dispatch may steer only when a passive deferred turn still accepts it.
      activeTurnBehavior: resolvedBehavior,
      // Cooperative soft steers never replace or interrupt an active turn.
      replaceRunning: !softSteer && !idleOnly && (resolvedBehavior === "interrupt" || allowReplace),
      // Every message in a batch belongs to one compatible mode group.
      sessionMode: messages.findLast((message) => message.sessionMode)?.sessionMode,
      providerSwitch: messages[0]?.providerSwitch,
      clearPendingPermissions: softSteer
        ? false
        : messages.some((message) => message.clearPendingPermissions),
      unarchive: messages.some((message) => message.unarchive),
    };
  }

  function clearCap(inbox: Inbox): void {
    inbox.cancelCap?.();
    inbox.cancelCap = null;
  }

  function clearSoftSteerTimer(inbox: Inbox): void {
    inbox.cancelSoftSteerTimer?.();
    inbox.cancelSoftSteerTimer = null;
  }

  function clearRetryTimer(inbox: Inbox): void {
    inbox.cancelRetryTimer?.();
    inbox.cancelRetryTimer = null;
  }

  function scheduleDispatchRetry(recipientId: string, inbox: Inbox, delayMs: number): boolean {
    clearRetryTimer(inbox);
    if (closed || inbox.phase === "held" || inbox.restoring) return false;
    const boundedDelay = Math.max(0, Math.min(delayMs, MAX_TIMER_DELAY_MS));
    inbox.cancelRetryTimer = schedule(boundedDelay, () => {
      inbox.cancelRetryTimer = null;
      for (const message of inbox.messages) {
        message.retryCoolingDown = false;
      }
      attempt(recipientId);
    });
    return true;
  }

  function scheduleSoftSteer(recipientId: string, inbox: Inbox): void {
    clearSoftSteerTimer(inbox);
    if (closed || inbox.phase === "held" || inbox.restoring) return;
    if (!isRunning(recipientId)) return;
    let earliestDueAtMs: number | null = null;
    for (const message of inbox.messages) {
      if (!isQueued(message) || message.held) continue;
      if (message.providerSwitch || message.sessionMode !== undefined) break;
      const dueAtMs = softSteerDueAtMs(message);
      if (dueAtMs === null) continue;
      if (earliestDueAtMs === null || dueAtMs < earliestDueAtMs) {
        earliestDueAtMs = dueAtMs;
      }
    }
    if (earliestDueAtMs === null) return;
    const nowMs = currentTimeMs();
    const evaluated = recipientReadiness(recipientId, nowMs);
    let wakeAtMs = earliestDueAtMs;
    if (evaluated.readiness.steerBlockedReason !== null) {
      if (
        evaluated.readiness.steerBlockedReason === "nosteer_until" &&
        evaluated.nosteerExpiresAtMs !== null
      ) {
        wakeAtMs = Math.max(earliestDueAtMs, evaluated.nosteerExpiresAtMs);
      } else {
        return;
      }
    }
    const delayMs = wakeAtMs - nowMs;
    if (delayMs > 0) {
      inbox.cancelSoftSteerTimer = schedule(Math.min(delayMs, MAX_TIMER_DELAY_MS), () =>
        attempt(recipientId),
      );
    }
  }

  function retire(recipientId: string, inbox: Inbox): void {
    inbox.cancelTimer();
    clearCap(inbox);
    clearSoftSteerTimer(inbox);
    clearRetryTimer(inbox);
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
    else if (inbox.messages.every((entry) => entry.held)) {
      inbox.cancelTimer();
      clearCap(inbox);
      clearSoftSteerTimer(inbox);
      clearRetryTimer(inbox);
      inbox.phase = "held";
    }
    notifyIfFollowUpCleared(message.recipientId);
  }

  function claim(message: Admitted, disposition: PromptDispatchDisposition): void {
    if (isWithdrawn(message)) return;
    settle(message, "claimed");
    try {
      message.onDispatch?.(disposition);
    } catch (error) {
      report(error, message.recipientId, [message.id]);
    }
    message.resolve(disposition);
  }

  function fail(message: Admitted, error: unknown): void {
    if (isWithdrawn(message)) return;
    settle(message, "rejected");
    message.reject(error);
  }

  function withdrawFromInbox(
    message: Admitted,
    error = new DOMException("Agent message withdrawn", "AbortError"),
  ): void {
    settle(message, "withdrawn");
    message.reject(error);
  }

  async function withdrawArchived(
    recipientId: string,
    messages: Admitted[],
    error: ArchivedAgentMessageError,
  ): Promise<void> {
    const withdrawn = messages.filter((message) => !isWithdrawn(message));
    const ids = idsOf(withdrawn);
    if (!ids.length) return;
    const removed = write(store.remove(recipientId, ids), recipientId, ids);
    for (const message of withdrawn) withdrawFromInbox(message, error);
    await removed;
    for (const id of ids) await announceWithdrawn(recipientId, id);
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

  /** The provider admitted these, or already had them. */
  async function complete(
    recipientId: string,
    messages: Admitted[],
    disposition: PromptDispatchDisposition,
  ): Promise<void> {
    if (!messages.length) return;
    const ids = idsOf(messages);
    // The record goes only after the delivery is recorded elsewhere, so a retry finds one of them.
    const removed = write(
      recordDelivered(messages).then(() => store.remove(recipientId, ids)),
      recipientId,
      ids,
    );
    for (const message of messages) claim(message, disposition);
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
  async function discard(
    recipientId: string,
    messages: Admitted[],
    error: unknown,
    options: { reportError?: boolean } = {},
  ): Promise<void> {
    const ids = idsOf(messages);
    const removed = write(store.remove(recipientId, ids), recipientId, ids);
    for (const message of messages) fail(message, error);
    if (options.reportError !== false) report(error, recipientId, ids);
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
    if (isProviderFailed(recipientId)) return false;
    if (dependencies.hasPendingPermission?.(recipientId) || isCompacting(recipientId)) return false;
    const group = headGroup(inbox.messages);
    return group.length > 0 && !group.some((message) => message.retryCoolingDown);
  }

  function notifyIfFollowUpCleared(recipientId: string): void {
    if (!hasReadyFollowUp(recipientId)) {
      dependencies.onFollowUpCleared?.(recipientId);
    }
  }

  /** After an operation, a waiting queue keeps polling for the turn to end. */
  function rest(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || inbox.advancing || isProviderFailed(recipientId)) return;
    if (inbox.phase !== "held" && !inbox.restoring) {
      scheduleSoftSteer(recipientId, inbox);
    }
    if (inbox.phase !== "waiting") return;
    const nextGroup = headGroup(inbox.messages);
    if (nextGroup.some((message) => message.retryCoolingDown)) {
      // Backoff timer owns the next retry; avoid spinning a 2s poll while cooling down.
      return;
    }
    inbox.cancelTimer();
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId));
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

  async function handleDispatchFailure(
    recipientId: string,
    failedMessages: Admitted[],
    error: unknown,
    stopped: () => boolean,
  ): Promise<void> {
    await clearUrgency(recipientId, failedMessages);
    if (closed || stopped() || isProviderFailed(recipientId)) return;
    // Skip any message that was withdrawn while `clearUrgency` was in flight.
    const active = failedMessages.filter(isQueued);
    if (!active.length) {
      notifyIfFollowUpCleared(recipientId);
      return;
    }
    const retryDelays =
      dependencies.dispatchFailureRetryDelaysMs ?? DEFAULT_DISPATCH_FAILURE_RETRY_DELAYS_MS;
    const exhausted: Admitted[] = [];
    const retryable: Admitted[] = [];
    let nextDelayMs: number | null = null;
    let maxAttempts = 0;
    for (const message of active) {
      message.dispatchFailures += 1;
      if (message.dispatchFailures > retryDelays.length) {
        exhausted.push(message);
        maxAttempts = Math.max(maxAttempts, message.dispatchFailures);
      } else {
        retryable.push(message);
        const delayMs = retryDelays[message.dispatchFailures - 1]!;
        nextDelayMs = nextDelayMs === null ? delayMs : Math.max(nextDelayMs, delayMs);
      }
    }
    if (exhausted.length > 0) {
      await discard(recipientId, exhausted, error, { reportError: false });
      try {
        await dependencies.onDeliveryFailed?.({
          recipientId,
          messages: exhausted.map(({ id, source, text }) => ({ id, source, text })),
          error,
          attempts: maxAttempts,
        });
      } catch (notifyError) {
        report(notifyError, recipientId, idsOf(exhausted));
      }
    }
    if (closed || stopped()) return;
    const liveRetryable = retryable.filter(isQueued);
    const currentInbox = inboxes.get(recipientId);
    if (currentInbox && currentInbox.messages.some((entry) => isQueued(entry) && !entry.held)) {
      currentInbox.phase = "waiting";
      if (
        nextDelayMs !== null &&
        liveRetryable.length > 0 &&
        scheduleDispatchRetry(recipientId, currentInbox, nextDelayMs)
      ) {
        for (const message of liveRetryable) {
          message.retryCoolingDown = true;
        }
      }
    }
    notifyIfFollowUpCleared(recipientId);
  }

  /** Return `"retry"` to loop with remaining messages, or `"done"` once handled. */
  async function handleDispatchError(input: {
    error: unknown;
    recipientId: string;
    messages: Admitted[];
    request: DispatchRequest;
    softSteer?: boolean;
    stopped: () => boolean;
  }): Promise<"retry" | "done"> {
    const { error, recipientId, messages, request, softSteer = false, stopped } = input;
    if (error instanceof ArchivedAgentMessageError) {
      await withdrawArchived(recipientId, messages, error);
      return "done";
    }
    // A Stop reached the recipient before the provider admitted the prompt.
    if (stopped()) {
      await handBack(recipientId, messages);
      return "done";
    }
    if (isProviderFailed(recipientId)) {
      await handBack(recipientId, messages);
      await clearUrgency(recipientId, messages.filter(isQueued));
      return "done";
    }
    // A withdrawal invalidated this exact prompt, or a steer's turn ended first: try again.
    if (messages.some(isWithdrawn) || error instanceof AgentTurnChangedError) {
      await handBack(recipientId, messages);
      // Cooperative soft steers must re-evaluate readiness and strict FIFO order on the next step
      // instead of retrying directly after a turn change or turn end.
      if (softSteer && error instanceof AgentTurnChangedError) {
        return "done";
      }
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
      if (softSteer) {
        const retryAt = currentTimeMs() + SOFT_STEER_BUSY_RETRY_MS;
        for (const message of messages) message.softSteerRetryAfterMs = retryAt;
        return "done";
      }
      // A non-replacing steer that found a busy/non-steering turn drops its urgency so it
      // waits for turn end rather than spinning immediately.
      if (!request.idleOnly && !request.replaceRunning && request.activeTurnBehavior === "steer") {
        await clearUrgency(recipientId, messages);
      }
      return "done";
    }
    // Shutdown cut this dispatch off. The next start tries it again.
    if (closed) {
      await handBack(recipientId, messages);
      return "done";
    }
    // Transient timeouts, non-fatal RPC failures, and rejected turn starts:
    // never leave any queued prompt held while idle (zero manual up-arrow required).
    // Retry all failed messages (human and non-human) with bounded backoff, then report failure.
    await handBack(recipientId, messages);
    if (closed || stopped()) return "done";
    report(error, recipientId, request.messageIds);
    await handleDispatchFailure(recipientId, messages, error, stopped);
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
      softSteer?: boolean;
      onDispatched?: (ids: readonly string[]) => void;
    },
  ): Promise<void> {
    for (;;) {
      const prepared = await prepare(recipientId, batch);
      if (!prepared.length || stopped() || closed || isProviderFailed(recipientId)) return;
      const dispatching = await markDispatching(recipientId, prepared);
      if (!dispatching.length) return;
      const messages = messagesOf(dispatching);
      if (stopped() || closed || isProviderFailed(recipientId)) {
        return handBack(recipientId, messages);
      }
      if (messages.some(isWithdrawn)) {
        await handBack(recipientId, messages);
        continue;
      }
      const request = requestFor(recipientId, dispatching, stopped, options);
      try {
        for (const message of messages) message.beforeDispatch?.();
        const disposition = await dependencies.dispatch(request);
        await complete(recipientId, messages, disposition);
        options.onDispatched?.(idsOf(messages));
        return;
      } catch (error) {
        const outcome = await handleDispatchError({
          error,
          recipientId,
          messages,
          request,
          softSteer: options.softSteer,
          stopped,
        });
        if (outcome === "retry") continue;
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
    const due = (): boolean =>
      !closed && !stopped() && !isProviderFailed(recipientId) && stillDue();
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
        // An archived recipient can still have a live session while archive cleanup runs.
        // Leave this candidate for normal dispatch, where a human message can carry it.
        const archived =
          !request.unarchive && (await dependencies.recipientStatus?.(recipientId)) === "archived";
        const accepted =
          !archived &&
          (await tryRunOutOfBand(request, async () => {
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
          }));
        if (accepted) {
          await complete(recipientId, [message], "out_of_band");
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
   * (respecting provider switches, conflicting session modes and non-agent commands), and
   * later groups follow as turns end. False when nothing may go into the running turn.
   */
  async function release(
    recipientId: string,
    ahead: Admitted[],
    stopped: () => boolean,
    onDispatched?: (ids: readonly string[]) => void,
  ): Promise<boolean> {
    const last = ahead.findLastIndex(isUrgent);
    if (last < 0) return false;
    const prefix = ahead.slice(0, last + 1).filter((message) => isQueued(message) && !message.held);
    const [first] = prefix;
    if (!first) return false;
    // Only releasing the switch itself replaces the running turn with it.
    if (first.providerSwitch && !isUrgent(first)) return false;
    // Do not jump over a queued provider switch ahead of urgent items.
    const segment = first.providerSwitch ? prefix : beforeSwitch(prefix);
    const behavior: QueuedMessageUrgency = prefix.some((message) => message.urgency === "interrupt")
      ? "interrupt"
      : "steer";
    const sweepsHumanQueued = prefix.some(isDirectUrgent);
    const replaceActiveTurn = behavior === "interrupt" || sweepsHumanQueued;
    const running = isRunning(recipientId);
    // While a turn is running, agent steers and interrupts leave human-queued items untouched.
    // Once idle, release in strict FIFO order so agent steers never overtake waiting human items.
    const released =
      sweepsHumanQueued || !running
        ? segment
        : segment.filter((message) => !isHumanQueued(message));
    const [head] = released;
    if (!head) return false;
    const now = head.providerSwitch ? [head] : (modeGroups(released)[0] ?? []);
    // A non-steering provider keeps agent/finish steer messages queued until turn end rather
    // than interrupting it. Human promotions ("Send now") and interrupts still replace it.
    if (running && behavior === "steer" && !replaceActiveTurn && !canSteer(recipientId)) {
      await clearUrgency(recipientId, released);
      return false;
    }
    // The rest follows when the turn these start ends. Persist the downgrade before dispatching
    // so a daemon restart while the first group runs does not revive consumed urgency.
    const nowIds = new Set(idsOf(now));
    const deferred = prefix.filter((message) => isUrgent(message) && !nowIds.has(message.id));
    await clearUrgency(recipientId, deferred);
    await deliver(recipientId, now, stopped, {
      idleOnly: !replaceActiveTurn && isHumanQueued(head),
      activeTurnBehavior: behavior,
      allowReplace: replaceActiveTurn,
      onDispatched,
    });
    return true;
  }

  /**
   * Move the queue forward: a steer or an interrupt takes it now. A closed window releases
   * when the recipient is idle or can accept a guarded steer into a passive deferred turn.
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
    if (stopped() || isProviderFailed(recipientId)) return;
    const urgent = ahead.filter(isUrgent);
    if (urgent.length && !isCompacting(recipientId)) {
      // A command the provider runs beside the turn replaces nothing, so it takes nothing along.
      await offerOutOfBand(recipientId, beforeSwitch(urgent), stopped, () => true, onDispatched);
      if (await release(recipientId, ahead, stopped, onDispatched)) return;
    }
    if (inbox.phase !== "held" && !inbox.restoring && isRunning(recipientId)) {
      const aged = collectAgedSoftSteerBatch(recipientId, ahead, currentTimeMs());
      if (aged.length) {
        await deliver(recipientId, aged, stopped, {
          idleOnly: false,
          activeTurnBehavior: "steer",
          allowReplace: false,
          softSteer: true,
          onDispatched,
        });
        return;
      }
    }
    const waiting = (): boolean => inbox.phase === "waiting" && !inbox.restoring;
    if (!waiting()) return;
    const running = (): boolean => waiting() && isRunning(recipientId);
    if (running())
      await offerOutOfBand(recipientId, beforeSwitch(ahead), stopped, running, onDispatched);
    const group = headGroup(ahead);
    if (group.some((message) => message.retryCoolingDown)) return;
    if (
      waiting() &&
      (!isBusy(recipientId) || (!isCompacting(recipientId) && canSteerDeferred(recipientId, group)))
    )
      await deliver(recipientId, group, stopped, { idleOnly: true, onDispatched });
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

  function hasSteerableUrgent(recipientId: string, messages: Admitted[]): boolean {
    return (
      !isCompacting(recipientId) &&
      messages.some(
        (message) =>
          canInterruptOrDirectSteer(message) || (isUrgent(message) && canSteer(recipientId)),
      )
    );
  }

  function hasOfferableOutOfBand(recipientId: string, messages: Admitted[]): boolean {
    return (
      isRunning(recipientId) &&
      !isCompacting(recipientId) &&
      Boolean(dependencies.tryRunOutOfBand) &&
      messages.some(isOfferable)
    );
  }

  function canActWhileBusy(recipientId: string, inbox: Inbox, group: Admitted[]): boolean {
    if (isCompacting(recipientId)) return false;
    if (hasOfferableOutOfBand(recipientId, inbox.messages)) return true;
    if (hasSteerableUrgent(recipientId, inbox.messages)) return true;
    if (canSteerDeferred(recipientId, group)) return true;
    return (
      isRunning(recipientId) &&
      collectAgedSoftSteerBatch(recipientId, inbox.messages, currentTimeMs()).length > 0
    );
  }

  /** The quiet window closed, a retry came due, or the recipient settled. */
  function attempt(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || inbox.phase === "held" || inbox.restoring) return;
    if (inbox.messages.every((message) => message.held)) {
      inbox.cancelTimer();
      clearCap(inbox);
      clearSoftSteerTimer(inbox);
      inbox.phase = "held";
      return;
    }
    inbox.cancelTimer();
    clearCap(inbox);
    clearSoftSteerTimer(inbox);
    inbox.phase = "waiting";
    if (isProviderFailed(recipientId)) return;
    const group = headGroup(inbox.messages);
    if (
      group.some((message) => message.retryCoolingDown) &&
      !hasSteerableUrgent(recipientId, inbox.messages) &&
      !hasOfferableOutOfBand(recipientId, inbox.messages)
    ) {
      return;
    }
    if (!isBusy(recipientId)) {
      for (const message of inbox.messages) message.softSteerRetryAfterMs = null;
      nudge(recipientId, inbox);
      return;
    }
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId));
    if (!canActWhileBusy(recipientId, inbox, group)) {
      scheduleSoftSteer(recipientId, inbox);
      return;
    }
    nudge(recipientId, inbox);
  }

  function emptyInbox(): Inbox {
    return {
      messages: [],
      phase: "waiting",
      restoring: false,
      cancelTimer: () => {},
      cancelCap: null,
      cancelSoftSteerTimer: null,
      cancelRetryTimer: null,
      advancing: false,
      stops: 0,
    };
  }

  function reopenHeldForAdmission(inbox: Inbox, item: Admitted): void {
    if (!item.source) {
      if (inbox.messages.some((entry) => entry !== item && entry.held)) {
        for (const entry of inbox.messages) entry.held = false;
        void write(store.clearHeld(item.recipientId), item.recipientId);
      }
    } else if (
      inbox.messages.some((entry) => entry !== item && entry.held && entry.source !== null)
    ) {
      for (const entry of inbox.messages) {
        if (entry.source !== null) entry.held = false;
      }
      void write(store.clearHeld(item.recipientId, { nonHumanOnly: true }), item.recipientId);
    }
  }

  function admit(item: Admitted, insertBeforeId?: string): void {
    const inbox = inboxes.get(item.recipientId) ?? emptyInbox();
    inboxes.set(item.recipientId, inbox);
    const insertIndex = insertBeforeId
      ? inbox.messages.findIndex((entry) => entry.id === insertBeforeId)
      : -1;
    if (insertIndex >= 0) inbox.messages.splice(insertIndex, 0, item);
    else inbox.messages.push(item);
    inbox.cancelTimer();
    reopenHeldForAdmission(inbox, item);
    const batchesInQuietWindow =
      item.source?.kind === "agent-notification" && item.urgency !== "interrupt";
    if (item.urgency && !batchesInQuietWindow) {
      // A steer or an interrupt closes the window and releases at once without waiting for the
      // quiet spell; reserving its place now stops a later prompt from overtaking it.
      // While compacting, wait for compaction to finish without calling dispatch or burning retries.
      clearCap(inbox);
      clearSoftSteerTimer(inbox);
      inbox.phase = "waiting";
      if (isCompacting(item.recipientId)) {
        inbox.cancelTimer = schedule(QUIET_MS, () => attempt(item.recipientId));
      } else {
        lineUp(item.recipientId, inbox);
      }
      return;
    }
    if (!item.source) {
      // A non-agent queued message skips the coalescing quiet window: it starts a turn now if the
      // recipient is idle, or waits for the running turn to end.
      clearCap(inbox);
      inbox.phase = "waiting";
      attempt(item.recipientId);
      return;
    }
    if (
      !hasRemoteSourceServerId(item.source) &&
      softSteerDueAtMs(item) !== null &&
      item.maxQueueWaitMs === 0
    ) {
      // Class 0 immediate cooperative soft steer is local-only and skips the 2s quiet window:
      // it steers now when eligible, runs now when idle, or waits while a safety gate holds.
      clearCap(inbox);
      inbox.phase = "waiting";
      attempt(item.recipientId);
      return;
    }
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(item.recipientId));
    scheduleSoftSteer(item.recipientId, inbox);
    const hasWaitingHuman =
      inbox.phase === "waiting" &&
      inbox.messages.some((entry) => isQueued(entry) && !entry.held && entry.source === null);
    if (inbox.phase === "collecting" || (hasWaitingHuman && inbox.cancelCap)) return;
    // Keep `waiting` intact when a human prompt is waiting so turn end drains immediately, while
    // still capping continuous finish reports at MAX_COLLECTING_MS.
    if (!hasWaitingHuman) inbox.phase = "collecting";
    inbox.cancelCap = schedule(MAX_COLLECTING_MS, () => attempt(item.recipientId));
  }

  function createAdmitted(
    content: QueuedContent,
    state: Pick<Admitted, "urgency" | "held">,
    receipt: Pick<AgentMessageReceipt, "activeTurnBehavior" | "guidance">,
    enqueuedAtMs = Date.parse(content.enqueuedAt),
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
      enqueuedAtMs,
      receipt: { status: "queued", messageId: content.id, ...receipt, dispatched },
      resolve,
      reject,
      state: "queued",
      promoted: false,
      outOfBandDeclined: false,
      softSteerRetryAfterMs: null,
      dispatchFailures: 0,
      retryCoolingDown: false,
      saved: Promise.resolve(),
      persisted: false,
    };
  }

  function receiptFor(
    recipientId: string,
    activeTurnBehavior: AgentMessageBehavior,
    source: AgentPromptSource | null,
  ): Pick<AgentMessageReceipt, "activeTurnBehavior" | "guidance"> {
    return {
      activeTurnBehavior,
      guidance: describeAgentMessage({
        activeTurnBehavior,
        running: isBusy(recipientId),
        canSteer: canSteer(recipientId),
        immediateWhenIdle: !source,
      }),
    };
  }

  /** The store is called before this first yields (unless attachments are resolved lazily). */
  async function save(
    item: Admitted,
    insertBeforeId?: string,
    resolveAttachments?: () => Promise<AgentAttachment[]>,
  ): Promise<void> {
    const { recipientId, id } = item;
    try {
      if (resolveAttachments) {
        item.attachments = [...(await resolveAttachments())];
        // A Stop, withdrawal, or archive during lazy attachment saving may have mutated or removed item.
        if (isWithdrawn(item) || item.state === "rejected") return;
      }
      if (!item.text.trim() && !item.attachments.length) {
        throw new Error("Agent message is empty");
      }
      const inboxMessages = inboxes.get(recipientId)?.messages;
      const itemIndex = inboxMessages ? inboxMessages.indexOf(item) : -1;
      const nextPersistedId =
        itemIndex >= 0
          ? inboxMessages?.slice(itemIndex + 1).find((entry) => entry.persisted)?.id
          : undefined;
      const storeInsertBeforeId = nextPersistedId ?? insertBeforeId;
      const result = await store.enqueue({
        recipientId,
        id,
        enqueuedAt: item.enqueuedAt,
        text: item.text,
        attachments: item.attachments,
        source: item.source,
        sessionMode: item.sessionMode,
        providerSwitch: item.providerSwitch,
        deliveryClass: item.deliveryClass,
        maxQueueWaitMs: item.maxQueueWaitMs,
        originTransport: item.originTransport,
        unarchive: item.unarchive,
        clearPendingPermissions: item.clearPendingPermissions,
        fingerprint: item.fingerprint,
        urgency: item.urgency,
        held: item.held,
        ...(storeInsertBeforeId ? { insertBeforeId: storeInsertBeforeId } : {}),
      });
      if (result.status === "conflict") throw new Error("agent_request_key_conflict");
      if (result.status === "full")
        throw new Error(`Agent ${recipientId} already has ${result.limit} queued messages`);
      item.persisted = true;
      // A dispatch the store never saw removed already reached the recipient.
      if (result.status === "duplicate" && result.record.state === "dispatching")
        claim(item, "turn_started");
      changed(recipientId);
    } catch (error) {
      fail(item, error);
      throw error;
    }
  }

  function prepareDirectPrompt(direct: DirectPrompt): JoinedPrompt {
    const own = prepareAgentMessage(direct.prompt, direct.source, direct.messageId);
    return {
      prompt: own.prompt,
      uploadedImages: direct.uploadedImages ?? [],
      messageId: own.messageId,
      sessionMode: direct.sessionMode,
      unarchive: direct.unarchive !== false,
    };
  }

  /**
   * Pause queued urgency when Stop halts the active turn, without holding any message.
   * Stop halts only the current turn: every queued item (human, peer, system, script)
   * clears urgency/cooldown and drains automatically once the recipient is idle.
   */
  function pauseAfterStop(recipientId: string, inbox: Inbox): void {
    inbox.cancelTimer();
    clearCap(inbox);
    clearSoftSteerTimer(inbox);
    clearRetryTimer(inbox);
    inbox.stops++;
    const urgentIds: string[] = [];
    let hadHeld = false;
    for (const message of inbox.messages) {
      if (message.urgency !== null) urgentIds.push(message.id);
      if (message.held) hadHeld = true;
      message.urgency = null;
      message.promoted = false;
      message.held = false;
      message.retryCoolingDown = false;
    }
    inbox.phase = "waiting";
    if (urgentIds.length > 0) {
      void write(store.clearUrgency(recipientId, urgentIds), recipientId, urgentIds);
    }
    if (hadHeld) {
      void write(store.clearHeld(recipientId), recipientId);
    }
    if (!closed && !inbox.restoring && inbox.messages.length > 0) {
      inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId));
    }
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

  /** Without an unheld message left in the queue, pause in the held phase. */
  function holdIfNothingReopensIt(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (inbox && inbox.messages.length > 0 && inbox.messages.every((message) => message.held)) {
      inbox.cancelTimer();
      clearCap(inbox);
      clearSoftSteerTimer(inbox);
      clearRetryTimer(inbox);
      inbox.phase = "held";
    }
  }

  async function readRecoveryHistory(
    recipientId: string,
    interrupted: readonly { id: string }[],
  ): Promise<readonly AgentTimelineItem[] | null> {
    try {
      return (await dependencies.readHistory?.(recipientId)) ?? null;
    } catch (error) {
      report(
        error,
        recipientId,
        interrupted.map(({ id }) => id),
      );
      return null;
    }
  }

  async function withdrawSaved(
    recipientId: string,
    records: PersistedQueuedMessage[],
  ): Promise<void> {
    if (!records.length) return;
    const ids = records.map(({ id }) => id);
    await store.remove(recipientId, ids);
    for (const id of ids) await announceWithdrawn(recipientId, id);
  }

  /** Recover receipts without putting archived messages back into the active queue. */
  async function reconcileArchived(
    recipientId: string,
    interrupted: PersistedQueuedMessage[],
  ): Promise<void> {
    if (!interrupted.length) return;
    const history = await readRecoveryHistory(recipientId, interrupted);
    // Keep dispatch evidence in SQLite until recovery can read the archived history.
    if (history === null) return;
    const submitted = findSubmitted(history, interrupted);
    const delivered = interrupted.filter(({ id }) => submitted.has(id));
    const recordedIds: string[] = [];
    // A receipt write can fail independently of SQLite. Leave that row for the next startup.
    for (const record of delivered) {
      try {
        await dependencies.onDelivered?.(record);
        recordedIds.push(record.id);
      } catch (error) {
        report(error, recipientId, [record.id]);
      }
    }
    if (recordedIds.length) await store.remove(recipientId, recordedIds);
    await withdrawSaved(
      recipientId,
      interrupted.filter(({ id }) => !submitted.has(id)),
    );
  }

  /** Settle the dispatches a crash or shutdown interrupted, from what the history shows. */
  async function reconcile(recipientId: string, interrupted: Admitted[]): Promise<void> {
    const history = await readRecoveryHistory(recipientId, interrupted);
    const queued = interrupted.filter(isQueued);
    const submitted = findSubmitted(history ?? [], queued);
    await complete(
      recipientId,
      queued.filter((message) => submitted.has(message.id)),
      "turn_started",
    );
    await handBack(
      recipientId,
      queued.filter((message) => !submitted.has(message.id)),
    );
  }

  /** The recipient's restart resume is over, so its restored queue may move. */
  function releaseRestored(recipientId: string, inbox: Inbox): void {
    inbox.restoring = false;
    for (const message of inbox.messages) {
      message.retryCoolingDown = false;
    }
    if (closed || inboxes.get(recipientId) !== inbox) return;
    if (inbox.messages.some(isUrgent)) lineUp(recipientId, inbox);
    else attempt(recipientId);
    scheduleSoftSteer(recipientId, inbox);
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
    const hadPersistedHeld = saved.some((record) => record.held);
    const restored = saved.map(
      ({ seq: _seq, state: _state, dispatchAttemptedAt: _at, ...record }) => {
        const item = createAdmitted(
          record,
          { urgency: record.urgency, held: false },
          receiptFor(recipientId, record.urgency ?? "queue", record.source),
        );
        item.persisted = true;
        return item;
      },
    );
    const inbox = existing ?? emptyInbox();
    inbox.messages.unshift(...restored);
    inbox.restoring = true;
    inboxes.set(recipientId, inbox);
    if (hadPersistedHeld) {
      void write(store.clearHeld(recipientId), recipientId);
    }
    const interrupted = restored.filter((_, index) => saved[index]!.state === "dispatching");
    if (interrupted.length) run(recipientId, () => reconcile(recipientId, interrupted));
    void Promise.resolve(waitForResume?.(recipientId))
      .catch((error) => report(error, recipientId))
      .then(() => releaseRestored(recipientId, inbox));
  }

  const unsubscribe = dependencies.subscribe?.((recipientId) => {
    const inbox = inboxes.get(recipientId);
    if (!inbox || inbox.phase === "held" || inbox.restoring) return;
    if (isProviderFailed(recipientId)) {
      attempt(recipientId);
      notifyIfFollowUpCleared(recipientId);
      return;
    }
    if (isCompacting(recipientId)) return;
    if (inbox.phase === "waiting" && !isRunning(recipientId)) {
      attempt(recipientId);
      return;
    }
    if (isRunning(recipientId)) {
      const hasWaitingUrgent = inbox.phase === "waiting" && inbox.messages.some(isUrgent);
      const canSteerDeferredNow =
        inbox.phase === "waiting" && canSteerDeferred(recipientId, headGroup(inbox.messages));
      if (
        hasWaitingUrgent ||
        canSteerDeferredNow ||
        collectAgedSoftSteerBatch(recipientId, inbox.messages, currentTimeMs()).length > 0
      ) {
        attempt(recipientId);
      } else {
        scheduleSoftSteer(recipientId, inbox);
      }
    }
  });
  const unsubscribeStop = dependencies.onStop?.((recipientId) => {
    const inbox = inboxes.get(recipientId);
    if (inbox) pauseAfterStop(recipientId, inbox);
  });

  async function drain(): Promise<void> {
    const saves = Array.from(inboxes.values()).flatMap((inbox) =>
      inbox.messages.map((message) => message.saved),
    );
    await Promise.allSettled([...saves, ...releasing.values()]);
    await Promise.all(writes);
  }

  function hasSoftSteerPolicy(message: Message): boolean {
    return (
      message.deliveryClass !== undefined ||
      message.maxQueueWaitMs !== undefined ||
      message.originTransport !== undefined
    );
  }

  function resolveEnqueueBehavior(message: Message): AgentMessageBehavior {
    if (isProviderFailed(message.recipientId)) return "queue";
    const requestedBehavior = message.activeTurnBehavior ?? "queue";
    if (requestedBehavior !== "steer") return requestedBehavior;
    // Any message carrying soft-steer policy metadata routes through the cooperative
    // tool-boundary scheduler so it always re-checks live gates at dispatch time, never
    // sweeps Class 3/non-local items, and never sets replaceRunning/clearPendingPermissions.
    if (hasSoftSteerPolicy(message)) {
      return "queue";
    }
    if (isRunning(message.recipientId) && !canSteer(message.recipientId)) {
      return "queue";
    }
    return requestedBehavior;
  }

  function buildSoftSteerMetadata(
    message: Message,
    source: AgentPromptSource | null,
  ): Pick<QueuedContent, "deliveryClass" | "maxQueueWaitMs" | "originTransport"> {
    const senderIsExternalReview =
      source?.kind === "agent-message" &&
      !source.serverId &&
      isExternalReviewLabels(dependencies.getAgentLabels?.(source.agentId));
    const resolvedMaxQueueWaitMs = senderIsExternalReview
      ? null
      : resolveMaxQueueWaitMs({
          deliveryClass: message.deliveryClass,
          maxQueueWaitMs: message.maxQueueWaitMs,
          hasRemoteServerId: hasRemoteSourceServerId(source),
        });
    const metadata: Pick<QueuedContent, "deliveryClass" | "maxQueueWaitMs" | "originTransport"> =
      {};
    if (message.deliveryClass !== undefined) metadata.deliveryClass = message.deliveryClass;
    if (resolvedMaxQueueWaitMs !== undefined) metadata.maxQueueWaitMs = resolvedMaxQueueWaitMs;
    if (message.originTransport !== undefined) metadata.originTransport = message.originTransport;
    return metadata;
  }

  async function enqueueMessage(
    message: Message,
    options: {
      insertBeforeId?: string;
      resolveAttachments?: () => Promise<AgentAttachment[]>;
    } = {},
  ): Promise<AgentMessageReceipt> {
    if (closed) throw new Error("Agent message delivery is closed");
    const { recipientId, fingerprint } = message;
    const { insertBeforeId, resolveAttachments } = options;
    const attachments = [...(message.attachments ?? [])];
    if (!message.text.trim() && !attachments.length && !resolveAttachments) {
      throw new Error("Agent message is empty");
    }
    const id = message.messageId ?? randomUUID();
    const queued = inboxes.get(recipientId)?.messages.find((entry) => entry.id === id);
    if (queued) {
      if (
        queued.fingerprint !== fingerprint &&
        (!message.legacyFingerprint || queued.fingerprint !== message.legacyFingerprint)
      ) {
        throw new Error("agent_request_key_conflict");
      }
      await queued.saved;
      return queued.receipt;
    }
    const source = message.source ?? null;
    const activeTurnBehavior = resolveEnqueueBehavior(message);
    const softSteerMetadata = buildSoftSteerMetadata(message, source);
    const enqueuedAtMs = currentTimeMs();
    const item = createAdmitted(
      {
        recipientId,
        id,
        enqueuedAt: new Date(enqueuedAtMs).toISOString(),
        text: message.text,
        attachments,
        source,
        sessionMode: message.sessionMode,
        providerSwitch: message.providerSwitch,
        ...softSteerMetadata,
        unarchive: message.unarchive !== false,
        clearPendingPermissions: message.clearPendingPermissions === true,
        fingerprint,
      },
      { urgency: activeTurnBehavior === "queue" ? null : activeTurnBehavior, held: false },
      receiptFor(recipientId, activeTurnBehavior, source),
      enqueuedAtMs,
    );
    item.beforeDispatch = message.beforeDispatch;
    item.onDispatch = message.onDispatch;
    // Admit into memory first so a lazy attachment resolver still preserves exact queue order.
    if (item.state === "queued") admit(item, insertBeforeId);
    item.saved = save(item, insertBeforeId, resolveAttachments);
    item.saved.catch(() => undefined);
    await item.saved;
    announceEnqueued(recipientId, id, source);
    return item.receipt;
  }

  function enqueueDirect(input: {
    direct: DirectPrompt;
    insertBeforeId?: string;
  }): Promise<AgentMessageReceipt> {
    const { direct, insertBeforeId } = input;
    const { text, attachments } = directQueueContent(direct);
    return enqueueMessage(
      {
        recipientId: direct.recipientId,
        messageId: direct.messageId,
        source: direct.source,
        text,
        attachments,
        sessionMode: direct.sessionMode,
        providerSwitch: direct.providerSwitch,
        unarchive: direct.unarchive,
        clearPendingPermissions: direct.clearPendingPermissions,
        activeTurnBehavior: direct.activeTurnBehavior ?? "interrupt",
        fingerprint: direct.fingerprint,
        onDispatch: direct.onDispatch,
      },
      { insertBeforeId, resolveAttachments: direct.resolveAttachments },
    );
  }

  return {
    async start({ waitForResume } = {}) {
      const queues = new Map<string, PersistedQueuedMessage[]>();
      for (const record of await store.listAll()) {
        const queue = queues.get(record.recipientId) ?? [];
        // Older daemons saved peer prompts with the default restore policy.
        queue.push(
          record.source?.kind === "agent-message" ? { ...record, unarchive: false } : record,
        );
        queues.set(record.recipientId, queue);
      }
      for (const [recipientId, records] of queues) {
        const status = (await dependencies.recipientStatus?.(recipientId)) ?? "active";
        const purged = records.filter(
          (record) => status === "deleted" || (status === "archived" && !record.unarchive),
        );
        const archivedDispatching =
          status === "archived" ? purged.filter(({ state }) => state === "dispatching") : [];
        await withdrawSaved(
          recipientId,
          purged.filter((record) => !archivedDispatching.includes(record)),
        );
        await reconcileArchived(recipientId, archivedDispatching);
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
    async sendDirect<Result extends PromptDispatchResult>(
      direct: DirectPrompt,
      send: (joined: JoinedPrompt) => Promise<Result>,
    ): Promise<DirectSendResult<Result>> {
      const { recipientId } = direct;
      // A retried direct send whose earlier attempt was queued must return that queued entry
      // rather than duplicating or interrupting the turn ahead of it.
      if (direct.messageId) {
        const existing = inboxes
          .get(recipientId)
          ?.messages.find((entry) => entry.id === direct.messageId);
        if (existing) {
          if (existing.fingerprint !== direct.fingerprint)
            throw new Error("agent_request_key_conflict");
          await existing.saved;
          return { disposition: "queued", receipt: existing.receipt };
        }
      }

      const stopsBefore = inboxes.get(recipientId)?.stops ?? 0;
      const stopped = () => (inboxes.get(recipientId)?.stops ?? 0) !== stopsBefore;
      const hasHeldMessages = (): boolean =>
        Boolean(inboxes.get(recipientId)?.messages.some((message) => message.held));
      const queuedBehindCurrentProvider = (): { insertBeforeId: string | undefined } | null => {
        if (closed || !direct.providerSwitch) return null;
        const current = [...(inboxes.get(recipientId)?.messages ?? [])];
        const ahead = beforeSwitch(current);
        return ahead.some(isQueued) ? { insertBeforeId: current[ahead.length]?.id } : null;
      };

      // A direct provider switch must not move queued messages meant for the current provider
      // onto the target provider, so queue it right after them and release them first.
      const boundary = queuedBehindCurrentProvider();
      if (boundary) {
        const receipt = await enqueueDirect({ direct, insertBeforeId: boundary.insertBeforeId });
        return { disposition: "queued", receipt };
      }

      return new Promise<DirectSendResult<Result>>((resolve, reject) => {
        run(recipientId, async () => {
          let result: Result;
          try {
            const deferredBoundary = queuedBehindCurrentProvider();
            if (deferredBoundary) {
              const receipt = await enqueueDirect({
                direct,
                insertBeforeId: deferredBoundary.insertBeforeId,
              });
              resolve({ disposition: "queued", receipt });
              return;
            }
            result = await send(prepareDirectPrompt(direct));
          } catch (error) {
            reject(error);
            return;
          }
          resolve(result);
          const mayReopenHeld = !direct.resumesTurn && !direct.source && !isCommand(direct.prompt);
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
    async list(recipientId) {
      const items = await store.listByRecipient(recipientId);
      return { held: isHeld(recipientId), items };
    },
    dispatchOf(recipientId, messageId) {
      return inboxes.get(recipientId)?.messages.find((message) => message.id === messageId)?.receipt
        .dispatched;
    },
    async withdraw(recipientId, messageId) {
      const result = await store.withdraw(recipientId, messageId);
      const message = inboxes.get(recipientId)?.messages.find((entry) => entry.id === messageId);
      if (result.status === "withdrawn") {
        if (message) withdrawFromInbox(message);
        holdIfNothingReopensIt(recipientId);
        changed(recipientId);
        await announceWithdrawn(recipientId, messageId);
      }
      // The provider admitted it and the store already let it go.
      if (result.status === "not_found" && message?.state === "claimed")
        return { status: "already_dispatching" };
      return result;
    },
    async promote(recipientId, messageId, urgency) {
      if (closed) throw new Error("Agent message delivery is closed");
      if (isProviderFailed(recipientId)) {
        throw new Error("The agent must recover before sending queued messages");
      }
      const before = inboxes.get(recipientId);
      const stopped = before ? watchForStop(before) : () => false;
      const result = await store.promote(recipientId, messageId, urgency);
      if (result.status !== "promoted") return { status: result.status };
      const inbox = inboxes.get(recipientId);
      // A Stop that arrived during the write cancels the promoted urgency in the store too.
      if (!inbox || stopped()) {
        const promotedIds = result.promoted.map((record) => record.id);
        if (promotedIds.length > 0) {
          void write(store.clearUrgency(recipientId, promotedIds), recipientId, promotedIds);
        } else {
          changed(recipientId);
        }
        return { status: "promoted", dispatched: Promise.resolve([]) };
      }
      const promoted = new Set(result.promoted.map((record) => record.id));
      for (const message of inbox.messages) {
        if (!promoted.has(message.id)) continue;
        message.urgency = urgency;
        message.held = false;
        message.promoted = true;
        message.retryCoolingDown = false;
      }
      inbox.cancelTimer();
      clearCap(inbox);
      if (!inbox.messages.some((message) => message.retryCoolingDown)) {
        clearRetryTimer(inbox);
      }
      inbox.phase = "waiting";
      let resolveDispatched!: (ids: readonly string[]) => void;
      const dispatched = new Promise<readonly string[]>((resolve) => {
        resolveDispatched = resolve;
      });
      const dispatchedIds: string[] = [];
      lineUp(recipientId, inbox, {
        onDispatched: (ids) => {
          dispatchedIds.push(...ids);
        },
        onDone: () => {
          if (dispatchedIds.length === 0) {
            changed(recipientId);
          }
          resolveDispatched(dispatchedIds);
        },
      });
      return { status: "promoted", dispatched };
    },
    async clearRecipient(recipientId) {
      // A copy: withdrawing takes the message out of the inbox.
      for (const message of inboxes.get(recipientId)?.messages.slice() ?? [])
        withdrawFromInbox(message);
      const removed = await store.clearRecipient(recipientId);
      if (!removed.length) return;
      changed(recipientId);
      for (const record of removed) await announceWithdrawn(recipientId, record.id);
    },
    withdrawPending(recipientId, matches) {
      const withdrawn = (inboxes.get(recipientId)?.messages ?? []).filter(
        (message) => isQueued(message) && message.source !== null && matches(message.source),
      );
      if (!withdrawn.length) return 0;
      for (const message of withdrawn) withdrawFromInbox(message);
      const ids = idsOf(withdrawn);
      void write(store.remove(recipientId, ids), recipientId, ids);
      for (const id of ids) void announceWithdrawn(recipientId, id);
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
      const active = inbox.messages.filter((message) => !message.held);
      if (!active.length) return false;
      if (options?.includeNotifications === false) {
        return active.some((message) => message.source?.kind !== "agent-notification");
      }
      return true;
    },
    hasReadyFollowUp,
    notifyTurnEnded(recipientId) {
      const inbox = inboxes.get(recipientId);
      if (closed || !inbox || inbox.phase !== "waiting" || inbox.restoring) return;
      if (!isBusy(recipientId)) attempt(recipientId);
    },
    async waitForDispatch(recipientId, signal) {
      signal.throwIfAborted();
      const waiting = Array.from(
        (inboxes.get(recipientId)?.messages ?? []).filter((message) => !message.held),
        (message) =>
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
          if (
            dependencies.hasPendingPermission?.(recipientId) ||
            isHeld(recipientId) ||
            isProviderFailed(recipientId)
          ) {
            resolve();
          }
        };
        unsubscribeCheckpoint = dependencies.subscribe?.(check);
        // Re-check checkpoint readiness on any queue change (e.g. pending permissions).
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
      for (const [recipientId, inbox] of inboxes) {
        inbox.cancelTimer();
        clearCap(inbox);
        clearSoftSteerTimer(inbox);
        clearRetryTimer(inbox);
        dependencies.onFollowUpCleared?.(recipientId);
      }
      closing = drain();
      return closing;
    },
  };
}
