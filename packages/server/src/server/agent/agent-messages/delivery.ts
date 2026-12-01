import {
  AgentTurnBusyError,
  AgentTurnChangedError,
  AgentTurnStartRejectedError,
  type PromptDispatchDisposition,
  type PromptDispatchResult,
} from "../agent-prompt.js";
import { randomUUID } from "node:crypto";
import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import type { AgentAttachment, QueuedProviderSwitch } from "@getpaseo/protocol/messages";
import type {
  AgentPromptContentBlock,
  AgentPromptInput,
  AgentTimelineItem,
} from "../agent-sdk-types.js";
import { resolveAgentPrompt, type ResolvedAgentPrompt } from "../prompt-attachments.js";
import { envelopeMessage, prepareAgentMessage, type AgentPromptSource } from "./envelope.js";
import { describeAgentMessage, type AgentMessageBehavior } from "./guidance.js";
import { findSubmitted } from "./internal/submitted.js";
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
  unarchive?: boolean;
  clearPendingPermissions?: boolean;
  /** Absent: queue. */
  activeTurnBehavior?: AgentMessageBehavior;
  /** Overrides the queue default or opts an urgent send into taking a batchable prefix. */
  batchable?: boolean;
  /** The sender's identity for retries of `messageId`. Another value under that id conflicts. */
  fingerprint?: string;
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
/** What a queued message is. Urgency and the hold change while it waits. */
type QueuedContent = Omit<EnqueueStoreInput, "urgency" | "held">;
interface Admitted extends QueuedContent {
  /** claimed: a dispatch has it. It leaves the queue when the provider admits the prompt. */
  state: "queued" | "claimed" | "withdrawn" | "rejected";
  /** A steer or interrupt that was not released yet. After a Stop it waits like any other message. */
  urgency: QueuedMessageUrgency | null;
  /** A Stop found it in the queue. It waits for a prompt admitted after that Stop. */
  held: boolean;
  outOfBandDeclined: boolean;
  /** Settles once the store holds it. Nothing dispatches it before that. */
  saved: Promise<void>;
  receipt: Receipt;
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
  cancelCap(): void;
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
  activeTurnBehavior: "steer" | "interrupt";
  idleOnly: boolean;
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
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  messageId?: string;
  sessionMode?: string;
  unarchive?: boolean;
  /** Opts into delivering the batchable queue prefix with this prompt. */
  batchable?: boolean;
  /** A restart resume continues the prior turn without releasing a stopped queue. */
  resumesTurn?: boolean;
  /** An explicit provider switch carries the prefix for its target provider. */
  switchesProvider?: boolean;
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
  onError(error: unknown, context: ErrorContext): void;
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
   * Admit a message and resolve once it is saved. A queued one waits for the running turn to
   * end. A steer or an interrupt is offered before the queue resumes, optionally with its batchable prefix.
   */
  enqueue(message: Message): Promise<Receipt>;
  /**
   * Send a prompt at its admission position, optionally with the batchable prefix ahead of it. A person's new prompt releases a stopped queue after it starts.
   */
  sendDirect<Result extends PromptDispatchResult>(
    direct: DirectPrompt,
    send: (joined: JoinedPrompt) => Promise<Result>,
  ): Promise<Result>;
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
  ): Promise<"promoted" | "not_found" | "already_dispatching">;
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
  /** Messages and dispatches that will proceed without a new prompt. Held messages do not count. */
  hasPending(recipientId: string): boolean;
  /** Stop admission and wait for the dispatches in flight. The rest of the queue stays saved. */
  close(): Promise<void>;
  /** Completion waits include admitted messages, but return at permission checkpoints and holds. */
  waitForDispatch(recipientId: string, signal: AbortSignal): Promise<void>;
}

const isQueued = (message: Admitted): boolean => message.state === "queued";
const isWithdrawn = (message: Admitted): boolean => message.state === "withdrawn";
const isUrgent = (message: Admitted): boolean => isQueued(message) && message.urgency !== null;
const isOfferable = (message: Admitted): boolean =>
  isQueued(message) &&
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
const messagesOf = (batch: Ready[]): Admitted[] => batch.map(({ message }) => message);
const idsOf = (messages: Admitted[]): string[] => messages.map((message) => message.id);

