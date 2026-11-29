import {
  AgentTurnBusyError,
  AgentTurnChangedError,
  type PromptDispatchDisposition,
  type PromptDispatchResult,
} from "../agent-prompt.js";
import { AgentNotFoundError } from "../agent-loading.js";
import { randomUUID } from "node:crypto";
import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import type { AgentPromptInput, AgentPromptContentBlock } from "../agent-sdk-types.js";
import { envelopeMessage, prepareAgentMessage, type AgentPromptSource } from "./envelope.js";
import { describeAgentMessage, type AgentMessageBehavior } from "./guidance.js";
import {
  pendingMessageBytes,
  type PendingAgentMessage,
  type PendingAgentMessageInput,
  type PendingInboxStore,
} from "./pending-inbox-store.js";

/** A message's quiet window closes this long after the latest arrival. */
const QUIET_MS = 2000;
/** Steady arrivals cannot keep a quiet window open longer than this. */
const MAX_COLLECTING_MS = 10_000;
/** A restored message the recipient could not be given is tried this many times per daemon run. */
export const MAX_REPLAY_ATTEMPTS = 6;
/** The first wait between replay attempts. It doubles each time. */
export const REPLAY_RETRY_MS = 5000;
/** The longest wait between writes of a snapshot that is behind the live queue. */
const MAX_PERSIST_RETRY_MS = 60_000;

interface Message {
  recipientId: string;
  messageId?: string;
  source?: AgentPromptSource;
  prompt: AgentPromptInput;
  uploadedImages?: readonly UploadedImage[];
  sessionMode?: string;
  unarchive?: boolean;
  clearPendingPermissions?: boolean;
  /** Absent: queue. */
  activeTurnBehavior?: AgentMessageBehavior;
  /** Completed when this message is delivered after a restart. */
  receiptKey?: string;
  /**
   * A producer's identity for what this message reports. While a message holding one of these keys
   * is pending, another is not admitted: the caller gets the pending message's receipt.
   */
  dedupeKeys?: readonly string[];
  beforeDispatch?: () => void;
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
}
interface Receipt {
  status: "queued";
  messageId: string;
  activeTurnBehavior: AgentMessageBehavior;
  /** What happens to the message, and how the sender can change it. */
  guidance: string;
  dispatched: Promise<PromptDispatchDisposition>;
}
interface Admitted extends Message {
  admittedAt: string;
  /** claimed: a dispatch has it. It leaves the queue when the provider admits the prompt. */
  state: "queued" | "claimed" | "withdrawn" | "rejected";
  /** A steer or interrupt that was not released yet. After a Stop it waits like any other message. */
  urgency: "steer" | "interrupt" | null;
  /** A Stop found it in the queue. It waits for a prompt admitted after that Stop. */
  held: boolean;
  outOfBandDeclined: boolean;
  /** Loaded from disk: its sender is gone, so a failure to reach the recipient is retried. */
  restored: boolean;
  replayAttempts: number;
  /** Set from the handoff to a provider until the provider is known not to have the message. */
  dispatching: { dispatchId: string; dispatchedAt: string } | null;
  /** Serialized size, counted against the durable inbox budgets. */
  bytes: number;
  receipt: Receipt;
  resolve(disposition: PromptDispatchDisposition): void;
  reject(error: unknown): void;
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
  /** The quiet window while collecting, the busy retry while waiting. */
  cancelTimer(): void;
  cancelCap(): void;
  /** A polling queue step is already in line behind the recipient's current operation. */
  advancing: boolean;
  /** Stops seen. A queue step reserved before a Stop is void, whatever is admitted afterwards. */
  stops: number;
  /** Set while a restored message waits to be tried again. No queue step runs meanwhile. */
  cancelBackoff: (() => void) | null;
}
interface DispatchRequest {
  recipientId: string;
  messageIds: readonly string[];
  prompt: AgentPromptInput;
  uploadedImages: readonly UploadedImage[];
  activeTurnBehavior: "steer" | "interrupt";
  idleOnly: boolean;
  /**
   * Claim this exact prompt at provider admission. A withdrawn message or a Stop that reached
   * the recipient first invalidates it.
   */
  admit(): boolean;
  /** Why `admit` refused to hand the prompt over, when it was not a withdrawal or a Stop. */
  blocked?: Error;
  sessionMode?: string;
  clearPendingPermissions: boolean;
  unarchive: boolean;
}
/** A prompt that does not wait its turn: a person's, or the daemon's own. */
interface DirectPrompt {
  recipientId: string;
  prompt: AgentPromptInput;
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  messageId?: string;
  sessionMode?: string;
  unarchive?: boolean;
}
/** The provider prompt a direct prompt became. Unchanged when nothing was queued. */
interface JoinedPrompt {
  prompt: AgentPromptInput;
  uploadedImages: readonly UploadedImage[];
  messageId?: string;
  sessionMode?: string;
  unarchive: boolean;
  /**
   * Call immediately before the provider receives the prompt. False: the queued messages that
   * joined it could not be marked as handed over, so it must not be sent.
   */
  admit?: () => boolean;
}
interface Dependencies {
  pendingInboxStore?: PendingInboxStore;
  /** Defer replay until the daemon has initialized its providers. */
  startPaused?: boolean;
  /** Includes admitted starts and provider turns, including compaction. */
  isRunning?: (recipientId: string) => boolean;
  /** The recipient's provider can take a message into a running turn. */
  canSteer?: (recipientId: string) => boolean;
  hasPendingPermission?: (recipientId: string) => boolean;
  /** Notify when recipient state changes; admission still checks whether it is idle. */
  subscribe?: (listener: (recipientId: string) => void) => () => void;
  /** Notify before a recipient's turn is stopped with no prompt replacing it. */
  onStop?: (listener: (recipientId: string) => void) => () => void;
  tryRunOutOfBand?(request: DispatchRequest, onAccepted: () => void): Promise<boolean>;
  /** Hand a batch to the recipient. Resolves once the provider admitted it. */
  dispatch(request: DispatchRequest): Promise<PromptDispatchDisposition>;
  /** Bound the wait for the provider to admit a direct prompt. Unbounded when absent. */
  awaitStart?(recipientId: string, started: Promise<void>): Promise<void>;
  onError(error: unknown, request: DispatchRequest): void;
  /** A restored message with a request receipt reached its recipient. */
  completeReceipt?(receiptKey: string): Promise<void>;
  /** A restored message with a request receipt will never be handed to its recipient. */
  discardReceipt?(receiptKey: string): Promise<void>;
  /** Return a cancellation function. Production uses the daemon's event loop. */
  schedule?: (delayMs: number, callback: () => void) => () => void;
}
export interface AgentMessageDelivery {
  /**
   * Admit a message. A queued one waits for the running turn to end; a steer or an interrupt
   * releases at once, with everything queued before it.
   */
  enqueue(message: Message): Receipt;
  /**
   * Send a prompt that does not wait its turn. The messages admitted before it go ahead of it
   * in the same provider prompt, so none starts a turn of its own afterwards. Its place is
   * decided by this call, whenever the recipient gets to it. A command travels alone.
   */
  sendDirect<Result extends PromptDispatchResult>(
    direct: DirectPrompt,
    send: (joined: JoinedPrompt) => Promise<Result>,
  ): Promise<Result>;
  /** Remove matching messages that the queue still owns before dispatcher handoff. */
  withdrawPending(recipientId: string, matches: (source: AgentPromptSource) => boolean): number;
  /** Messages and dispatches that will proceed without a new prompt. Held messages do not count. */
  hasPending(recipientId: string): boolean;
  /** The receipt of a message the queue still holds. */
  findPending(recipientId: string, messageId: string): Receipt | undefined;
  /** Stop admission, drain dispatchable messages, and retain durable messages still waiting. */
  close(): Promise<void>;
  /** Completion waits include admitted messages, but return at permission checkpoints and holds. */
  waitForDispatch(recipientId: string, signal: AbortSignal): Promise<void>;
}

