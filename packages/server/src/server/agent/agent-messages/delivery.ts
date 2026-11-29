import {
  AgentTurnBusyError,
  AgentTurnChangedError,
  type PromptDispatchDisposition,
  type PromptDispatchResult,
} from "../agent-prompt.js";
import { randomUUID } from "node:crypto";
import type { UploadedImage } from "@getpaseo/protocol/agent-types";
import type { AgentPromptInput, AgentPromptContentBlock } from "../agent-sdk-types.js";
import { envelopeMessage, prepareAgentMessage, type AgentPromptSource } from "./envelope.js";
import { describeAgentMessage, type AgentMessageBehavior } from "./guidance.js";
import type { PendingInboxStore } from "./pending-inbox-store.js";

/** A message's quiet window closes this long after the latest arrival. */
const QUIET_MS = 2000;
/** Steady arrivals cannot keep a quiet window open longer than this. */
const MAX_COLLECTING_MS = 10_000;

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
  let closed = false;
  let closing: Promise<void> | undefined;

  const isRunning = (recipientId: string): boolean =>
    Boolean(dependencies.isRunning?.(recipientId));
  const isHeld = (recipientId: string): boolean => inboxes.get(recipientId)?.phase === "held";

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
      return messages.map((message) => ({
        recipientId,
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
      }));
    }).flat();
    store.save(pending);
    persistenceDirty = false;
  }

  function persistAfterTransition(excluded: readonly Admitted[] = []): void {
    try {
      persist(excluded);
    } catch (error) {
      // A provider admission or Stop has already happened. Keep its live state authoritative.
      persistenceDirty = true;
      store?.reportWriteFailure(error);
    }
  }

  /** Tells whether a Stop has reached the recipient since this call. */
  function watchForStop(inbox: Inbox): () => boolean {
    const seen = inbox.stops;
    return () => inbox.stops !== seen;
  }

  function requestFor(
    recipientId: string,
    messages: Admitted[],
    idleOnly: boolean,
    stopped: () => boolean,
  ): DispatchRequest {
    return {
      recipientId,
      idleOnly,
      admit() {
        if (messages.some(isWithdrawn) || stopped()) return false;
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

  function claim(
    messages: Admitted[],
    disposition: PromptDispatchDisposition,
    request: DispatchRequest,
  ): void {
    persistAfterTransition(messages);
    for (const message of messages) settle(message, "claimed");
    for (const message of messages) {
      try {
        message.onDispatch?.(disposition);
      } catch (error) {
        dependencies.onError(error, request);
      }
      message.resolve(disposition);
    }
  }

  /** A dispatch that did not happen leaves its messages queued, each still in its place. */
  function handBack(messages: Admitted[]): void {
    for (const message of messages) if (message.state === "claimed") message.state = "queued";
  }

  function fail(message: Admitted, error: unknown): void {
    settle(message, "rejected");
    message.reject(error);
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
        if (closed && store) {
          handBack(messages);
        } else {
          persistAfterTransition(messages);
          for (const message of messages) fail(message, error);
        }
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
        if (closed && store) {
          handBack([message]);
        } else {
          persistAfterTransition([message]);
          fail(message, error);
        }
        dependencies.onError(error, request);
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
      if (!paused && (!closed || !store) && !stopped())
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
    if (paused || !inbox || inbox.phase === "held") return;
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
    };
    inboxes.set(item.recipientId, inbox);
    inbox.messages.push(item);
    return inbox;
  }

  function admit(item: Admitted): void {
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
   * Messages that rode a direct prompt are delivered when the provider admits that prompt.
   * Until it answers, nothing later may pass them.
   */
  async function ride(riders: Admitted[], result: PromptDispatchResult): Promise<void> {
    if (!riders.length) return;
    const { recipientId } = riders[0]!;
    if (result.disposition === "turn_started") {
      try {
        await (dependencies.awaitStart?.(recipientId, result.started) ?? result.started);
      } catch {
        // The provider rejected the prompt that carried them. They go again, in their place.
        handBack(riders);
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
    };
  }

  const restored = new Map<string, Admitted[]>();
  for (const entry of store?.load() ?? []) {
    const item = createAdmitted(entry, entry.admittedAt, entry.held);
    const inbox = addToInbox(item);
    const items = restored.get(entry.recipientId);
    if (items) items.push(item);
    else {
      restored.set(entry.recipientId, [item]);
      if (entry.held && !entry.releasedAfterStop) inbox.phase = "held";
    }
    if (!entry.held || entry.releasedAfterStop) inbox.phase = "waiting";
  }

  function resumePending(canReplay?: (recipientId: string) => boolean): void {
    if (closed) return;
    paused = false;
    const dropped: Admitted[] = [];
    for (const [recipientId, items] of restored) {
      if (canReplay && !canReplay(recipientId)) dropped.push(...items);
    }
    restored.clear();
    if (dropped.length) {
      persistAfterTransition(dropped);
      for (const item of dropped) {
        if (inboxes.get(item.recipientId)?.messages.includes(item))
          fail(item, new Error("Pending agent message recipient is unavailable"));
      }
    }
    for (const [recipientId, inbox] of inboxes) {
      if (inbox.phase === "held") continue;
      if (inbox.messages.some(isUrgent)) lineUp(recipientId, inbox);
      else attempt(recipientId);
    }
  }

  const unsubscribe = dependencies.subscribe?.((recipientId) => {
    if (inboxes.get(recipientId)?.phase === "waiting" && !isRunning(recipientId))
      attempt(recipientId);
  });
  const unsubscribeStop = dependencies.onStop?.((recipientId) => {
    const inbox = inboxes.get(recipientId);
    if (!inbox) return;
    hold(inbox);
    persistAfterTransition();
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
    enqueue(message) {
      if (closed) throw new Error("Agent message delivery is closed");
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
          let result: Result;
          try {
            for (const message of riders) message.beforeDispatch?.();
            result = await send(join(riders, direct));
          } catch (error) {
            handBack(riders);
            reject(error);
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
      for (const [recipientId, inbox] of inboxes) {
        inbox.cancelTimer();
        inbox.cancelCap();
        if (store && (paused || inbox.phase === "held")) continue;
        if (!store) inbox.phase = "waiting";
        // Read the queue after the operation in flight returns any undelivered messages.
        run(recipientId, async () => {
          for (const group of modeGroups(inbox.messages.filter(isQueued))) {
            if (store && isRunning(recipientId)) return;
            await deliver(recipientId, group, !!store, () => false).catch(() => undefined);
            if (store && group.some(isQueued)) return;
          }
        });
      }
      closing = Promise.allSettled(releasing.values()).then(() => {
        if (persistenceDirty) persistAfterTransition();
        return undefined;
      });
      return closing;
    },
  };
}