/** What precedes the first provider switch: the part meant for the current provider. */
function beforeSwitch(messages: Admitted[]): Admitted[] {
  const index = messages.findIndex((message) => message.providerSwitch);
  return index < 0 ? messages : messages.slice(0, index);
}

/**
 * Provider switches, explicitly conflicting session modes and non-agent commands require
 * separate, ordered dispatches.
 */
function modeGroups(messages: Admitted[]): Admitted[][] {
  const groups: Admitted[][] = [];
  let group: Admitted[] = [];
  let mode: string | undefined;
  for (const message of messages) {
    if (message.providerSwitch || (!message.source && isCommand(message.text))) {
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

/** Only adjacent batchable messages in the first mode group can share a prompt. */
function batchablePrefix(messages: Admitted[]): Admitted[] {
  if (messages[0]?.providerSwitch) return [];
  const [group = []] = modeGroups(messages);
  const boundary = group.findIndex((message) => !message.batchable);
  return boundary < 0 ? group : group.slice(0, boundary);
}

/**
 * Owns the order in which prompts reach a recipient. Waiting messages dispatch in admission
 * order. Urgent prompts and commands a provider runs out of band can bypass waiting messages.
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
  const isHeld = (recipientId: string): boolean => inboxes.get(recipientId)?.phase === "held";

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
    idleOnly: boolean,
    stopped: () => boolean,
  ): DispatchRequest {
    const messages = messagesOf(batch);
    return {
      recipientId,
      idleOnly,
      admit() {
        if (messages.some(isWithdrawn) || stopped()) return false;
        for (const message of messages) message.state = "claimed";
        return true;
      },
      messageIds: idsOf(messages),
      prompt: formatBatch(batch),
      uploadedImages: uploadedImagesOf(batch),
      // A batch that waited for the turn to end is dispatched idle-only, so it never steers.
      activeTurnBehavior: messages.some((message) => message.urgency === "interrupt")
        ? "interrupt"
        : "steer",
      // An interrupt may follow a message that asked for another mode; the latest choice wins.
      sessionMode: messages.findLast((message) => message.sessionMode)?.sessionMode,
      providerSwitch: messages[0]?.providerSwitch,
      clearPendingPermissions: messages.some((message) => message.clearPendingPermissions),
      unarchive: messages.some((message) => message.unarchive),
    };
  }

  function retire(recipientId: string, inbox: Inbox): void {
    inbox.cancelTimer();
    inbox.cancelCap();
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

  function withdrawFromInbox(message: Admitted): void {
    settle(message, "withdrawn");
    message.reject(new DOMException("Agent message withdrawn", "AbortError"));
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
      if (releasing.get(recipientId) === tracked) releasing.delete(recipientId);
      return undefined;
    });
  }

  /** After an operation, a waiting queue keeps polling for the turn to end. */
  function rest(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (closed || !inbox || inbox.advancing || inbox.phase !== "waiting") return;
    inbox.cancelTimer();
    inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId));
  }

  /** Dispatch one batch. A batch that finds the recipient stopped, or busy when idle-only, stays queued. */
  async function deliver(
    recipientId: string,
    batch: Admitted[],
    idleOnly: boolean,
    stopped: () => boolean,
    required?: Admitted,
  ): Promise<void> {
    const canceled = () => closed || stopped();
    for (;;) {
      const prepared = await prepare(recipientId, batch);
      if (canceled()) return;
      const dispatching = await markDispatching(recipientId, prepared);
      if (!dispatching.length) return;
      const messages = messagesOf(dispatching);
      if (canceled() || (required && !messages.includes(required)))
        return handBack(recipientId, messages);
      if (messages.some(isWithdrawn)) {
        await handBack(recipientId, messages);
        continue;
      }
      const request = requestFor(recipientId, dispatching, idleOnly, stopped);
      let disposition: PromptDispatchDisposition;
      try {
        for (const message of messages) message.beforeDispatch?.();
        disposition = await dependencies.dispatch(request);
      } catch (error) {
        // A Stop reached the recipient before the provider admitted the prompt.
        if (stopped()) return handBack(recipientId, messages);
        // A withdrawal invalidated this exact prompt; the rest goes again without it.
        // A steer whose turn ended first goes again, into the next turn or as a new one.
        if (messages.some(isWithdrawn) || error instanceof AgentTurnChangedError) {
          await handBack(recipientId, messages);
          continue;
        }
        if (error instanceof AgentTurnBusyError && request.idleOnly)
          return handBack(recipientId, messages);
        // The provider refused to start a turn. Retrying by itself would refuse again and add
        // the prompt to the history each time, so the queue waits for the next prompt.
        if (error instanceof AgentTurnStartRejectedError) {
          await handBack(recipientId, messages);
          const inbox = inboxes.get(recipientId);
          if (inbox) hold(recipientId, inbox);
          return report(error, recipientId, request.messageIds);
        }
        // Shutdown cut this dispatch off. The next start tries it again.
        if (closed) return handBack(recipientId, messages);
        return discard(recipientId, messages, error);
      }
      return complete(recipientId, messages, disposition);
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
    const due = (): boolean => !closed && !stopped() && stillDue();
    for (const candidate of candidates) {
      if (!due()) return;
      if (!isOfferable(candidate)) continue;
      const prepared = await prepare(recipientId, [candidate]);
      if (!due()) return;
      const dispatching = await markDispatching(recipientId, prepared.filter(offerable));
      if (!dispatching.length) continue;
      const [message] = messagesOf(dispatching) as [Admitted];
      if (!due() || !isQueued(message)) {
        await handBack(recipientId, [message]);
        continue;
      }
      const request = requestFor(recipientId, dispatching, true, stopped);
      try {
        const accepted = await tryRunOutOfBand(request, () => {
          if (!request.admit()) throw new Error("Queued agent message was withdrawn");
          message.beforeDispatch?.();
        });
        if (accepted) await complete(recipientId, [message], "out_of_band");
        else {
          message.outOfBandDeclined = true;
          await handBack(recipientId, [message]);
        }
      } catch (error) {
        if (isWithdrawn(message) || (stopped() && isQueued(message)))
          await handBack(recipientId, [message]);
        else await discard(recipientId, [message], error);
      }
    }
  }

  /** Dispatch an urgent prompt, with the waiting messages it explicitly releases. */
  async function release(
    recipientId: string,
    ahead: Admitted[],
    stopped: () => boolean,
  ): Promise<boolean> {
    const currentProvider = beforeSwitch(ahead);
    const index = currentProvider.findIndex(isUrgent);
    const urgent = currentProvider[index];
    if (!urgent) {
      // A queued provider switch divides the queue. Promoting it at the head can run it now.
      const [first] = ahead;
      if (!first?.providerSwitch || !isUrgent(first)) return false;
      await deliver(recipientId, [first], false, stopped);
      return true;
    }
    if (urgent.promoted) {
      // A promoted switch behind this prefix waits for the turn that the prefix starts.
      for (const item of ahead.slice(currentProvider.length)) {
        if (item.promoted) item.urgency = null;
      }
      const promoted = currentProvider.filter((item) => item.promoted && isUrgent(item));
      await deliver(recipientId, promoted, false, stopped);
      return true;
    }
    const prefix = urgent.batchable ? batchablePrefix(currentProvider.slice(0, index)) : [];
    await deliver(recipientId, [...prefix, urgent], false, stopped, urgent);
    return true;
  }

  /**
   * Offer urgent prompts to the running turn, then advance a waiting queue when it is idle.
   * `ahead` is what was admitted before this step got in line.
   */
  async function advance(
    recipientId: string,
    inbox: Inbox,
    ahead: Admitted[],
    stopped: () => boolean,
  ): Promise<void> {
    await Promise.allSettled(ahead.map((message) => message.saved));
    if (stopped()) return;
    const urgent = ahead.filter(isUrgent);
    if (urgent.length) {
      // A command the provider runs beside the turn replaces nothing, so it takes nothing along.
      await offerOutOfBand(recipientId, beforeSwitch(urgent), stopped);
      if (await release(recipientId, ahead.filter(isQueued), stopped)) return;
    }
    const waiting = (): boolean => inbox.phase === "waiting" && !inbox.restoring;
    if (!waiting()) return;
    const running = (): boolean => waiting() && isRunning(recipientId);
    if (running()) await offerOutOfBand(recipientId, beforeSwitch(ahead), stopped, running);
    if (waiting() && !isRunning(recipientId)) {
      const queued = ahead.filter(isQueued);
      const [head] = queued;
      if (!head) return;
      const prefix = batchablePrefix(queued);
      await deliver(recipientId, prefix.length ? prefix : [head], true, stopped);
    }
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
      if (!stopped()) await advance(recipientId, inbox, ahead, stopped);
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
    if (closed || !inbox || inbox.phase === "held" || inbox.restoring) return;
    inbox.cancelTimer();
    inbox.cancelCap();
    inbox.phase = "waiting";
    const running = isRunning(recipientId);
    if (running) inbox.cancelTimer = schedule(QUIET_MS, () => attempt(recipientId));
    const nothingToOffer = !dependencies.tryRunOutOfBand || !inbox.messages.some(isOfferable);
    if (running && nothingToOffer && !inbox.messages.some(isUrgent)) return;
    nudge(recipientId, inbox);
  }

  function emptyInbox(): Inbox {
    return {
      messages: [],
      phase: "waiting",
      restoring: false,
      cancelTimer: () => {},
      cancelCap: () => {},
      advancing: false,
      stops: 0,
    };
  }

  function admit(item: Admitted): void {
    const inbox = inboxes.get(item.recipientId) ?? emptyInbox();
    inboxes.set(item.recipientId, inbox);
    inbox.messages.push(item);
    inbox.cancelTimer();
    if (item.urgency) {
      // A steer or interrupt reserves its own place immediately.
      inbox.cancelCap();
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

  function createAdmitted(
    content: QueuedContent,
    state: Pick<Admitted, "urgency" | "held">,
    receipt: Pick<Receipt, "activeTurnBehavior" | "guidance">,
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
      outOfBandDeclined: false,
      saved: Promise.resolve(),
    };
  }

  function receiptFor(
    recipientId: string,
    activeTurnBehavior: AgentMessageBehavior,
    source: AgentPromptSource | null,
  ): Pick<Receipt, "activeTurnBehavior" | "guidance"> {
    return {
      activeTurnBehavior,
      guidance: describeAgentMessage({
        activeTurnBehavior,
        running: isRunning(recipientId),
        canSteer: Boolean(dependencies.canSteer?.(recipientId)),
        immediateWhenIdle: !source,
      }),
    };
  }

  /** The store is called before this first yields, so saved order is admission order. */
  async function save(item: Admitted): Promise<void> {
    const { recipientId, id, urgency, held } = item;
    try {
      const result = await store.enqueue({
        recipientId,
        id,
        enqueuedAt: item.enqueuedAt,
        text: item.text,
        attachments: item.attachments,
        source: item.source,
        batchable: item.batchable,
        sessionMode: item.sessionMode,
        providerSwitch: item.providerSwitch,
        unarchive: item.unarchive,
        clearPendingPermissions: item.clearPendingPermissions,
        fingerprint: item.fingerprint,
        urgency,
        held,
      });
      if (result.status === "conflict") throw new Error("agent_request_key_conflict");
      if (result.status === "full")
        throw new Error(`Agent ${recipientId} already has ${result.limit} queued messages`);
      // A dispatch the store never saw removed already reached the recipient.
      if (result.status === "duplicate" && result.record.state === "dispatching")
        claim(item, "turn_started");
      changed(recipientId);
    } catch (error) {
      fail(item, error);
      throw error;
    }
  }

  function join(riders: Ready[], direct: DirectPrompt): JoinedPrompt {
    if (!riders.length) {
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
    const queued = messagesOf(riders);
    return {
      prompt: combine([...riders.map(envelopeEntry), own.prompt]),
      uploadedImages: [...uploadedImagesOf(riders), ...(direct.uploadedImages ?? [])],
      messageId: own.messageId,
      sessionMode:
        direct.sessionMode ?? queued.findLast((message) => message.sessionMode)?.sessionMode,
      unarchive: direct.unarchive !== false || queued.some((message) => message.unarchive),
    };
  }

  /**
   * Messages that rode a direct prompt are delivered when the provider admits that prompt.
   * Until it answers, nothing later may pass them.
   */
  async function ride(
    recipientId: string,
    riders: Admitted[],
    result: PromptDispatchResult,
  ): Promise<boolean> {
    if (result.disposition === "turn_started") {
      try {
        await (dependencies.awaitStart?.(recipientId, result.started) ?? result.started);
      } catch {
        // The provider rejected the prompt that carried them. They go again, in their place.
        await handBack(recipientId, riders);
        return false;
      }
    }
    await complete(recipientId, riders, result.disposition);
    return true;
  }

  /**
   * The stopped recipient stays stopped. Pending steers and interrupts wait with the queue.
   */
  function hold(recipientId: string, inbox: Inbox): void {
    inbox.cancelTimer();
    inbox.cancelCap();
    inbox.phase = "held";
    inbox.stops++;
    for (const message of inbox.messages) {
      message.urgency = null;
      message.held = true;
    }
    void write(store.markHeld(recipientId), recipientId);
  }

  /** A person's new prompt permanently releases the messages held by the previous Stop. */
  function reopen(recipientId: string, messages: Admitted[]): void {
    const inbox = inboxes.get(recipientId);
    if (!inbox) return;
    const held = messages.filter((message) => isQueued(message) && message.held);
    if (!held.length) return;
    const wasHeld = inbox.phase === "held";
    for (const message of held) message.held = false;
    const ids = idsOf(held);
    if (wasHeld) inbox.phase = "waiting";
    void write(store.markUnheld(recipientId, ids), recipientId, ids);
    // The turn may already have ended while its start and the queue batch were being confirmed.
    if (wasHeld) attempt(recipientId);
  }

  /** Without a message admitted since the Stop, the queue is held again. */
  function holdIfNothingReopensIt(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (inbox?.messages.every((message) => message.held)) hold(recipientId, inbox);
  }

  /** Settle the dispatches a crash or shutdown interrupted, from what the history shows. */
  async function reconcile(recipientId: string, interrupted: Admitted[]): Promise<void> {
    let history: readonly AgentTimelineItem[] = [];
    try {
      history = (await dependencies.readHistory?.(recipientId)) ?? [];
    } catch (error) {
      // Without a history, send again: a repeat is recoverable and a lost message is not.
      report(error, recipientId, idsOf(interrupted));
    }
    const queued = interrupted.filter(isQueued);
    const submitted = findSubmitted(history, queued);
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
    if (closed || inboxes.get(recipientId) !== inbox) return;
    if (inbox.messages.some(isUrgent)) lineUp(recipientId, inbox);
    else attempt(recipientId);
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
      ({ seq: _seq, state: _state, dispatchAttemptedAt: _at, ...record }) =>
        createAdmitted(
          record,
          { urgency: record.urgency, held: record.held },
          receiptFor(recipientId, record.urgency ?? "queue", record.source),
        ),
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

  return {
    async start({ waitForResume } = {}) {
      const queues = new Map<string, PersistedQueuedMessage[]>();
      for (const record of await store.listAll()) {
        const queue = queues.get(record.recipientId) ?? [];
        queue.push(record);
        queues.set(record.recipientId, queue);
      }
      for (const [recipientId, records] of queues) {
        const status = (await dependencies.recipientStatus?.(recipientId)) ?? "active";
        const purged = records.filter(
          (record) => status === "deleted" || (status === "archived" && !record.unarchive),
        );
        if (purged.length) {
          await store.remove(
            recipientId,
            purged.map((record) => record.id),
          );
          for (const record of purged) await announceWithdrawn(recipientId, record.id);
        }
        restore(
          recipientId,
          records.filter((record) => !purged.includes(record)),
          waitForResume,
        );
      }
    },
    async enqueue(message) {
      if (closed) throw new Error("Agent message delivery is closed");
      const { recipientId, fingerprint } = message;
      const attachments = [...(message.attachments ?? [])];
      if (!message.text.trim() && !attachments.length) throw new Error("Agent message is empty");
      const id = message.messageId ?? randomUUID();
      const queued = inboxes.get(recipientId)?.messages.find((entry) => entry.id === id);
      if (queued) {
        if (queued.fingerprint !== fingerprint) throw new Error("agent_request_key_conflict");
        await queued.saved;
        return queued.receipt;
      }
      const activeTurnBehavior = message.activeTurnBehavior ?? "queue";
      const source = message.source ?? null;
      const item = createAdmitted(
        {
          recipientId,
          id,
          enqueuedAt: new Date().toISOString(),
          text: message.text,
          attachments,
          source,
          batchable: message.batchable ?? (activeTurnBehavior === "queue" && source !== null),
          sessionMode: message.sessionMode,
          providerSwitch: message.providerSwitch,
          unarchive: message.unarchive !== false,
          clearPendingPermissions: message.clearPendingPermissions === true,
          fingerprint,
        },
        { urgency: activeTurnBehavior === "queue" ? null : activeTurnBehavior, held: false },
        receiptFor(recipientId, activeTurnBehavior, source),
      );
      item.beforeDispatch = message.beforeDispatch;
      item.onDispatch = message.onDispatch;
      item.saved = save(item);
      item.saved.catch(() => undefined);
      // Its place is taken now, so a Stop or a prompt sent during the write finds it.
      if (item.state === "queued") admit(item);
      await item.saved;
      announceEnqueued(recipientId, id, source);
      return item.receipt;
    },
    sendDirect<Result extends PromptDispatchResult>(
      direct: DirectPrompt,
      send: (joined: JoinedPrompt) => Promise<Result>,
    ): Promise<Result> {
      const { recipientId } = direct;
      const isNewPrompt = !closed && !direct.resumesTurn && !isCommand(direct.prompt);
      const inbox = inboxes.get(recipientId);
      const queued = [...(inbox?.messages ?? [])];
      const held = isNewPrompt && !direct.source ? queued.filter((message) => message.held) : [];
      const stopped = inbox ? watchForStop(inbox) : () => false;
      return new Promise<Result>((resolve, reject) => {
        run(recipientId, async () => {
          let riders: Admitted[] = [];
          let result: Result;
          try {
            const waiting = isNewPrompt && !stopped() ? queued.filter(isQueued) : [];
            let ahead: Admitted[] = [];
            if (direct.switchesProvider) ahead = beforeSwitch(waiting);
            else if (direct.batchable) ahead = batchablePrefix(waiting);
            const dispatching = await markDispatching(
              recipientId,
              await prepare(recipientId, ahead),
            );
            riders = messagesOf(dispatching);
            for (const message of riders) message.state = "claimed";
            for (const message of riders) message.beforeDispatch?.();
            result = await send(join(dispatching, direct));
          } catch (error) {
            await handBack(recipientId, riders);
            reject(error);
            return;
          }
          resolve(result);
          if (!riders.length && !held.length) return;
          const accepted = await ride(recipientId, riders, result);
          if (accepted && !stopped() && !closed && held.length) reopen(recipientId, held);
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
      const before = inboxes.get(recipientId);
      const stopped = before ? watchForStop(before) : () => false;
      const result = await store.promote(recipientId, messageId, urgency);
      if (result.status !== "promoted") return result.status;
      changed(recipientId);
      const inbox = inboxes.get(recipientId);
      // A Stop that arrived during the write holds the queue it just released.
      if (!inbox || stopped()) return "promoted";
      const promoted = new Set(result.promoted.map((record) => record.id));
      for (const message of inbox.messages) {
        if (!promoted.has(message.id)) continue;
        message.urgency = urgency;
        message.promoted = true;
        message.held = false;
      }
      inbox.cancelTimer();
      inbox.cancelCap();
      inbox.phase = "waiting";
      lineUp(recipientId, inbox);
      return "promoted";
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
    hasPending(recipientId) {
      const inbox = inboxes.get(recipientId);
      return inbox !== undefined && inbox.phase !== "held";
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
      for (const inbox of inboxes.values()) {
        inbox.cancelTimer();
        inbox.cancelCap();
      }
      closing = drain();
      return closing;
    },
  };
}
