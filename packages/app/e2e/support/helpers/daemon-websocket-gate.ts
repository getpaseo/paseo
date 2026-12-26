import { expect, type Page, type WebSocketRoute } from "@playwright/test";
import {
  decodeTerminalStreamFrame,
  TerminalStreamOpcode,
} from "@getpaseo/protocol/binary-frames/terminal-wire";
import { daemonWsRoutePattern, wsRoutePatternForPort } from "./daemon-port";
import { createWsFrameAssembler, sendWsFrames } from "./ws-frames";

export interface DirectoryBootstrapCounts {
  agents: number;
  workspaces: number;
}

export interface DirectoryRequestStartCounts {
  subscribed: DirectoryBootstrapCounts;
  unsubscribed: DirectoryBootstrapCounts;
  total: DirectoryBootstrapCounts;
}

export interface ClientRequest {
  type?: unknown;
  requestId?: unknown;
  query?: unknown;
  config?: unknown;
  workspaceId?: unknown;
  workspaceIds?: unknown;
  filter?: { archivedOnly?: unknown };
  direction?: unknown;
  subscribe?: unknown;
  page?: { cursor?: unknown };
  payload?: unknown;
  mode?: unknown;
  path?: unknown;
  cwd?: unknown;
  agentId?: unknown;
  messageId?: unknown;
  text?: unknown;
  activeTurnBehavior?: unknown;
}

export type ClientRequestRouteDecision = "answer" | "refuse" | "hold";

interface ClientRequestReply {
  type: "session";
  message: {
    type: string;
    payload: Record<string, unknown>;
  };
}

type InternalClientRequestRouteDecision =
  | ClientRequestRouteDecision
  | { reply: ClientRequestReply }
  | { close: { code: number; reason: string } };

export interface ClientRequestRouteHandle {
  /** Number of requests currently buffered by this route. */
  heldCount(): number;
  /** Releases held requests onto the server and returns their non-null request IDs. */
  release(): string[];
  /** Stops matching new requests on this route. */
  remove(): void;
  /** Resolves once at least one held request (optionally carrying a `requestId`) is buffered. */
  waitForHeldRequest(options?: { requireRequestId?: boolean }): Promise<void>;
  /** Resolves once the server reply for `requestId` has been forwarded to the browser socket. */
  waitForResponse(requestId: string): Promise<void>;
}

interface HeldClientRequest {
  requestId: string | null;
  send: () => void;
  /** Answers the request with a host error; the host never sees it. */
  refuse: (error: string) => void;
}

interface ClientRequestRouteRule {
  decide: (request: ClientRequest) => InternalClientRequestRouteDecision | null;
  error: string;
  once?: boolean;
  onMatch?: () => void;
  held: HeldClientRequest[];
  heldWaiters: Set<() => void>;
}

interface ServerMessage {
  type?: unknown;
  payload?: {
    initial?: {
      path?: unknown;
    };
    version?: {
      status?: unknown;
      path?: unknown;
    };
  };
}

interface HeldAgentUpdate {
  agentId: string;
  status: string;
}

interface HeldServerMessage {
  browser: WebSocketRoute;
  frames: Array<string | Buffer>;
  text: string | null;
  key: string;
  agentStreamFollowers: Array<Array<string | Buffer>>;
  blockedAgentId?: string;
}

interface PendingServerMessageHold {
  matches: (message: ClientRequest | null) => boolean;
  blockAgentStreamFollowers?: boolean;
  keepHolding?: boolean;
}

function decodeSessionMessage(
  text: string | null,
): { envelope: { type?: unknown; message?: ClientRequest }; message: ClientRequest } | null {
  if (text === null) return null;
  try {
    const envelope = JSON.parse(text) as {
      type?: unknown;
      message?: ClientRequest;
    };
    const message = (envelope.message ?? envelope) as ClientRequest;
    return { envelope, message };
  } catch {
    return null;
  }
}

function readSessionMessage(text: string | null): ClientRequest | null {
  return decodeSessionMessage(text)?.message ?? null;
}

function readClientRequest(text: string | null): ClientRequest | null {
  if (text === null) return null;
  try {
    const envelope = JSON.parse(text) as {
      type?: unknown;
      message?: ClientRequest;
    };
    return envelope.type === "session" ? (envelope.message ?? null) : envelope;
  } catch {
    return null;
  }
}

function directoryForRequest(request: ClientRequest): keyof DirectoryBootstrapCounts | null {
  if (request.page?.cursor) return null;
  if (request.type === "fetch_agents_request") return "agents";
  if (request.type === "fetch_workspaces_request") return "workspaces";
  return null;
}

function stripAssistantMessageId(
  text: string | null,
  enabled: boolean,
  messageType: unknown,
): string | null {
  if (!enabled || messageType !== "agent_stream" || text === null) return null;
  const envelope = JSON.parse(text) as {
    message?: { payload?: { event?: { type?: unknown; item?: Record<string, unknown> } } };
    payload?: { event?: { type?: unknown; item?: Record<string, unknown> } };
  };
  const event = (envelope.message?.payload ?? envelope.payload)?.event;
  if (event?.type !== "timeline" || event.item?.type !== "assistant_message") return null;
  delete event.item.messageId;
  return JSON.stringify(envelope);
}

function stripCanonicalSubmittedPrompts(
  text: string | null,
  enabled: boolean,
  messageType: unknown,
): string | null {
  if (!enabled || messageType !== "status" || text === null) return null;
  const envelope = JSON.parse(text) as {
    message?: { payload?: { status?: unknown; features?: Record<string, unknown> } };
    payload?: { status?: unknown; features?: Record<string, unknown> };
  };
  const payload = envelope.message?.payload ?? envelope.payload;
  if (payload?.status !== "server_info" || !payload.features) return null;
  delete payload.features.canonicalSubmittedPrompts;
  return JSON.stringify(envelope);
}

function forceTimelineReset(text: string | null, enabled: boolean): string | null {
  if (!enabled || text === null) return null;
  const envelope = JSON.parse(text) as {
    message?: { payload?: Record<string, unknown> };
    payload?: Record<string, unknown>;
  };
  const payload = envelope.message?.payload ?? envelope.payload;
  if (!payload) return null;
  payload.epoch = `playwright-reset-${Date.now()}`;
  payload.reset = true;
  return JSON.stringify(envelope);
}

// The daemon refusal this reproduces: a Codex thread that already has an active writer.
const TIMELINE_WRITER_CONFLICT_ERROR =
  "Failed to resume Codex thread playwright-thread: thread playwright-thread already has an active writer";