const isQueued = (message: Admitted): boolean => message.state === "queued";
const isWithdrawn = (message: Admitted): boolean => message.state === "withdrawn";
const isUrgent = (message: Admitted): boolean => isQueued(message) && message.urgency !== null;
const isOfferable = (message: Admitted): boolean =>
  isQueued(message) && !message.outOfBandDeclined && message.sessionMode === undefined;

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

function envelopeEntry(message: Admitted): AgentPromptInput {
  return envelopeMessage(message.prompt, message.source ?? null, message.receipt.messageId).prompt;
}

function formatBatch(messages: Admitted[]): AgentPromptInput {
  if (messages.length === 1) {
    const [message] = messages;
    return prepareAgentMessage(message!.prompt, message!.source, message!.receipt.messageId).prompt;
  }
  return combine(messages.map(envelopeEntry));
}

/** Explicitly conflicting session modes and non-agent commands require separate, ordered dispatches. */
function modeGroups(messages: Admitted[]): Admitted[][] {
  const groups: Admitted[][] = [];
  let group: Admitted[] = [];
  let mode: string | undefined;
  for (const message of messages) {
    if (!message.source && isCommand(message.prompt)) {
      if (group.length) {
        groups.push(group);
        group = [];
        mode = undefined;
      }
      groups.push([message]);
      continue;
    }
    if (mode && message.sessionMode && mode !== message.sessionMode) {
      groups.push(group);
      group = [];
      mode = undefined;
    }
    group.push(message);
    mode ??= message.sessionMode;
  }
  if (group.length) groups.push(group);
  return groups;
}

/**
 * Owns the order in which prompts reach a recipient. Delivery order equals admission order:
 * only a prefix of the queue is ever dispatched, except a command a provider runs out of band.
 *
 * Every prompt for a recipient takes its place when it is admitted, and one operation at a
 * time acts on the queue. A message stays in the queue until the provider admits the prompt
 * that carries it, so agent messages, a person's prompts, and Stop all decide over the same list.
 */
