import {
  AgentTurnBusyError,
  AgentTurnChangedError,
  AgentTurnStartRejectedError,
  ArchivedAgentMessageError,
  type PromptDispatchDisposition,
  type PromptDispatchResult,
} from "../agent-prompt.js";
import { randomUUID } from "node:crypto";
import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import type {
  AgentAttachment,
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
  /** The sender's identity for retries of `messageId`. Another value under that id conflicts. */
  fingerprint?: string;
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
  /** A Stop found it in the queue. It waits for a prompt admitted after that Stop. */
  held: boolean;
  outOfBandDeclined: boolean;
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
interface Dependencies {
  /** Holds every admitted message until the provider takes it. */
  store: AgentMessageQueueStore;
  /** Where uploaded image attachments are read from at dispatch. */
  paseoHome?: string;
  /** Recipient state for startup recovery and admission of messages that do not unarchive. */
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
   * end; a steer or an interrupt releases at once, with everything queued before it.
   */
  enqueue(message: Message): Promise<AgentMessageReceipt>;
  /**
   * Send a prompt that does not wait its turn. Compatible messages admitted before it go ahead
   * of it in the same provider prompt, so none starts a turn of its own afterwards. When a
   * boundary (conflicting session mode, queued non-agent command, or provider switch) prevents
   * coalescing, the prompt is queued behind those messages and releases the first group at once.
   * A direct command or restart-resume travels alone.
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

function boundaryOfDirect(input: {
  direct: DirectPrompt;
  includeProviderSwitch: boolean;
}): DispatchBoundary {
  return {
    prompt: input.direct.prompt,
    source: input.direct.source,
    sessionMode: input.direct.sessionMode,
    ...(input.includeProviderSwitch ? { providerSwitch: input.direct.providerSwitch } : {}),
  };
}

function modeGroups(messages: readonly Admitted[]): Admitted[][] {
  return dispatchGroups({ entries: messages, boundaryOf: boundaryOfAdmitted });
}

function canCoalesceDirect(input: { ahead: readonly Admitted[]; direct: DirectPrompt }): boolean {
  // A direct provider switch only carries a Stop-held queue when every held message has no
  // explicit sessionMode and the switch itself requests no mode override. Any unheld message
  // or explicit mode belongs to the current provider and must not move across providers.
  const carriesHeldSwitch =
    Boolean(input.direct.providerSwitch) &&
    !input.direct.providerSwitch?.modeId &&
    input.direct.sessionMode === undefined &&
    input.ahead.length > 0 &&
    input.ahead.every((message) => message.held && message.sessionMode === undefined);
  const entries: DispatchBoundary[] = [
    ...input.ahead.map(boundaryOfAdmitted),
    boundaryOfDirect({ direct: input.direct, includeProviderSwitch: !carriesHeldSwitch }),
  ];
  return dispatchGroups({ entries, boundaryOf: (entry) => entry }).length <= 1;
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
    activeTurnBehavior?: QueuedMessageUrgency,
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
      activeTurnBehavior:
        activeTurnBehavior ??
        (messages.some((message) => message.urgency === "interrupt") ? "interrupt" : "steer"),
      // Every message in a batch belongs to one compatible mode group.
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

  /** A refused start puts the messages back and waits for the next prompt. */
  async function holdAfterRefusedStart(
    recipientId: string,
    messages: Admitted[],
    error: AgentTurnStartRejectedError,
  ): Promise<void> {
    await handBack(recipientId, messages);
    const inbox = inboxes.get(recipientId);
    if (inbox) hold(recipientId, inbox);
    report(error, recipientId, idsOf(messages));
  }

  /** Dispatch one batch. A batch that finds the recipient stopped, or busy when idle-only, stays queued. */
  async function deliver(
    recipientId: string,
    batch: Admitted[],
    idleOnly: boolean,
    stopped: () => boolean,
    activeTurnBehavior?: QueuedMessageUrgency,
  ): Promise<void> {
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
      const request = requestFor(recipientId, dispatching, idleOnly, stopped, activeTurnBehavior);
      let disposition: PromptDispatchDisposition;
      try {
        for (const message of messages) message.beforeDispatch?.();
        disposition = await dependencies.dispatch(request);
      } catch (error) {
        if (error instanceof ArchivedAgentMessageError)
          return withdrawArchived(recipientId, messages, error);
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
        if (error instanceof AgentTurnStartRejectedError)
          return holdAfterRefusedStart(recipientId, messages, error);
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
        // An archived recipient can still have a live session while archive cleanup runs.
        // Leave this candidate for normal dispatch, where a human message can carry it.
        const archived =
          !request.unarchive && (await dependencies.recipientStatus?.(recipientId)) === "archived";
        const accepted =
          !archived &&
          (await tryRunOutOfBand(request, () => {
            if (!request.admit()) throw new Error("Queued agent message was withdrawn");
            message.beforeDispatch?.();
          }));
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
  ): Promise<boolean> {
    const last = ahead.findLastIndex(isUrgent);
    if (last < 0) return false;
    const released = ahead.slice(0, last + 1).filter(isQueued);
    const [first] = released;
    if (!first) return false;
    // Only releasing the switch itself replaces the running turn with it.
    if (first.providerSwitch && !isUrgent(first)) return false;
    const now = first.providerSwitch ? [first] : (modeGroups(released)[0] ?? []);
    const behavior: QueuedMessageUrgency = released.some(
      (message) => message.urgency === "interrupt",
    )
      ? "interrupt"
      : "steer";
    // The rest follows when the turn these start ends. Persist the downgrade before dispatching
    // so a daemon restart while the first group runs does not revive consumed urgency.
    const deferred = released.slice(now.length);
    if (deferred.length) {
      for (const message of deferred) message.urgency = null;
      const deferredIds = idsOf(deferred);
      await write(store.clearUrgency(recipientId, deferredIds), recipientId, deferredIds);
    }
    await deliver(recipientId, now, false, stopped, behavior);
    return true;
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
    await Promise.allSettled(ahead.map((message) => message.saved));
    if (stopped()) return;
    const urgent = ahead.filter(isUrgent);
    if (urgent.length) {
      // A command the provider runs beside the turn replaces nothing, so it takes nothing along.
      await offerOutOfBand(recipientId, beforeSwitch(urgent), stopped);
      if (await release(recipientId, ahead, stopped)) return;
    }
    const waiting = (): boolean => inbox.phase === "waiting" && !inbox.restoring;
    if (!waiting()) return;
    const running = (): boolean => waiting() && isRunning(recipientId);
    if (running()) await offerOutOfBand(recipientId, beforeSwitch(ahead), stopped, running);
    // Later mode groups stay queued for the turn ends that follow.
    if (waiting() && !isRunning(recipientId))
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
    if (running && nothingToOffer) return;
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

  function admit(item: Admitted, insertBeforeId?: string): void {
    const inbox = inboxes.get(item.recipientId) ?? emptyInbox();
    inboxes.set(item.recipientId, inbox);
    const insertIndex = insertBeforeId
      ? inbox.messages.findIndex((entry) => entry.id === insertBeforeId)
      : -1;
    if (insertIndex >= 0) inbox.messages.splice(insertIndex, 0, item);
    else inbox.messages.push(item);
    inbox.cancelTimer();
    if (item.urgency) {
      // A steer or an interrupt does not wait: it closes the window and takes the queue along. Its place
      // is reserved now, so a prompt admitted after it cannot take it away.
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
      outOfBandDeclined: false,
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
        running: isRunning(recipientId),
        canSteer: Boolean(dependencies.canSteer?.(recipientId)),
        immediateWhenIdle: !source,
      }),
    };
  }

  async function requireActivePeerRecipient(recipientId: string): Promise<void> {
    const status = await dependencies.recipientStatus?.(recipientId);
    if (status === "archived") throw new ArchivedAgentMessageError(recipientId);
    if (status === "deleted") throw new Error(`Agent ${recipientId} not found`);
  }

  async function verifySavedPeer(item: Admitted): Promise<void> {
    try {
      if (dependencies.recipientStatus) await requireActivePeerRecipient(item.recipientId);
      if (isWithdrawn(item)) throw new ArchivedAgentMessageError(item.recipientId);
    } catch (error) {
      item.persisted = false;
      await store.remove(item.recipientId, [item.id]);
      throw error;
    }
  }

  /** Save in inbox order, after resolving attachments and checking peer eligibility. */
  async function save(
    item: Admitted,
    insertBeforeId?: string,
    resolveAttachments?: () => Promise<AgentAttachment[]>,
  ): Promise<void> {
    const { recipientId, id } = item;
    try {
      if (resolveAttachments) {
        item.attachments = [...(await resolveAttachments())];
      }
      if (!item.unarchive && dependencies.recipientStatus) {
        await requireActivePeerRecipient(recipientId);
      }
      // A Stop, withdrawal, or archive can remove the item while attachments or state are read.
      if (isWithdrawn(item) || item.state === "rejected") {
        throw new DOMException("Agent message withdrawn", "AbortError");
      }
      if (!item.text.trim() && !item.attachments.length) {
        throw new Error("Agent message is empty");
      }
      const inboxMessages = inboxes.get(recipientId)?.messages ?? [];
      const itemIndex = inboxMessages.indexOf(item);
      const nextPersistedId =
        itemIndex >= 0
          ? inboxMessages.slice(itemIndex + 1).find((entry) => entry.persisted)?.id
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
      if (!item.unarchive) await verifySavedPeer(item);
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
  ): Promise<void> {
    if (!riders.length) return;
    if (result.disposition === "turn_started") {
      try {
        await (dependencies.awaitStart?.(recipientId, result.started) ?? result.started);
      } catch {
        // The provider rejected the prompt that carried them. They go again, in their place.
        return handBack(recipientId, riders);
      }
    }
    await complete(recipientId, riders, result.disposition);
  }

  /**
   * The stopped recipient stays stopped. Its queue, steers and interrupts included, goes with whatever
   * prompts it next.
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

  /** A prompt admitted after a Stop releases what it left in the queue. */
  function reopen(recipientId: string, messages: Admitted[]): void {
    const inbox = inboxes.get(recipientId);
    if (inbox?.phase !== "held") return;
    for (const message of messages) message.held = false;
    inbox.phase = "waiting";
  }

  /** Without a message admitted since the Stop, the queue is held again. */
  function holdIfNothingReopensIt(recipientId: string): void {
    const inbox = inboxes.get(recipientId);
    if (inbox?.messages.every((message) => message.held)) hold(recipientId, inbox);
  }

  async function readRecoveryHistory(
    recipientId: string,
    interrupted: readonly { id: string }[],
  ): Promise<readonly AgentTimelineItem[]> {
    try {
      return (await dependencies.readHistory?.(recipientId)) ?? [];
    } catch (error) {
      report(
        error,
        recipientId,
        interrupted.map(({ id }) => id),
      );
      return [];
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
      ({ seq: _seq, state: _state, dispatchAttemptedAt: _at, ...record }) => {
        const item = createAdmitted(
          record,
          { urgency: record.urgency, held: record.held },
          receiptFor(recipientId, record.urgency ?? "queue", record.source),
        );
        item.persisted = true;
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
    if (message.unarchive === false && !resolveAttachments && dependencies.recipientStatus) {
      await requireActivePeerRecipient(recipientId);
    }
    const attachments = [...(message.attachments ?? [])];
    if (!message.text.trim() && !attachments.length && !resolveAttachments) {
      throw new Error("Agent message is empty");
    }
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
      // rather than coalescing with itself or interrupting the turn ahead of it.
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
      // Its place in line is decided now: what is queued goes with it, what comes later follows.
      // A queued provider switch, and what follows it, waits for the turn this prompt starts.
      const takesQueue = !closed && !direct.resumesTurn && !isCommand(direct.prompt);
      const inbox = inboxes.get(recipientId);
      const queued = takesQueue ? [...(inbox?.messages ?? [])] : [];
      const ahead = beforeSwitch(queued);
      const behind = queued.slice(ahead.length);
      const stopped = inbox ? watchForStop(inbox) : () => false;

      // When queued messages ahead of this prompt cross a boundary (conflicting sessionMode or
      // queued non-agent command), insert this prompt immediately after `ahead` with urgency so
      // the earlier group runs first under its own mode and this prompt follows on its own turn
      // before any queued provider switch or later arrival.
      if (takesQueue && !canCoalesceDirect({ ahead: ahead.filter(isQueued), direct })) {
        const receipt = await enqueueDirect({ direct, insertBeforeId: behind[0]?.id });
        return { disposition: "queued", receipt };
      }

      return new Promise<DirectSendResult<Result>>((resolve, reject) => {
        run(recipientId, async () => {
          let riders: Admitted[] = [];
          let result: Result;
          try {
            const pending = closed ? [] : await prepare(recipientId, ahead);
            if (
              !closed &&
              takesQueue &&
              !canCoalesceDirect({ ahead: messagesOf(pending), direct })
            ) {
              const aheadSet = new Set(ahead);
              const insertBeforeId = inboxes
                .get(recipientId)
                ?.messages.find((entry) => !aheadSet.has(entry))?.id;
              const receipt = await enqueueDirect({ direct, insertBeforeId });
              resolve({ disposition: "queued", receipt });
              return;
            }
            const dispatching = await markDispatching(recipientId, pending);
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
          await ride(recipientId, riders, result);
          if (behind.length && !stopped()) reopen(recipientId, behind);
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