function failTimelineResponse(text: string | null, agentId: string | null): string | null {
  if (!agentId || text === null) return null;
  const envelope = JSON.parse(text) as {
    message?: { payload?: Record<string, unknown> };
    payload?: Record<string, unknown>;
  };
  const payload = envelope.message?.payload ?? envelope.payload;
  if (!payload || payload.agentId !== agentId) return null;
  payload.error = TIMELINE_WRITER_CONFLICT_ERROR;
  payload.entries = [];
  return JSON.stringify(envelope);
}

function rewriteShellToolCommand(text: string | null, command: string | null): string | null {
  if (!command || text === null) return null;
  const envelope = JSON.parse(text) as {
    message?: { payload?: { event?: { type?: unknown; item?: Record<string, unknown> } } };
    payload?: { event?: { type?: unknown; item?: Record<string, unknown> } };
  };
  const event = (envelope.message?.payload ?? envelope.payload)?.event;
  if (event?.type !== "timeline" || event.item?.type !== "tool_call") return null;
  const detail = event.item.detail;
  if (!detail || typeof detail !== "object" || (detail as { type?: unknown }).type !== "shell") {
    return null;
  }
  (detail as { command?: unknown }).command = command;
  return JSON.stringify(envelope);
}

function readAgentStreamEventType(message: ClientRequest | null): string | null {
  if (message?.type !== "agent_stream" || !message.payload || typeof message.payload !== "object") {
    return null;
  }
  const event = (message.payload as { event?: { type?: unknown } }).event;
  return typeof event?.type === "string" ? event.type : null;
}

function readAgentStreamAgentId(message: ClientRequest | null): string | null {
  if (message?.type !== "agent_stream" || !message.payload || typeof message.payload !== "object") {
    return null;
  }
  const agentId = (message.payload as { agentId?: unknown }).agentId;
  return typeof agentId === "string" ? agentId : null;
}

function readAgentStreamTimelineItem(
  message: ClientRequest | null,
): { type?: unknown; text?: unknown } | null {
  if (message?.type !== "agent_stream" || !message.payload || typeof message.payload !== "object") {
    return null;
  }
  const event = (
    message.payload as { event?: { type?: unknown; item?: { type?: unknown; text?: unknown } } }
  ).event;
  return event?.type === "timeline" && event.item && typeof event.item === "object"
    ? event.item
    : null;
}

function readAgentStreamItemType(message: ClientRequest | null): string | null {
  const item = readAgentStreamTimelineItem(message);
  return typeof item?.type === "string" ? item.type : null;
}

function matchesToolCall(
  message: ClientRequest | null,
  input: { status: string; command?: string },
): boolean {
  if (readAgentStreamItemType(message) !== "tool_call") return false;
  const event = (
    message?.payload as
      | {
          event?: { item?: { status?: unknown; detail?: { command?: unknown } } };
        }
      | undefined
  )?.event;
  return (
    event?.item?.status === input.status &&
    (input.command === undefined || event.item.detail?.command === input.command)
  );
}

function matchesShellToolCall(message: ClientRequest | null, status: string): boolean {
  if (readAgentStreamItemType(message) !== "tool_call") return false;
  const event = (
    message?.payload as
      | {
          event?: { item?: { status?: unknown; detail?: { type?: unknown } } };
        }
      | undefined
  )?.event;
  return event?.item?.status === status && event.item.detail?.type === "shell";
}

function shouldSuppressServerMessage(input: {
  message: ClientRequest | null;
  messageTypes: ReadonlySet<string>;
  agentStreamEventTypes: ReadonlySet<string>;
  agentStreamItemTypes: ReadonlySet<string>;
  suppressAgentStream: boolean;
}): boolean {
  const messageType = typeof input.message?.type === "string" ? input.message.type : null;
  if (messageType && input.messageTypes.has(messageType)) return true;
  if (input.suppressAgentStream && messageType === "agent_stream") return true;
  const itemType = readAgentStreamItemType(input.message);
  if (itemType && input.agentStreamItemTypes.has(itemType)) return true;
  const eventType = readAgentStreamEventType(input.message);
  return Boolean(eventType && input.agentStreamEventTypes.has(eventType));
}

function serverMessageKey(type: string): string {
  return `message:${type}`;
}

function agentStreamEventKey(type: string): string {
  return `agent-stream-event:${type}`;
}

function agentStreamItemKey(type: string): string {
  return `agent-stream-item:${type}`;
}

function agentStreamTextKey(agentId: string, substring: string): string {
  return `agent-stream-text:${agentId}:${substring}`;
}

function readAgentStreamAssistantText(message: ClientRequest | null): string {
  const item = readAgentStreamTimelineItem(message);
  if (item?.type !== "assistant_message") return "";
  return typeof item.text === "string" ? item.text : "";
}

function directoryListingResponseKey(directoryPath: string): string {
  return `directory-listing-response:${directoryPath}`;
}

function readDirectoryListingPath(message: ClientRequest | null): string | null {
  if (
    message?.type !== "file_explorer_response" ||
    !message.payload ||
    typeof message.payload !== "object"
  ) {
    return null;
  }
  const payload = message.payload as { mode?: unknown; path?: unknown };
  return payload.mode === "list" && typeof payload.path === "string" ? payload.path : null;
}

function matchesDirectoryListingResponse(
  message: ClientRequest | null,
  directoryPath: string,
): boolean {
  return readDirectoryListingPath(message) === directoryPath;
}

function agentUpdateKey(agentId: string, status: string): string {
  return `agent-update:${agentId}:${status}`;
}

function matchesAgentUpdate(message: ClientRequest | null, agentUpdate: HeldAgentUpdate): boolean {
  if (message?.type !== "agent_update") return false;
  const payload = message.payload;
  if (
    !payload ||
    typeof payload !== "object" ||
    (payload as { kind?: unknown }).kind !== "upsert"
  ) {
    return false;
  }
  const agent = (payload as { agent?: { id?: unknown; status?: unknown } }).agent;
  return agent?.id === agentUpdate.agentId && agent.status === agentUpdate.status;
}

function recordClientRequest(
  request: ClientRequest | null,
  clientRequestCounts: Map<string, number>,
  timelineRequestCounts: Map<string, number>,
  directoryStarts: DirectoryRequestStartCounts,
): void {
  if (typeof request?.type !== "string") return;
  clientRequestCounts.set(request.type, (clientRequestCounts.get(request.type) ?? 0) + 1);
  if (request.type === "fetch_agent_timeline_request" && typeof request.direction === "string") {
    timelineRequestCounts.set(
      request.direction,
      (timelineRequestCounts.get(request.direction) ?? 0) + 1,
    );
  }
  const directory = directoryForRequest(request);
  if (!directory) return;
  const subscription = request.subscribe === undefined ? "unsubscribed" : "subscribed";
  directoryStarts[subscription][directory] += 1;
  directoryStarts.total[directory] += 1;
}