export function createAgentMessageDelivery(dependencies: Dependencies): AgentMessageDelivery & {
  resumePending(canReplay?: (recipientId: string) => boolean): void;
} {
  const schedule =
    dependencies.schedule ??
    ((delayMs, callback) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    });
  const inboxes = new Map<string, Inbox>();
  const releasing = new Map<string, Promise<void>>();
  const store = dependencies.pendingInboxStore;
  let paused = dependencies.startPaused === true;
  let persistenceDirty = false;
  /** A Stop hold is not on disk yet. */
  let unsavedHold = false;
  let cancelPersistRetry: (() => void) | null = null;
  let persistRetries = 0;
  const receiptWrites = new Set<Promise<void>>();
  /** Rows that were with a provider when the daemon ended, or ran out of replay attempts. */
  const quarantined: PendingAgentMessage[] = store?.loadQuarantine() ?? [];
  let closed = false;
  let closing: Promise<void> | undefined;

  const isRunning = (recipientId: string): boolean =>
    Boolean(dependencies.isRunning?.(recipientId));
  const isHeld = (recipientId: string): boolean => inboxes.get(recipientId)?.phase === "held";

  function toRow(message: Admitted, releasedAfterStop?: true): PendingAgentMessageInput {
    return {
      recipientId: message.recipientId,
      messageId: message.receipt.messageId,
      activeTurnBehavior: message.receipt.activeTurnBehavior,
      prompt: message.prompt,
      uploadedImages: message.uploadedImages,
      source: message.source,
      sessionMode: message.sessionMode,
      unarchive: message.unarchive,
      clearPendingPermissions: message.clearPendingPermissions,
      held: message.held,
      releasedAfterStop,
      admittedAt: message.admittedAt,
      receiptKey: message.receiptKey,
      dedupeKeys: message.dedupeKeys ? [...message.dedupeKeys] : undefined,
      ...(message.dispatching ? { status: "dispatching" as const, ...message.dispatching } : {}),
    };
  }

  function persist(excluded: readonly Admitted[] = [], reheldRecipientId?: string): void {
    if (!store) return;
    const removed = new Set(excluded);
    const pending = Array.from(inboxes, ([recipientId, inbox]) => {
      const messages = inbox.messages.filter((message) => !removed.has(message));
      // An out-of-band command can reopen a held inbox while leaving its old messages behind.
      const releasedAfterStop =
        inbox.phase !== "held" &&
        recipientId !== reheldRecipientId &&
        messages.every((message) => message.held)
          ? (true as const)
          : undefined;
      return messages.map((message) => toRow(message, releasedAfterStop));
    }).flat();
    store.save(pending);
    persistenceDirty = false;
    unsavedHold = false;
    persistRetries = 0;
    cancelPersistRetry?.();
    cancelPersistRetry = null;
  }

  function persistAfterTransition(excluded: readonly Admitted[] = []): void {
    try {
      persist(excluded);
    } catch (error) {
      // A provider admission or Stop has already happened. Keep its live state authoritative.
      persistenceDirty = true;
      store?.reportWriteFailure(error);
      retryPersistLater();
    }
  }

  /** Writes again while the snapshot is behind, even if the queue sees no further change. */
  function retryPersistLater(): void {
    if (closed || cancelPersistRetry) return;
    const delay = Math.min(QUIET_MS * 2 ** persistRetries++, MAX_PERSIST_RETRY_MS);
    cancelPersistRetry = schedule(delay, () => {
      cancelPersistRetry = null;
      if (!persistenceDirty) return;
      persistAfterTransition();
      if (unsavedHold) setAsideUnheldSnapshot();
    });
  }

  /** A snapshot that predates a Stop must not replay what the Stop held. */
  function persistHold(): void {
    unsavedHold = true;
    persistAfterTransition();
    if (unsavedHold) setAsideUnheldSnapshot();
  }

  function setAsideUnheldSnapshot(): void {
    if (!store) return;
    const aside = store.setAsideSnapshot();
    store.report(
      new Error("A Stop hold is not saved"),
      aside
        ? "Could not save a Stop hold; set the snapshot aside so it cannot replay, and will retry"
        : "Could not save a Stop hold; stopped messages may replay if the daemon exits now",
    );
  }

  /** Keep rows that will not replay. False when they could not be written. */
  function quarantine(rows: PendingAgentMessage[]): boolean {
    quarantined.push(...rows);
    try {
      store?.quarantine(rows);
      return true;
    } catch (error) {
      store?.reportWriteFailure(error);
      return false;
    }
  }

  function writeReceipt(write: Promise<void> | undefined): void {
    if (!write) return;
    const tracked = write.catch((error) =>
      store?.report(error, "Could not update a queued message's request receipt"),
    );
    receiptWrites.add(tracked);
    void tracked.then(() => receiptWrites.delete(tracked));
  }

  /** Tells whether a Stop has reached the recipient since this call. */
  function watchForStop(inbox: Inbox): () => boolean {
    const seen = inbox.stops;
    return () => inbox.stops !== seen;
  }

  /**
   * Record, before a provider can receive them, that these messages are being handed over. A
   * restart does not replay a message marked so. Throws, marking none, when it cannot be saved.
   */
  function markDispatching(messages: Admitted[]): void {
    const unmarked = messages.filter((message) => !message.dispatching);
    if (!unmarked.length) return;
    const dispatch = { dispatchId: randomUUID(), dispatchedAt: new Date().toISOString() };
    for (const message of unmarked) message.dispatching = dispatch;
    try {
      persist();
    } catch (error) {
      for (const message of unmarked) message.dispatching = null;
      store?.reportWriteFailure(error);
      throw error;
    }
  }

  function requestFor(
    recipientId: string,
    messages: Admitted[],
    idleOnly: boolean,
    stopped: () => boolean,
  ): DispatchRequest {
    // Made by the shutdown drain, which only ever starts an idle recipient.
    const drain = closed;
    let handedOver = false;
    const request: DispatchRequest = {
      recipientId,
      idleOnly,
      admit() {
        if (messages.some(isWithdrawn) || stopped()) return false;
        // A provider may ask again for the same handoff; the first answer stands.
        if (!handedOver) {
          // Work that was not handed over before shutdown began waits on disk for the restart.
          if (store && closed && !(drain && idleOnly)) {
            request.blocked = new Error("Agent message delivery is closed");
            return false;
          }
          try {
            markDispatching(messages);
          } catch (error) {
            request.blocked = error as Error;
            return false;
          }
          handedOver = true;
        }
        for (const message of messages) message.state = "claimed";
        return true;
      },
      messageIds: messages.map((message) => message.receipt.messageId),
      prompt: formatBatch(messages),
      uploadedImages: messages.flatMap((message) => message.uploadedImages ?? []),
      // A batch that waited for the turn to end is dispatched idle-only, so it never steers.
      activeTurnBehavior: messages.some((message) => message.urgency === "interrupt")
        ? "interrupt"
        : "steer",
      // An interrupt may follow a message that asked for another mode; the latest choice wins.
      sessionMode: messages.findLast((message) => message.sessionMode)?.sessionMode,
      clearPendingPermissions: messages.some((message) => message.clearPendingPermissions),
      unarchive: messages.some((message) => message.unarchive !== false),
    };
    return request;
  }

  function endBackoff(inbox: Inbox): void {
    inbox.cancelBackoff?.();
    inbox.cancelBackoff = null;
  }

  function retire(recipientId: string, inbox: Inbox): void {
    inbox.cancelTimer();
    inbox.cancelCap();
    endBackoff(inbox);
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
  }

  function claim(
    messages: Admitted[],
    disposition: PromptDispatchDisposition,
    request: DispatchRequest,
  ): void {
    persistAfterTransition(messages);
    for (const message of messages) settle(message, "claimed");
    for (const message of messages) {
      if (message.restored && message.receiptKey)
        writeReceipt(dependencies.completeReceipt?.(message.receiptKey));
      try {
        message.onDispatch?.(disposition);
      } catch (error) {
        dependencies.onError(error, request);
      }
      message.resolve(disposition);
    }
  }

  /**
   * A dispatch that did not happen leaves its messages queued, each still in its place. The
   * provider does not have them, so a restart may replay them.
   */
  function handBack(messages: Admitted[]): void {
    let unmarked = false;
    for (const message of messages) {
      if (message.state === "claimed") message.state = "queued";
      if (message.dispatching) {
        message.dispatching = null;
        unmarked = true;
      }
    }
    if (unmarked) persistAfterTransition();
  }

  function fail(message: Admitted, error: unknown): void {
    settle(message, "rejected");
    message.reject(error);
  }

  /** A restored message no provider was handed will never be sent: its request may be retried. */
  function discardUnsentReceipt(message: Admitted): void {
    if (message.restored && !message.dispatching && message.receiptKey)
      writeReceipt(dependencies.discardReceipt?.(message.receiptKey));
  }

  /** Drop messages whose dispatch failed for good. */
  function abandon(messages: Admitted[], error: unknown): void {
    if (!messages.length) return;
    persistAfterTransition(messages);
    for (const message of messages) {
      discardUnsentReceipt(message);
      fail(message, error);
    }
  }

  /** Try restored messages again later, and give up on them after enough attempts. */
  function retryReplay(recipientId: string, messages: Admitted[], error: unknown): void {
    handBack(messages);
    for (const message of messages) message.replayAttempts++;
    const exhausted = messages.filter((message) => message.replayAttempts >= MAX_REPLAY_ATTEMPTS);
    if (exhausted.length) {
      quarantine(exhausted.map((message) => toRow(message) as PendingAgentMessage));
      const ids = exhausted.map((message) => message.receipt.messageId).join(", ");
      store?.report(
        new Error(
          `Gave up on messages ${ids} for agent ${recipientId} after ${MAX_REPLAY_ATTEMPTS} attempts; they were never handed to its provider`,
          { cause: error },
        ),
        "Dropping restored agent messages",
      );
      abandon(exhausted, error);
    }
    const inbox = inboxes.get(recipientId);
    const remaining = messages.filter((message) => inbox?.messages.includes(message));
    if (!inbox || !remaining.length || inbox.phase === "held") return;
    const attempts = Math.max(...remaining.map((message) => message.replayAttempts));
    endBackoff(inbox);
    inbox.cancelTimer();
    inbox.phase = "waiting";
    inbox.cancelBackoff = schedule(REPLAY_RETRY_MS * 2 ** (attempts - 1), () => {
      inbox.cancelBackoff = null;
      if (inbox.messages.some(isUrgent)) lineUp(recipientId, inbox);
      else attempt(recipientId);
    });
  }

  /** What becomes of messages whose dispatch threw for no reason the queue expects. */
  function recover(request: DispatchRequest, messages: Admitted[], error: unknown): void {
    const handedOver = messages.some((message) => message.dispatching);
    if (store && closed) {
      // A provider that was handed the prompt may have it. Its mark stays, so it is not replayed.
      if (!handedOver) handBack(messages);
      return;
    }
    // The handoff could not be saved: nothing was sent, and the messages wait for the disk.
    if (request.blocked) {
      handBack(messages);
      return;
    }
    // Only what a provider never had is tried again.
    const retryable = !handedOver && !(error instanceof AgentNotFoundError);
    const replay = retryable ? messages.filter((message) => message.restored) : [];
    abandon(
      messages.filter((message) => !replay.includes(message)),
      error,
    );
    if (replay.length) retryReplay(request.recipientId, replay, error);
  }

  /** One operation per recipient at a time, whether the queue or a person started it. */
  function run(recipientId: string, operation: () => Promise<void>): void {
    const previous = releasing.get(recipientId) ?? Promise.resolve();
    const tracked = previous
      .then(operation)
      .catch(() => undefined)
      .then(() => rest(recipientId));
    releasing.set(recipientId, tracked);
    void tracked.then(() => {
      if (releasing.get(recipientId) === tracked) releasing.delete(recipientId);
      return undefined;
    });
  }

  /** After an operation, a waiting queue keeps polling for the turn to end. */
  function rest(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (closed || paused || !inbox || inbox.advancing || inbox.phase !== "waiting") return;
    if (inbox.cancelBackoff) return;
    inbox.cancelTimer();
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId));
  }

  async function dispatchBatch(
    request: DispatchRequest,
    messages: Admitted[],
  ): Promise<PromptDispatchDisposition> {
    try {
      return await dependencies.dispatch(request);
    } catch (error) {
      if (!(error instanceof AgentTurnBusyError) || !closed || store || messages.some(isWithdrawn))
        throw error;
      // In-memory users can only drain their inboxes before closing the recipients.
      return dependencies.dispatch({ ...request, idleOnly: false });
    }
  }

  /** Dispatch one batch. A batch that finds the recipient stopped, or busy when idle-only, stays queued. */
  async function deliver(
    recipientId: string,
    batch: Admitted[],
    idleOnly: boolean,
    stopped: () => boolean,
  ): Promise<void> {
    for (;;) {
      const messages = batch.filter(isQueued);
      if (!messages.length) return;
      const request = requestFor(recipientId, messages, idleOnly && (!closed || !!store), stopped);
      try {
        for (const message of messages) message.beforeDispatch?.();
        const disposition = await dispatchBatch(request, messages);
        claim(messages, disposition, request);
        return;
      } catch (error) {
        // A Stop reached the recipient before the provider admitted the prompt.
        if (stopped()) {
          handBack(messages);
          return;
        }
        // A withdrawal invalidated this exact prompt; the rest goes again without it.
        if (messages.some(isWithdrawn)) {
          handBack(messages);
          continue;
        }
        // The turn a steer targeted ended first. The batch goes again, into the next turn or as
        // a new one, so the messages it carries are not lost.
        if (error instanceof AgentTurnChangedError && !(closed && store)) {
          handBack(messages);
          continue;
        }
        if (error instanceof AgentTurnBusyError && request.idleOnly) {
          handBack(messages);
          return;
        }
        recover(request, messages, error);
        dependencies.onError(error, request);
        throw error;
      }
    }
  }

  /** A provider may run a command beside the turn. Each message is offered once, alone. */
  async function offerOutOfBand(
    recipientId: string,
    candidates: Admitted[],
    stopped: () => boolean,
    stillDue: () => boolean = () => true,
  ): Promise<void> {
    const tryRunOutOfBand = dependencies.tryRunOutOfBand;
    if (!tryRunOutOfBand) return;
    for (const message of candidates) {
      if (closed || stopped() || !stillDue()) return;
      if (!isOfferable(message)) continue;
      const request = requestFor(recipientId, [message], true, stopped);
      try {
        const accepted = await tryRunOutOfBand(request, () => {
          if (!request.admit()) throw new Error("Queued agent message was withdrawn");
          message.beforeDispatch?.();
        });
        if (accepted) {
          claim([message], "out_of_band", request);
        } else {
          message.outOfBandDeclined = true;
        }
      } catch (error) {
        if (stopped() || isWithdrawn(message)) continue;
        recover(request, [message], error);
        dependencies.onError(error, request);
        // A command waiting to be tried again keeps its place.
        if (inboxes.get(recipientId)?.cancelBackoff) return;
      }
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
  ): Promise<void> {
    const urgent = ahead.filter(isUrgent);
    if (urgent.length) {
      // A command the provider runs beside the turn replaces nothing, so it takes nothing along.
      await offerOutOfBand(recipientId, urgent, stopped);
      // Shutdown began during the probe. Its drain starts idle recipients; nothing interrupts.
      if ((store && closed) || inbox.cancelBackoff) return;
      const last = ahead.findLastIndex(isUrgent);
      if (last >= 0) {
        // A steer or an interrupt does not jump the queue: everything admitted before it goes first.
        await deliver(recipientId, ahead.slice(0, last + 1), false, stopped);
        return;
      }
    }
    if (inbox.phase !== "waiting") return;
    const running = (): boolean => inbox.phase === "waiting" && isRunning(recipientId);
    if (running()) await offerOutOfBand(recipientId, ahead, stopped, running);
    if ((store && closed) || inbox.cancelBackoff) return;
    // Later mode groups stay queued for the turn ends that follow.
    if (inbox.phase === "waiting" && !isRunning(recipientId))
      await deliver(recipientId, modeGroups(ahead.filter(isQueued))[0] ?? [], true, stopped);
  }

  /**
   * Line up a queue step behind the recipient's current operation, for what is queued now.
   * A Stop voids the steps reserved before it: what they covered waits for the next prompt.
   */
  function lineUp(recipientId: string, inbox: Inbox, onStart?: () => void): void {
    const ahead = [...inbox.messages];
    const stopped = watchForStop(inbox);
    run(recipientId, async () => {
      onStart?.();
      if (!paused && (!closed || !store) && !stopped() && !inbox.cancelBackoff)
        await advance(recipientId, inbox, ahead, stopped);
    });
  }

  /** Polling lines up one step at a time; a steer or an interrupt always reserves its own place. */
  function nudge(recipientId: string, inbox: Inbox): void {
    if (inbox.advancing) return;
    inbox.advancing = true;
    lineUp(recipientId, inbox, () => {
      inbox.advancing = false;
    });
  }

  /** The quiet window closed, a retry came due, or the recipient settled. */
  function attempt(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (paused || !inbox || inbox.phase === "held" || inbox.cancelBackoff) return;
    inbox.cancelTimer();
    inbox.cancelCap();
    inbox.phase = "waiting";
    const running = isRunning(recipientId);
    if (running) inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId));
    const nothingToOffer = !dependencies.tryRunOutOfBand || !inbox.messages.some(isOfferable);
    if (running && nothingToOffer) return;
    nudge(recipientId, inbox);
  }

  function addToInbox(item: Admitted): Inbox {
    const inbox: Inbox = inboxes.get(item.recipientId) ?? {
      messages: [],
      phase: "waiting",
      cancelTimer: () => {},
      cancelCap: () => {},
      advancing: false,
      stops: 0,
      cancelBackoff: null,
    };
    inboxes.set(item.recipientId, inbox);
    inbox.messages.push(item);
    return inbox;
  }

  function admit(item: Admitted): void {
    if (store) {
      const pending = Array.from(inboxes.values(), (entry) => entry.messages).flat();
      item.bytes = store.assertAdmissible(toRow(item), pending);
    }
    const inbox = addToInbox(item);
    try {
      persist();
    } catch (error) {
      settle(item, "rejected");
      throw error;
    }
    inbox.cancelTimer();
    if (item.urgency) {
      // A steer or an interrupt does not wait: it closes the window and takes the queue along. Its place
      // is reserved now, so a prompt admitted after it cannot take it away.
      inbox.cancelCap();
      endBackoff(inbox);
      inbox.phase = "waiting";
      lineUp(item.recipientId, inbox);
      return;
    }
    if (!item.source) {
      // A non-agent queued message skips the coalescing quiet window: it starts a turn now if the
      // recipient is idle, or waits for the running turn to end.
      inbox.cancelCap();
      inbox.phase = "waiting";
      attempt(item.recipientId);
      return;
    }
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(item.recipientId));
    if (inbox.phase === "collecting") return;
    // A new window. It closes after a quiet spell, and no later than the cap.
    inbox.phase = "collecting";
    inbox.cancelCap = schedule(MAX_COLLECTING_MS, () => attempt(item.recipientId));
  }

  function join(queued: Admitted[], direct: DirectPrompt): JoinedPrompt {
    if (!queued.length) {
      const own = prepareAgentMessage(direct.prompt, direct.source, direct.messageId);
      return {
        prompt: own.prompt,
        uploadedImages: direct.uploadedImages ?? [],
        messageId: own.messageId,
        sessionMode: direct.sessionMode,
        unarchive: direct.unarchive !== false,
      };
    }
    // Sharing a prompt with queued messages, each entry needs its own marker to stay
    // a separate row with its own identity.
    const own = envelopeMessage(direct.prompt, direct.source ?? null, direct.messageId);
    return {
      prompt: combine([...queued.map(envelopeEntry), own.prompt]),
      uploadedImages: [
        ...queued.flatMap((message) => message.uploadedImages ?? []),
        ...(direct.uploadedImages ?? []),
      ],
      messageId: own.messageId,
      sessionMode:
        direct.sessionMode ?? queued.findLast((message) => message.sessionMode)?.sessionMode,
      unarchive:
        direct.unarchive !== false || queued.some((message) => message.unarchive !== false),
    };
  }

  /**
   * The direct prompt that carried these messages failed. If they were never marked as handed
   * over, or the failure proves the provider never took them (AgentTurnChangedError), they go
   * again, in their place. Otherwise a provider may have marked ones, so they fail and are not
   * sent again. Shutting down, their mark stays on disk.
   */
  function releaseRiders(riders: Admitted[], error: unknown): void {
    if (
      !riders.some((message) => message.dispatching) ||
      (error instanceof AgentTurnChangedError && !(store && closed))
    ) {
      handBack(riders);
      return;
    }
    if (store && closed) return;
    const request = requestFor(riders[0]!.recipientId, riders, false, () => false);
    abandon(riders, error);
    dependencies.onError(error, request);
  }

  /**
   * Messages that rode a direct prompt are delivered when the provider admits that prompt.
   * Until it answers, nothing later may pass them. An explicit turn-start refusal (`result.started`
   * rejecting) proves no provider turn exists, so riders return to the queue; a wait timeout or
   * abort while `result.started` is still pending is ambiguous and never replays marked riders.
   */
  async function ride(riders: Admitted[], result: PromptDispatchResult): Promise<void> {
    if (!riders.length) return;
    const { recipientId } = riders[0]!;
    if (result.disposition === "turn_started") {
      let startRejected = false;
      const observedStart = result.started.then(
        () => undefined,
        (err) => {
          startRejected = true;
          throw err;
        },
      );
      observedStart.catch(() => undefined);
      try {
        await (dependencies.awaitStart?.(recipientId, observedStart) ?? observedStart);
      } catch (error) {
        if (startRejected) {
          handBack(riders);
          return;
        }
        releaseRiders(riders, error);
        return;
      }
    }
    const request = requestFor(recipientId, riders, false, () => false);
    claim(riders, result.disposition, request);
  }

  /**
   * The stopped recipient stays stopped. Its queue, steers and interrupts included, goes with whatever
   * prompts it next.
   */
  function hold(inbox: Inbox): void {
    inbox.cancelTimer();
    inbox.cancelCap();
    endBackoff(inbox);
    inbox.phase = "held";
    inbox.stops++;
    for (const message of inbox.messages) {
      message.urgency = null;
      message.held = true;
    }
  }

  function createAdmitted(
    message: Message,
    admittedAt = new Date().toISOString(),
    held = false,
  ): Admitted {
    let resolve!: Admitted["resolve"];
    let reject!: Admitted["reject"];
    const dispatched = new Promise<PromptDispatchDisposition>((accepted, failed) => {
      resolve = accepted;
      reject = failed;
    });
    void dispatched.catch(() => undefined);
    const activeTurnBehavior = message.activeTurnBehavior ?? "queue";
    return {
      ...message,
      admittedAt,
      receipt: {
        status: "queued",
        messageId: message.messageId ?? randomUUID(),
        activeTurnBehavior,
        guidance: describeAgentMessage({
          activeTurnBehavior,
          running: isRunning(message.recipientId),
          canSteer: Boolean(dependencies.canSteer?.(message.recipientId)),
          immediateWhenIdle: !message.source,
        }),
        dispatched,
      },
      resolve,
      reject,
      state: "queued",
      urgency: held || activeTurnBehavior === "queue" ? null : activeTurnBehavior,
      held,
      outOfBandDeclined: false,
      restored: false,
      replayAttempts: 0,
      dispatching: null,
      bytes: 0,
    };
  }

  /** At most once: a provider may already have these, so they are never sent again. */
  function quarantineAmbiguous(rows: PendingAgentMessage[]): boolean {
    const ids = rows.map((row) => `${row.messageId} (agent ${row.recipientId})`).join(", ");
    const outcome = "the daemon ended after handing them to a provider, which may have run them";
    store?.report(
      new Error(`Not replaying messages ${ids}: ${outcome}`),
      "Quarantined agent messages with an unknown delivery outcome",
    );
    return quarantine(rows);
  }

  const loaded = store?.load() ?? [];
  const ambiguous = loaded.filter((entry) => entry.status === "dispatching");
  const quarantineSaved = !ambiguous.length || quarantineAmbiguous(ambiguous);

  const restored = new Map<string, Admitted[]>();
  for (const entry of loaded) {
    if (entry.status === "dispatching") continue;
    const item = createAdmitted(entry, entry.admittedAt, entry.held);
    item.restored = true;
    item.bytes = pendingMessageBytes(entry);
    const inbox = addToInbox(item);
    const items = restored.get(entry.recipientId);
    if (items) items.push(item);
    else {
      restored.set(entry.recipientId, [item]);
      if (entry.held && !entry.releasedAfterStop) inbox.phase = "held";
    }
    if (!entry.held || entry.releasedAfterStop) inbox.phase = "waiting";
  }
  // Unless they are safe in quarantine, ambiguous rows stay in the snapshot until it next changes.
  if (ambiguous.length && quarantineSaved) persistAfterTransition();

  function resumePending(canReplay?: (recipientId: string) => boolean): void {
    if (closed) return;
    paused = false;
    const dropped: Admitted[] = [];
    for (const [recipientId, items] of restored) {
      if (canReplay && !canReplay(recipientId)) dropped.push(...items);
    }
    restored.clear();
    if (dropped.length) {
      const present = dropped.filter((item) =>
        inboxes.get(item.recipientId)?.messages.includes(item),
      );
      abandon(present, new Error("Pending agent message recipient is unavailable"));
    }
    for (const [recipientId, inbox] of inboxes) {
      if (inbox.phase === "held") continue;
      if (inbox.messages.some(isUrgent)) lineUp(recipientId, inbox);
      else attempt(recipientId);
    }
  }

  /** The receipt that already stands for what this message reports. */
  function findDuplicate(message: Message): Receipt | undefined {
    const keys = new Set(message.dedupeKeys);
    if (!keys.size) return undefined;
    const matches = (entry: { dedupeKeys?: readonly string[] }): boolean =>
      Boolean(entry.dedupeKeys?.some((key) => keys.has(key)));
    const pending = inboxes.get(message.recipientId)?.messages.find(matches);
    if (pending) return pending.receipt;
    const unknown = quarantined.find(
      (row) => row.recipientId === message.recipientId && row.status && matches(row),
    );
    if (!unknown) return undefined;
    // It may have been delivered, so it is settled rather than reported a second time.
    return {
      ...createAdmitted(message).receipt,
      messageId: unknown.messageId,
      dispatched: Promise.resolve("turn_started"),
    };
  }

  const unsubscribe = dependencies.subscribe?.((recipientId) => {
    if (inboxes.get(recipientId)?.phase === "waiting" && !isRunning(recipientId))
      attempt(recipientId);
  });
  const unsubscribeStop = dependencies.onStop?.((recipientId) => {
    const inbox = inboxes.get(recipientId);
    if (!inbox) return;
    hold(inbox);
    persistHold();
  });

  if (!paused) resumePending();

  return {
    resumePending,
    withdrawPending(recipientId, matches) {
      const withdrawn = (inboxes.get(recipientId)?.messages ?? []).filter(
        (message) => isQueued(message) && message.source !== undefined && matches(message.source),
      );
      if (withdrawn.length) persist(withdrawn, recipientId);
      for (const message of withdrawn) {
        discardUnsentReceipt(message);
        settle(message, "withdrawn");
        message.reject(new DOMException("Agent message withdrawn", "AbortError"));
      }
      // Without the message that reopened it after a Stop, the queue is held again.
      const inbox = inboxes.get(recipientId);
      if (withdrawn.length && inbox?.messages.every((message) => message.held)) hold(inbox);
      return withdrawn.length;
    },
    hasPending(recipientId) {
      const inbox = inboxes.get(recipientId);
      return inbox !== undefined && inbox.phase !== "held";
    },
    findPending(recipientId, messageId) {
      return inboxes
        .get(recipientId)
        ?.messages.find((message) => message.receipt.messageId === messageId)?.receipt;
    },
    enqueue(message) {
      if (closed) throw new Error("Agent message delivery is closed");
      const duplicate = findDuplicate(message);
      if (duplicate) return duplicate;
      const item = createAdmitted(message);
      admit(item);
      return item.receipt;
    },
    sendDirect<Result extends PromptDispatchResult>(
      direct: DirectPrompt,
      send: (joined: JoinedPrompt) => Promise<Result>,
    ): Promise<Result> {
      // Its place in line is decided now: what is queued goes with it, what comes later follows.
      const ahead =
        closed || isCommand(direct.prompt)
          ? []
          : [...(inboxes.get(direct.recipientId)?.messages ?? [])];
      return new Promise<Result>((resolve, reject) => {
        run(direct.recipientId, async () => {
          const riders = ahead.filter(isQueued);
          for (const message of riders) message.state = "claimed";
          const joined = join(riders, direct);
          let blocked: unknown;
          if (riders.length) {
            joined.admit = () => {
              try {
                if (store && closed && riders.some((message) => !message.dispatching))
                  throw new Error("Agent message delivery is closed");
                markDispatching(riders);
                return true;
              } catch (error) {
                blocked = error;
                return false;
              }
            };
          }
          let result: Result;
          try {
            for (const message of riders) message.beforeDispatch?.();
            result = await send(joined);
          } catch (error) {
            releaseRiders(riders, error);
            reject(blocked ?? error);
            return;
          }
          resolve(result);
          await ride(riders, result);
        });
      });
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
      const checkpoint = new Promise<void>((resolve) => {
        const check = () => {
          if (dependencies.hasPendingPermission?.(recipientId) || isHeld(recipientId)) resolve();
        };
        unsubscribeCheckpoint = dependencies.subscribe?.((agentId) => {
          if (agentId === recipientId) check();
        });
        check();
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
      }
    },
    close() {
      if (closing) return closing;
      closed = true;
      unsubscribe?.();
      unsubscribeStop?.();
      cancelPersistRetry?.();
      cancelPersistRetry = null;
      if (persistenceDirty) persistAfterTransition();
      for (const [recipientId, inbox] of inboxes) {
        inbox.cancelTimer();
        inbox.cancelCap();
        const waitingToRetry = inbox.cancelBackoff !== null;
        endBackoff(inbox);
        if (store && (paused || waitingToRetry || inbox.phase === "held")) continue;
        if (!store) inbox.phase = "waiting";
        // Read the queue after the operation in flight returns any undelivered messages.
        run(recipientId, async () => {
          for (const group of modeGroups(inbox.messages.filter(isQueued))) {
            if (store && isRunning(recipientId)) return;
            await deliver(recipientId, group, !!store, () => false).catch(() => undefined);
            // Nothing passes a message that is still here.
            if (store && group.some((message) => inbox.messages.includes(message))) return;
          }
        });
      }
      closing = Promise.allSettled(releasing.values()).then(async () => {
        if (persistenceDirty) persistAfterTransition();
        if (unsavedHold) setAsideUnheldSnapshot();
        await Promise.all(receiptWrites);
        return undefined;
      });
      return closing;
    },
  };
}