function isFileReadRequestForPath(request: ClientRequest | null, path: string | null): boolean {
  return (
    path !== null &&
    request?.type === "file_explorer_request" &&
    request.mode === "file" &&
    request.path === path
  );
}

function readFileSubscriptionPath(message: ServerMessage | null): string | null {
  return message?.type === "fs.file.subscribe.response" &&
    typeof message.payload?.initial?.path === "string"
    ? message.payload.initial.path
    : null;
}

function createKeyedWaiters() {
  const waitersByKey = new Map<string, Set<() => void>>();
  return {
    wait(key: string): Promise<void> {
      return new Promise((resolve) => {
        let waiters = waitersByKey.get(key);
        if (!waiters) {
          waiters = new Set();
          waitersByKey.set(key, waiters);
        }
        waiters.add(resolve);
      });
    },
    notify(key: string): void {
      const waiters = waitersByKey.get(key);
      if (!waiters) return;
      waitersByKey.delete(key);
      for (const resolve of waiters) resolve();
    },
  };
}

/** Gates the shared E2E daemon, or the daemon on `port` for a spec that runs its own. */
export async function installDaemonWebSocketGate(page: Page, options: { port?: number } = {}) {
  let acceptingConnections = true;
  let reconnectWithFreshClient = false;
  let suppressAgentStream = false;
  let forceTimelineEpochReset = false;
  let stripAssistantMessageIds = false;
  let stripCanonicalSubmittedPromptsFeature = false;
  let shellToolCommandOverride: string | null = null;
  let failingTimelineAgentId: string | null = null;
  let holdingTimelineAgentId: string | null = null;
  const heldTimelineResponses: Array<() => void> = [];
  const heldTimelineResponseWaiters = new Set<() => void>();
  let holdingTerminalReplay = false;
  let heldTerminalReplayEnd = false;
  const heldTerminalFrames: Array<{ browser: WebSocketRoute; frames: Array<string | Buffer> }> = [];
  const heldTerminalReplayWaiters = new Set<() => void>();
  const holdTerminalBinaryFrames = (
    browser: WebSocketRoute,
    frames: Array<string | Buffer>,
    binary: Buffer,
  ): boolean => {
    if (!holdingTerminalReplay) return false;
    const frame = decodeTerminalStreamFrame(binary);
    if (!frame) return false;
    const isReplayFrame =
      frame.opcode === TerminalStreamOpcode.ReplayBegin ||
      frame.opcode === TerminalStreamOpcode.ReplayData ||
      frame.opcode === TerminalStreamOpcode.ReplayEnd ||
      frame.opcode === TerminalStreamOpcode.Restore;
    if (!isReplayFrame && heldTerminalFrames.length === 0) return false;
    heldTerminalFrames.push({ browser, frames });
    if (
      frame.opcode === TerminalStreamOpcode.ReplayEnd ||
      frame.opcode === TerminalStreamOpcode.Restore
    ) {
      heldTerminalReplayEnd = true;
      for (const resolve of heldTerminalReplayWaiters) resolve();
      heldTerminalReplayWaiters.clear();
    }
    return true;
  };
  const clientRequestRoutes: ClientRequestRouteRule[] = [];
  const answeredRequestIds = new Set<string>();
  const responseWaiters = createKeyedWaiters();
  const deliverServerFrames = (
    browser: WebSocketRoute,
    frames: Array<string | Buffer>,
    serverMessage: ClientRequest | null,
  ): void => {
    sendWsFrames(browser, frames);
    recordResponseRequestId(serverMessage);
    const subscribedPath = readFileSubscriptionPath(serverMessage as ServerMessage | null);
    if (subscribedPath) {
      forwardedFileSubscriptions.add(subscribedPath);
      forwardedFileSubscriptionWaiters.notify(subscribedPath);
    }
    const listingPath = readDirectoryListingPath(serverMessage);
    if (listingPath) forwardedDirectoryListingWaiters.notify(listingPath);
  };
  const answerWithHostError = (ws: WebSocketRoute, request: ClientRequest, error: string): void => {
    try {
      const errorMessage: ClientRequest = {
        type: "rpc_error",
        payload: {
          requestId: request.requestId,
          requestType: request.type,
          error,
          code: "transport",
        },
      };
      deliverServerFrames(
        ws,
        [JSON.stringify({ type: "session", message: errorMessage })],
        errorMessage,
      );
    } catch {
      activeSockets.delete(ws);
    }
  };
  const handleRoutedRequest = (
    ws: WebSocketRoute,
    server: WebSocketRoute,
    frames: Array<string | Buffer>,
    request: ClientRequest | null,
  ): boolean => {
    if (!request) return false;
    for (const rule of clientRequestRoutes) {
      const decision = rule.decide(request);
      if (!decision || decision === "answer") continue;
      if (rule.once) {
        const index = clientRequestRoutes.indexOf(rule);
        if (index >= 0) clientRequestRoutes.splice(index, 1);
      }
      rule.onMatch?.();
      if (typeof decision === "object") {
        if ("close" in decision) {
          activeSockets.delete(ws);
          void ws.close(decision.close).catch(() => undefined);
          return true;
        }
        try {
          deliverServerFrames(ws, [JSON.stringify(decision.reply)], decision.reply.message);
        } catch {
          activeSockets.delete(ws);
        }
        return true;
      }
      if (decision === "hold") {
        const requestId = typeof request.requestId === "string" ? request.requestId : null;
        rule.held.push({
          requestId,
          send: () => {
            try {
              sendWsFrames(server, frames);
            } catch {
              activeSockets.delete(ws);
            }
          },
          refuse: (error) => answerWithHostError(ws, request, error),
        });
        for (const resolve of rule.heldWaiters) resolve();
        rule.heldWaiters.clear();
        return true;
      }
      answerWithHostError(ws, request, rule.error);
      return true;
    }
    return false;
  };
  const recordResponseRequestId = (serverMessage: ClientRequest | null): void => {
    const payload = serverMessage?.payload;
    let responseRequestId: string | null = null;
    if (payload && typeof payload === "object") {
      const candidate = (payload as { requestId?: unknown }).requestId;
      if (typeof candidate === "string") responseRequestId = candidate;
    }
    if (!responseRequestId && typeof serverMessage?.requestId === "string") {
      responseRequestId = serverMessage.requestId;
    }
    if (!responseRequestId) return;
    answeredRequestIds.add(responseRequestId);
    responseWaiters.notify(responseRequestId);
  };
  const maybeRewriteHello = (server: WebSocketRoute, text: string | null): boolean => {
    if (!reconnectWithFreshClient || text === null) return false;
    const hello = readClientRequest(text);
    if (hello?.type !== "hello") return false;
    const parsed = JSON.parse(text) as { clientId?: string };
    parsed.clientId = `${parsed.clientId ?? "playwright"}-fresh-${Date.now()}`;
    reconnectWithFreshClient = false;
    server.send(JSON.stringify(parsed));
    return true;
  };
  type InternalClientRequestRouteHandle = ClientRequestRouteHandle & {
    heldCount(): number;
    refuse(error: string): void;
  };
  const addClientRequestRoute = (
    decide: (request: ClientRequest) => InternalClientRequestRouteDecision | null,
    error: string,
    routeOptions: { once?: boolean; onMatch?: () => void } = {},
  ): InternalClientRequestRouteHandle => {
    const rule: ClientRequestRouteRule = {
      decide,
      error,
      once: routeOptions.once,
      onMatch: routeOptions.onMatch,
      held: [],
      heldWaiters: new Set(),
    };
    clientRequestRoutes.push(rule);
    return {
      release(): string[] {
        const requestIds: string[] = [];
        for (const entry of rule.held.splice(0)) {
          if (entry.requestId) requestIds.push(entry.requestId);
          entry.send();
        }
        return requestIds;
      },
      refuse(reason: string): void {
        for (const entry of rule.held.splice(0)) entry.refuse(reason);
      },
      heldCount(): number {
        return rule.held.length;
      },
      remove(): void {
        const index = clientRequestRoutes.indexOf(rule);
        if (index >= 0) clientRequestRoutes.splice(index, 1);
      },
      async waitForHeldRequest(waitOptions: { requireRequestId?: boolean } = {}): Promise<void> {
        const ready = () =>
          rule.held.some((entry) => !waitOptions.requireRequestId || entry.requestId !== null);
        while (!ready()) {
          await new Promise<void>((resolve) => rule.heldWaiters.add(resolve));
        }
      },
      async waitForResponse(requestId: string): Promise<void> {
        if (answeredRequestIds.has(requestId)) return;
        await responseWaiters.wait(requestId);
      },
    };
  };
  const addOneShotClientRequestRoute = (
    matches: (request: ClientRequest) => boolean,
    decide: (request: ClientRequest) => InternalClientRequestRouteDecision,
  ): { wait: () => Promise<void> } => {
    let resolveMatched: (() => void) | undefined;
    const matched = new Promise<void>((resolve) => {
      resolveMatched = resolve;
    });
    addClientRequestRoute((request) => (matches(request) ? decide(request) : null), "", {
      once: true,
      onMatch: () => resolveMatched?.(),
    });
    return { wait: () => matched };
  };
  let heldSingleRequestRoute: InternalClientRequestRouteHandle | null = null;
  let dropConnectionServerMessageType: string | null = null;
  let onDroppedConnectionServerMessage: (() => void) | null = null;
  const maybeDropConnectionOnServerMessage = (
    ws: WebSocketRoute,
    server: WebSocketRoute,
    serverMessage: ClientRequest | null,
  ): boolean => {
    if (
      dropConnectionServerMessageType === null ||
      serverMessage?.type !== dropConnectionServerMessageType
    ) {
      return false;
    }
    dropConnectionServerMessageType = null;
    onDroppedConnectionServerMessage?.();
    onDroppedConnectionServerMessage = null;
    activeSockets.delete(ws);
    void ws.close().catch(() => undefined);
    void server.close().catch(() => undefined);
    return true;
  };
  let serverMessageTransformer: ((message: ClientRequest) => boolean) | null = null;
  const pendingServerMessageHolds = new Map<string, PendingServerMessageHold>();
  const heldServerMessages: HeldServerMessage[] = [];
  const heldServerMessageWaiters = new Set<() => void>();
  const forwardedDirectoryListingWaiters = createKeyedWaiters();
  const suppressedServerMessageTypes = new Set<string>();
  const suppressedAgentStreamEventTypes = new Set<string>();
  const suppressedAgentStreamItemTypes = new Set<string>();
  const activeSockets = new Set<WebSocketRoute>();
  let blockedConnectionCount = 0;
  let blockedConnectionCountAtDrop = 0;
  const blockedConnectionWaiters = new Set<() => void>();
  let latestServer: WebSocketRoute | null = null;
  const directoryStarts: DirectoryRequestStartCounts = {
    subscribed: { agents: 0, workspaces: 0 },
    unsubscribed: { agents: 0, workspaces: 0 },
    total: { agents: 0, workspaces: 0 },
  };
  const clientRequestCounts = new Map<string, number>();
  const clientRequests = new Map<string, ClientRequest[]>();
  const timelineRequestCounts = new Map<string, number>();
  const serverMessageCounts = new Map<string, number>();
  const agentStreamEventCounts = new Map<string, number>();
  const agentStreamItemCounts = new Map<string, number>();
  const serverMessageWaiters = new Set<() => void>();
  const forwardedFileSubscriptions = new Set<string>();
  const forwardedFileSubscriptionWaiters = createKeyedWaiters();
  const observedFileUpdates = new Set<string>();
  const fileUpdateWaiters = new Map<string, () => void>();
  let fileReadPathToHold: string | null = null;
  let heldFileReads: Array<() => void> = [];
  let resolveHeldFileRead: (() => void) | null = null;
  let heldFileReadPromise = Promise.resolve();
  let readyFileUpdatePathToHold: string | null = null;
  let heldReadyFileUpdate: (() => void) | null = null;
  let resolveHeldReadyFileUpdate: (() => void) | null = null;
  let heldReadyFileUpdatePromise = Promise.resolve();
  const recordFileUpdate = (message: ServerMessage): void => {
    if (
      message.type !== "fs.file.update" ||
      typeof message.payload?.version?.status !== "string" ||
      typeof message.payload.version.path !== "string"
    ) {
      return;
    }
    const key = `${message.payload.version.path}:${message.payload.version.status}`;
    observedFileUpdates.add(key);
    fileUpdateWaiters.get(key)?.();
    fileUpdateWaiters.delete(key);
  };

  const recordServerMessage = (message: ClientRequest | null): void => {
    const messageType = typeof message?.type === "string" ? message.type : null;
    const itemType = readAgentStreamItemType(message);
    const eventType = readAgentStreamEventType(message);
    if (messageType)
      serverMessageCounts.set(messageType, (serverMessageCounts.get(messageType) ?? 0) + 1);
    if (itemType)
      agentStreamItemCounts.set(itemType, (agentStreamItemCounts.get(itemType) ?? 0) + 1);
    if (eventType)
      agentStreamEventCounts.set(eventType, (agentStreamEventCounts.get(eventType) ?? 0) + 1);
    if (!messageType && !itemType && !eventType) return;
    for (const resolve of serverMessageWaiters) resolve();
    serverMessageWaiters.clear();
  };

  const observeFileMessage = (message: ServerMessage | null): void => {
    if (message) recordFileUpdate(message);
  };

  const holdServerMessage = (input: {
    browser: WebSocketRoute;
    frames: Array<string | Buffer>;
    text: string | null;
    parsed: ClientRequest | null;
  }): boolean => {
    const agentId = readAgentStreamAgentId(input.parsed);
    const blocked = agentId
      ? heldServerMessages.find((held) => held.blockedAgentId === agentId)
      : undefined;
    const suppressed = shouldSuppressServerMessage({
      message: input.parsed,
      messageTypes: suppressedServerMessageTypes,
      agentStreamEventTypes: suppressedAgentStreamEventTypes,
      agentStreamItemTypes: suppressedAgentStreamItemTypes,
      suppressAgentStream,
    });
    if (blocked) {
      if (!suppressed) blocked.agentStreamFollowers.push(input.frames);
      return true;
    }
    const matchedHold = Array.from(pendingServerMessageHolds).find(([, hold]) =>
      hold.matches(input.parsed),
    );
    if (!matchedHold) return suppressed;
    const [key, hold] = matchedHold;
    if (!hold.keepHolding) pendingServerMessageHolds.delete(key);
    heldServerMessages.push({
      browser: input.browser,
      frames: input.frames,
      text: input.text,
      key,
      agentStreamFollowers: [],
      blockedAgentId:
        hold.blockAgentStreamFollowers || readAgentStreamEventType(input.parsed) === "turn_started"
          ? (agentId ?? undefined)
          : undefined,
    });
    for (const resolve of heldServerMessageWaiters) resolve();
    heldServerMessageWaiters.clear();
    return true;
  };

  const holdReadyFileUpdate = (
    browser: WebSocketRoute,
    frames: Array<string | Buffer>,
    fileMessage: ServerMessage | null,
  ): boolean => {
    if (
      fileMessage?.type !== "fs.file.update" ||
      fileMessage.payload?.version?.status !== "ready" ||
      fileMessage.payload.version.path !== readyFileUpdatePathToHold ||
      heldReadyFileUpdate
    ) {
      return false;
    }
    heldReadyFileUpdate = () =>
      deliverServerFrames(browser, frames, fileMessage as ClientRequest | null);
    resolveHeldReadyFileUpdate?.();
    return true;
  };

  const rewriteServerText = (
    text: string | null,
    serverMessage: ClientRequest | null,
  ): string | null => {
    let current = text;
    let mutated = false;
    const apply = (next: string | null) => {
      if (next !== null) {
        current = next;
        mutated = true;
      }
    };
    const isTimelineResponse = serverMessage?.type === "fetch_agent_timeline_response";
    apply(stripAssistantMessageId(current, stripAssistantMessageIds, serverMessage?.type));
    apply(rewriteShellToolCommand(current, shellToolCommandOverride));
    apply(
      stripCanonicalSubmittedPrompts(
        current,
        stripCanonicalSubmittedPromptsFeature,
        serverMessage?.type,
      ),
    );
    if (isTimelineResponse) {
      apply(failTimelineResponse(current, failingTimelineAgentId));
    }
    const shouldForceTimelineReset = forceTimelineEpochReset && isTimelineResponse;
    apply(forceTimelineReset(current, shouldForceTimelineReset));
    if (shouldForceTimelineReset) forceTimelineEpochReset = false;
    if (serverMessageTransformer) {
      const target = decodeSessionMessage(current);
      if (target && serverMessageTransformer(target.message)) {
        apply(JSON.stringify(target.envelope));
      }
    }
    return mutated ? current : null;
  };

  const resolveOutboundServerMessage = (
    assembled: { text: string | null; frames: Array<string | Buffer> },
    serverMessage: ClientRequest | null,
  ) => {
    const rewrittenText = rewriteServerText(assembled.text, serverMessage);
    if (rewrittenText === null) {
      return { text: assembled.text, frames: assembled.frames, message: serverMessage };
    }
    return {
      text: rewrittenText,
      frames: [rewrittenText],
      message: decodeSessionMessage(rewrittenText)?.message ?? null,
    };
  };

  const routePattern =
    options.port === undefined
      ? daemonWsRoutePattern()
      : wsRoutePatternForPort(String(options.port));
  await page.routeWebSocket(routePattern, (ws) => {
    if (!acceptingConnections) {
      blockedConnectionCount += 1;
      for (const resolve of blockedConnectionWaiters) resolve();
      blockedConnectionWaiters.clear();
      void ws.close({ code: 1008, reason: "Blocked by reconnect test." });
      return;
    }

    activeSockets.add(ws);
    const server = ws.connectToServer();
    latestServer = server;
    const assembleClient = createWsFrameAssembler();
    const assembleServer = createWsFrameAssembler();

    ws.onMessage((raw) => {
      if (!acceptingConnections) return;
      const assembled = assembleClient(raw);
      if (!assembled) return;
      const text = assembled.text;
      if (maybeRewriteHello(server, text)) return;
      const request = readClientRequest(text);
      recordClientRequest(request, clientRequestCounts, timelineRequestCounts, directoryStarts);
      if (typeof request?.type === "string") {
        const requests = clientRequests.get(request.type) ?? [];
        requests.push(request);
        clientRequests.set(request.type, requests);
      }
      if (handleRoutedRequest(ws, server, assembled.frames, request)) return;
      if (isFileReadRequestForPath(request, fileReadPathToHold)) {
        heldFileReads.push(() => sendWsFrames(server, assembled.frames));
        resolveHeldFileRead?.();
        return;
      }
      try {
        sendWsFrames(server, assembled.frames);
      } catch {
        activeSockets.delete(ws);
      }
    });

    server.onMessage((raw) => {
      if (!acceptingConnections) return;
      const assembled = assembleServer(raw);
      if (!assembled) return;
      if (assembled.binary && holdTerminalBinaryFrames(ws, assembled.frames, assembled.binary)) {
        return;
      }
      const serverMessage = decodeSessionMessage(assembled.text)?.message ?? null;
      if (maybeDropConnectionOnServerMessage(ws, server, serverMessage)) return;
      const outbound = resolveOutboundServerMessage(assembled, serverMessage);
      const fileMessage = outbound.message as ServerMessage | null;
      observeFileMessage(fileMessage);
      const isTimelineResponse = outbound.message?.type === "fetch_agent_timeline_response";
      recordServerMessage(outbound.message);
      if (isTimelineResponse && holdingTimelineAgentId) {
        const payload = (outbound.message as { payload?: { agentId?: unknown } } | null)?.payload;
        if (payload?.agentId === holdingTimelineAgentId) {
          heldTimelineResponses.push(() =>
            deliverServerFrames(ws, outbound.frames, outbound.message),
          );
          for (const resolve of heldTimelineResponseWaiters) resolve();
          heldTimelineResponseWaiters.clear();
          return;
        }
      }
      if (
        holdServerMessage({
          browser: ws,
          frames: outbound.frames,
          text: outbound.text,
          parsed: outbound.message,
        })
      )
        return;
      if (holdReadyFileUpdate(ws, outbound.frames, fileMessage)) return;
      try {
        deliverServerFrames(ws, outbound.frames, outbound.message);
      } catch {
        activeSockets.delete(ws);
      }
    });
  });

  const sendHeldServerMessage = (heldServerMessage: HeldServerMessage): void => {
    deliverServerFrames(
      heldServerMessage.browser,
      heldServerMessage.frames,
      readSessionMessage(heldServerMessage.text),
    );
    for (const follower of heldServerMessage.agentStreamFollowers) {
      sendWsFrames(heldServerMessage.browser, follower);
    }
  };

  const releaseFirstHeldMessage = (
    predicate: (message: HeldServerMessage) => boolean,
    errorMessage: string,
  ): void => {
    const index = heldServerMessages.findIndex(predicate);
    const [heldServerMessage] = index >= 0 ? heldServerMessages.splice(index, 1) : [];
    if (!heldServerMessage) throw new Error(errorMessage);
    sendHeldServerMessage(heldServerMessage);
  };
  const waitForHeldKey = async (key: string | null): Promise<void> => {
    while (!heldServerMessages.some((message) => key === null || message.key === key)) {
      await new Promise<void>((resolve) => heldServerMessageWaiters.add(resolve));
    }
  };

  return {
    waitForFileSubscription(path: string): Promise<void> {
      if (forwardedFileSubscriptions.has(path)) return Promise.resolve();
      return forwardedFileSubscriptionWaiters.wait(path);
    },
    waitForNextFileSubscription(path: string): Promise<void> {
      return forwardedFileSubscriptionWaiters.wait(path);
    },
    waitForFileUpdate(path: string, status: "ready" | "missing" | "error"): Promise<void> {
      const key = `${path}:${status}`;
      if (observedFileUpdates.has(key)) return Promise.resolve();
      return new Promise((resolve) => fileUpdateWaiters.set(key, resolve));
    },
    getFileReadCount(path: string): number {
      return (clientRequests.get("file_explorer_request") ?? []).filter((request) =>
        isFileReadRequestForPath(request, path),
      ).length;
    },
    holdFileReads(path: string): void {
      fileReadPathToHold = path;
      heldFileReads = [];
      heldFileReadPromise = new Promise((resolve) => {
        resolveHeldFileRead = resolve;
      });
    },
    waitForHeldFileRead(): Promise<void> {
      return heldFileReadPromise;
    },
    releaseHeldFileRead(): void {
      const forwards = heldFileReads;
      heldFileReads = [];
      fileReadPathToHold = null;
      resolveHeldFileRead = null;
      for (const forward of forwards) forward();
    },
    holdNextReadyFileUpdate(path: string): void {
      readyFileUpdatePathToHold = path;
      heldReadyFileUpdate = null;
      heldReadyFileUpdatePromise = new Promise((resolve) => {
        resolveHeldReadyFileUpdate = resolve;
      });
    },
    waitForHeldReadyFileUpdate(): Promise<void> {
      return heldReadyFileUpdatePromise;
    },
    releaseHeldReadyFileUpdate(): void {
      const forward = heldReadyFileUpdate;
      heldReadyFileUpdate = null;
      readyFileUpdatePathToHold = null;
      resolveHeldReadyFileUpdate = null;
      forward?.();
    },
    async drop(): Promise<void> {
      blockedConnectionCountAtDrop = blockedConnectionCount;
      acceptingConnections = false;
      heldTerminalFrames.length = 0;
      heldTerminalReplayEnd = false;
      const sockets = Array.from(activeSockets);
      activeSockets.clear();
      await Promise.all(
        sockets.map((ws) =>
          ws.close({ code: 1008, reason: "Dropped by reconnect test." }).catch(() => undefined),
        ),
      );
    },
    async waitForBlockedConnection(): Promise<void> {
      if (blockedConnectionCount > blockedConnectionCountAtDrop) return;
      await new Promise<void>((resolve) => blockedConnectionWaiters.add(resolve));
    },
    restore(): void {
      acceptingConnections = true;
    },
    failTimelineResponses(agentId: string): void {
      failingTimelineAgentId = agentId;
    },
    allowTimelineResponses(): void {
      failingTimelineAgentId = null;
    },
    holdTimelineResponses(agentId: string): void {
      holdingTimelineAgentId = agentId;
    },
    async waitForHeldTimelineResponse(): Promise<void> {
      while (heldTimelineResponses.length === 0) {
        await new Promise<void>((resolve) => heldTimelineResponseWaiters.add(resolve));
      }
    },
    releaseHeldTimelineResponses(): void {
      holdingTimelineAgentId = null;
      for (const forward of heldTimelineResponses.splice(0)) forward();
    },
    holdTerminalReplay(): void {
      holdingTerminalReplay = true;
      heldTerminalReplayEnd = false;
      heldTerminalFrames.length = 0;
    },
    async waitForHeldTerminalReplay(): Promise<void> {
      if (heldTerminalReplayEnd) return;
      await new Promise<void>((resolve) => heldTerminalReplayWaiters.add(resolve));
    },
    releaseHeldTerminalReplay(): void {
      holdingTerminalReplay = false;
      heldTerminalReplayEnd = false;
      for (const entry of heldTerminalFrames.splice(0)) {
        try {
          sendWsFrames(entry.browser, entry.frames);
        } catch {
          activeSockets.delete(entry.browser);
        }
      }
    },
    restoreFresh(): void {
      reconnectWithFreshClient = true;
      acceptingConnections = true;
    },
    holdNextClientRequest(type: string): void {
      heldSingleRequestRoute?.remove();
      let captured = false;
      heldSingleRequestRoute = addClientRequestRoute((request) => {
        if (captured || request.type !== type) return null;
        captured = true;
        return "hold";
      }, "Held client request does not fail.");
    },
    waitForHeldClientRequest(): Promise<void> {
      if (!heldSingleRequestRoute) throw new Error("No client request hold is active");
      return heldSingleRequestRoute.waitForHeldRequest();
    },
    refuseHeldClientRequest(error: string): void {
      if (!heldSingleRequestRoute || heldSingleRequestRoute.heldCount() === 0) {
        throw new Error("No held client request to refuse");
      }
      heldSingleRequestRoute.refuse(error);
      heldSingleRequestRoute.remove();
      heldSingleRequestRoute = null;
    },
    releaseHeldClientRequest(): void {
      if (!heldSingleRequestRoute || heldSingleRequestRoute.heldCount() === 0) {
        throw new Error("No held client request to release");
      }
      heldSingleRequestRoute.release();
      heldSingleRequestRoute.remove();
      heldSingleRequestRoute = null;
    },
    holdNextServerMessage(type: string): void {
      pendingServerMessageHolds.set(serverMessageKey(type), {
        matches: (message) => message?.type === type,
      });
    },
    holdNextDirectoryListingResponse(directoryPath: string): void {
      pendingServerMessageHolds.set(directoryListingResponseKey(directoryPath), {
        matches: (message) => matchesDirectoryListingResponse(message, directoryPath),
      });
    },
    waitForHeldDirectoryListingResponse(directoryPath: string): Promise<void> {
      return waitForHeldKey(directoryListingResponseKey(directoryPath));
    },
    releaseHeldDirectoryListingResponse(directoryPath: string): void {
      const key = directoryListingResponseKey(directoryPath);
      releaseFirstHeldMessage(
        (message) => message.key === key,
        `No held directory listing response for "${directoryPath}" to release`,
      );
    },
    waitForNextDirectoryListingResponse(directoryPath: string): Promise<void> {
      return forwardedDirectoryListingWaiters.wait(directoryPath);
    },
    holdNextAgentUpdate(agentId: string, status: string): void {
      const heldAgentUpdate = { agentId, status };
      pendingServerMessageHolds.set(agentUpdateKey(agentId, status), {
        matches: (message) => matchesAgentUpdate(message, heldAgentUpdate),
      });
    },
    holdAgentUpdates(agentId: string, status: string): void {
      const heldAgentUpdate = { agentId, status };
      pendingServerMessageHolds.set(agentUpdateKey(agentId, status), {
        matches: (message) => matchesAgentUpdate(message, heldAgentUpdate),
        keepHolding: true,
      });
    },
    holdNextAgentStreamEvent(type: string): void {
      pendingServerMessageHolds.set(agentStreamEventKey(type), {
        matches: (message) => readAgentStreamEventType(message) === type,
      });
    },
    holdNextAgentStreamText(agentId: string, substring: string): void {
      let accumulatedText = "";
      pendingServerMessageHolds.set(agentStreamTextKey(agentId, substring), {
        matches: (message) => {
          if (readAgentStreamAgentId(message) !== agentId) return false;
          // Mock streaming chunks split arbitrarily across word boundaries.
          accumulatedText += readAgentStreamAssistantText(message);
          return accumulatedText.includes(substring);
        },
        blockAgentStreamFollowers: true,
      });
    },
    holdNextAgentStreamItem(type: string): void {
      pendingServerMessageHolds.set(agentStreamItemKey(type), {
        matches: (message) => readAgentStreamItemType(message) === type,
      });
    },
    holdNextToolCall(input: { status: string; command?: string }): void {
      pendingServerMessageHolds.set(`tool-call:${input.status}:${input.command ?? ""}`, {
        matches: (message) => matchesToolCall(message, input),
      });
    },
    holdNextShellToolCall(status: string): void {
      pendingServerMessageHolds.set(`shell-tool-call:${status}`, {
        matches: (message) => matchesShellToolCall(message, status),
        blockAgentStreamFollowers: true,
      });
    },
    waitForHeldServerMessage(type?: string): Promise<void> {
      return waitForHeldKey(type ? serverMessageKey(type) : null);
    },
    releaseHeldServerMessage(type?: string): void {
      const key = type ? serverMessageKey(type) : null;
      releaseFirstHeldMessage(
        (message) => key === null || message.key === key,
        "No held server message to release",
      );
    },
    waitForHeldAgentUpdate(agentId: string, status: string): Promise<void> {
      return waitForHeldKey(agentUpdateKey(agentId, status));
    },
    releaseHeldAgentUpdate(agentId: string, status: string): void {
      const key = agentUpdateKey(agentId, status);
      releaseFirstHeldMessage((message) => message.key === key, "No held agent update to release");
    },
    releaseHeldAgentUpdates(agentId: string, status: string): void {
      const key = agentUpdateKey(agentId, status);
      pendingServerMessageHolds.delete(key);
      const matching: HeldServerMessage[] = [];
      for (let index = heldServerMessages.length - 1; index >= 0; index -= 1) {
        if (heldServerMessages[index]?.key === key) {
          matching.unshift(...heldServerMessages.splice(index, 1));
        }
      }
      if (matching.length === 0) throw new Error("No held agent update to release");
      for (const heldServerMessage of matching) {
        sendHeldServerMessage(heldServerMessage);
      }
    },
    waitForHeldAgentStreamEvent(type: string): Promise<void> {
      return waitForHeldKey(agentStreamEventKey(type));
    },
    waitForHeldAgentStreamText(agentId: string, substring: string): Promise<void> {
      return waitForHeldKey(agentStreamTextKey(agentId, substring));
    },
    releaseHeldAgentStreamText(agentId: string, substring: string): void {
      const key = agentStreamTextKey(agentId, substring);
      releaseFirstHeldMessage(
        (message) => message.key === key,
        `No held agent stream text matching "${substring}" to release`,
      );
    },
    releaseHeldAgentStreamEvent(type: string): void {
      const key = agentStreamEventKey(type);
      releaseFirstHeldMessage(
        (message) => message.key === key,
        "No held agent stream event to release",
      );
    },
    waitForHeldAgentStreamItem(type: string): Promise<void> {
      return waitForHeldKey(agentStreamItemKey(type));
    },
    releaseHeldAgentStreamItem(type: string): void {
      const key = agentStreamItemKey(type);
      releaseFirstHeldMessage(
        (message) => message.key === key,
        "No held agent stream item to release",
      );
    },
    requestTimelineTail(agentId: string): void {
      if (!latestServer) throw new Error("No daemon WebSocket is connected");
      latestServer.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "fetch_agent_timeline_request",
            agentId,
            requestId: `playwright-timeline-${Date.now()}`,
            direction: "tail",
            limit: 0,
            projection: "projected",
          },
        }),
      );
    },
    getHeldTimelineLastItemType(): string | null {
      const heldServerMessage = heldServerMessages[0];
      if (!heldServerMessage) throw new Error("No held server message to inspect");
      const response = readSessionMessage(heldServerMessage.text);
      const payload = response?.payload;
      if (!payload || typeof payload !== "object") return null;
      const entries = (payload as { entries?: unknown }).entries;
      if (!Array.isArray(entries)) return null;
      const last = entries.at(-1) as { item?: { type?: unknown } } | undefined;
      return typeof last?.item?.type === "string" ? last.item.type : null;
    },
    truncateHeldTimelineAfterLast(itemType: string): void {
      const heldServerMessage = heldServerMessages[0];
      if (!heldServerMessage || heldServerMessage.text === null) {
        throw new Error("No held text server message to truncate");
      }
      const envelope = JSON.parse(heldServerMessage.text) as {
        message?: { payload?: Record<string, unknown> };
        payload?: Record<string, unknown>;
      };
      const payload = envelope.message?.payload ?? envelope.payload;
      if (!payload) throw new Error("Held message has no payload");
      const entries = payload.entries;
      if (!Array.isArray(entries)) throw new Error("Held message is not a timeline response");
      const index = entries.findLastIndex(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          (entry as { item?: { type?: unknown } }).item?.type === itemType,
      );
      if (index < 0) throw new Error(`Timeline response has no ${itemType} item`);
      const retained = entries.slice(0, index + 1) as Array<{ seqEnd?: unknown }>;
      const lastSeq = retained.at(-1)?.seqEnd;
      if (typeof lastSeq !== "number") throw new Error("Timeline entry has no sequence end");
      payload.entries = retained;
      payload.endCursor = { epoch: payload.epoch, seq: lastSeq };
      payload.hasNewer = false;
      if (payload.window && typeof payload.window === "object") {
        (payload.window as Record<string, unknown>).maxSeq = lastSeq;
        (payload.window as Record<string, unknown>).nextSeq = lastSeq + 1;
      }
      const updatedText = JSON.stringify(envelope);
      heldServerMessage.text = updatedText;
      heldServerMessage.frames = [updatedText];
    },
    setServerMessageSuppressed(type: string, suppressed: boolean): void {
      if (suppressed) {
        suppressedServerMessageTypes.add(type);
      } else {
        suppressedServerMessageTypes.delete(type);
      }
    },
    setAgentStreamEventSuppressed(type: string, suppressed: boolean): void {
      if (suppressed) {
        suppressedAgentStreamEventTypes.add(type);
      } else {
        suppressedAgentStreamEventTypes.delete(type);
      }
    },
    setAgentStreamItemSuppressed(type: string, suppressed: boolean): void {
      if (suppressed) {
        suppressedAgentStreamItemTypes.add(type);
      } else {
        suppressedAgentStreamItemTypes.delete(type);
      }
    },
    setAssistantMessageIdsStripped(stripped: boolean): void {
      stripAssistantMessageIds = stripped;
    },
    setCanonicalSubmittedPromptsStripped(stripped: boolean): void {
      stripCanonicalSubmittedPromptsFeature = stripped;
    },
    setShellToolCommandOverride(command: string | null): void {
      shellToolCommandOverride = command;
    },
    setAgentStreamSuppressed(suppressed: boolean): void {
      suppressAgentStream = suppressed;
    },
    forceNextTimelineEpochReset(): void {
      forceTimelineEpochReset = true;
    },
    dropConnectionOnNextServerMessage(type: string): () => boolean {
      let dropped = false;
      dropConnectionServerMessageType = type;
      onDroppedConnectionServerMessage = () => {
        dropped = true;
      };
      return () => dropped;
    },
    setServerMessageTransformer(transformer: ((message: ClientRequest) => boolean) | null): void {
      serverMessageTransformer = transformer;
    },
    getDirectoryRequestStartCounts(): DirectoryRequestStartCounts {
      return {
        subscribed: { ...directoryStarts.subscribed },
        unsubscribed: { ...directoryStarts.unsubscribed },
        total: { ...directoryStarts.total },
      };
    },
    getClientRequestCount(type: string): number {
      return clientRequestCounts.get(type) ?? 0;
    },
    getClientRequests(type: string): ReadonlyArray<ClientRequest> {
      return [...(clientRequests.get(type) ?? [])];
    },
    getTimelineRequestCount(direction: "tail" | "before" | "after", agentId?: string): number {
      if (agentId) {
        return (clientRequests.get("fetch_agent_timeline_request") ?? []).filter(
          (request) => request.agentId === agentId && request.direction === direction,
        ).length;
      }
      return timelineRequestCounts.get(direction) ?? 0;
    },
    getAgentStreamItemCount(type: string): number {
      return agentStreamItemCounts.get(type) ?? 0;
    },
    async waitForServerMessage(type: string, count = 1): Promise<void> {
      while ((serverMessageCounts.get(type) ?? 0) < count) {
        await new Promise<void>((resolve) => serverMessageWaiters.add(resolve));
      }
    },
    async waitForAgentStreamItem(type: string, count = 1): Promise<void> {
      while ((agentStreamItemCounts.get(type) ?? 0) < count) {
        await new Promise<void>((resolve) => serverMessageWaiters.add(resolve));
      }
    },
    async waitForAgentStreamEvent(type: string, count = 1): Promise<void> {
      await expect
        .poll(() => agentStreamEventCounts.get(type) ?? 0, {
          message: `Waiting for ${count} "${type}" agent_stream event(s). The daemon sends them only to a client already subscribed to that agent's timeline.`,
          timeout: 30_000,
          intervals: [50],
        })
        .toBeGreaterThanOrEqual(count);
    },
    routeClientRequests(
      decide: (request: ClientRequest) => ClientRequestRouteDecision | null,
      error: string,
    ): ClientRequestRouteHandle {
      return addClientRequestRoute(decide, error);
    },
    replyToNextClientRequest(
      matches: (request: ClientRequest) => boolean,
      buildReply: (request: ClientRequest) => { type: string; payload: Record<string, unknown> },
    ): { wait: () => Promise<void> } {
      return addOneShotClientRequestRoute(matches, (request) => {
        const reply = buildReply(request);
        return {
          reply: {
            type: "session",
            message: {
              type: reply.type,
              payload: {
                ...reply.payload,
                requestId: request.requestId,
              },
            },
          },
        };
      });
    },
    closeOnNextClientRequest(
      matches: (request: ClientRequest) => boolean,
      close: { code: number; reason: string },
    ): { wait: () => Promise<void> } {
      return addOneShotClientRequestRoute(matches, () => ({ close }));
    },
  };
}

export type DaemonWebSocketGate = Awaited<ReturnType<typeof installDaemonWebSocketGate>>;

const sharedDefaultGates = new WeakMap<Page, Promise<DaemonWebSocketGate>>();

/** Returns the shared default-port WebSocket gate for `page`, installing it once on demand. */
export function getOrInstallDaemonWebSocketGate(page: Page): Promise<DaemonWebSocketGate> {
  const existing = sharedDefaultGates.get(page);
  if (existing) return existing;
  const created = installDaemonWebSocketGate(page);
  sharedDefaultGates.set(page, created);
  return created;
}
