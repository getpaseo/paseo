import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { matchesSessionQuery, normalizeImportSessionQuery } from "../session-search.js";
import { spawnProcess, terminateProcess } from "../process.js";
import { Readable, Writable } from "node:stream";
import type {
  ReadableStream as NodeReadableStream,
  WritableStream as NodeWritableStream,
} from "node:stream/web";
import {
  client,
  methods,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  RequestError,
  type AnyMessage,
  type ClientConnection,
  type AgentCapabilities,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeRequest,
  type McpServer,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionNotification,
  type SessionUpdate,
  type ToolCall,
  type ToolCallUpdate,
  type Stream,
} from "@agentclientprotocol/sdk";
import { z } from "zod";
import type { JsonValue, ToolCallImage } from "@getpaseo/protocol/agent-types";
import { renderPromptAttachmentAsText } from "@getpaseo/protocol/prompt-attachment-text";
import {
  createBoundedNdJsonStream,
  ProviderStreamLimitError,
} from "@getpaseo/protocol/provider-line-reader";
import { parseMcpToolName } from "@getpaseo/protocol/mcp-tool-name";
import type {
  AcpAuthContext,
  AcpConfigAccess,
  AcpConfigChange,
  AcpConfigureContext,
  AcpOptions,
  AcpRequest,
  AcpRequestContext,
  AcpSessionObserver,
  AcpSessionObserverContext,
  AcpSessionObserverEvent,
  AcpSteerContext,
  AcpStreamMessage,
  AcpToolCallContext,
  AcpToolCallPresenter,
  AcpToolCallSnapshot,
  AcpToolCallTimelineResult,
  AcpTransformer,
  AcpErrorContext,
  AcpTurnEndContext,
  AcpVendorUpdate,
  RunAcpProviderOptions,
} from "../acp.js";
import { isAuthRequiredError, readAuthMethods } from "./authentication.js";
import {
  AcpFormElicitation,
  type AcpFormElicitationInput,
  type AcpFormElicitationResponse,
} from "./elicitation.js";
import { ObserverSessionTree, type SessionTreeEvent } from "./observer-session-tree.js";
import { readSessionModels, type AcpSessionModels } from "./session-models.js";
import {
  AcpSubagentSessions,
  contentBlockToText,
  resolveSubAgentToolCallDetail,
  type AcpSubagentRow,
  type AcpSubagentUpsertPatch,
} from "./subagents.js";
import { standardToolCallDetail } from "./tool-call-detail.js";
import {
  digestExtractedAcpImages,
  extractAcpToolCallImages,
  saveExtractedAcpImages,
} from "./tool-call-images.js";
import type { PluginAttachments } from "../attachments.js";
import {
  PROVIDER_PROTOCOL_VERSION,
  ProviderEventSchema,
  negotiateProviderCapabilities,
  parseProviderInput,
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderCapability,
  type ProviderClientInfo,
  type ProviderCommand,
  type ProviderConfigState,
  type ProviderConnectRequest,
  type ProviderConnection,
  type ProviderError,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderMode,
  type ProviderModel,
  type ProviderPermissionRequest,
  type ProviderPermissionResponse,
  type ProviderPrompt,
  type ProviderToolCallDetail,
  type ProviderPersistence,
  type ProviderSessionConfig,
  type ProviderSetting,
  type ProviderTimelineItem,
  type ProviderUsage,
} from "../provider.js";

interface AcpSessionUpdateSchema {
  $defs?: {
    SessionUpdate?: {
      oneOf?: ReadonlyArray<AcpSessionUpdateVariantSchema>;
    };
  };
}

interface AcpSessionUpdateVariantSchema {
  properties?: {
    sessionUpdate?: {
      const?: unknown;
    };
  };
}

interface AcpSessionUpdateNotificationMessage {
  jsonrpc: "2.0";
  method: string;
  params: unknown;
}

interface PendingSessionUpdate {
  wireSeq: number;
  rawParams: unknown;
}

interface EnqueueObserverNotificationInput {
  method: string;
  params: unknown;
  wireSeq?: number;
  beforeNotify?: () => void | Promise<void>;
}

interface AcpPromptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number | null;
}

const CLIENT_NOTIFICATION_METHODS = new Set<string>(Object.values(CLIENT_METHODS));
const UNKNOWN_SESSION_UPDATE_METHOD = "$paseo/unknown_session_update";
const require = createRequire(import.meta.url);

function readKnownSessionUpdates(): ReadonlySet<string> {
  const schema =
    require("@agentclientprotocol/sdk/schema/v1/schema.json") as AcpSessionUpdateSchema;
  const updates = new Set<string>();
  for (const variant of schema.$defs?.SessionUpdate?.oneOf ?? []) {
    const tag = variant.properties?.sessionUpdate?.const;
    if (typeof tag === "string") updates.add(tag);
  }
  if (updates.size === 0) {
    throw new Error("ACP schema.json did not define any SessionUpdate variants");
  }
  return updates;
}

// SDK 2.x validates session/update against a closed union in SessionUpdateRouter.
// Rewrite non-standard variants in-band so they bypass that router in FIFO wire order.
const KNOWN_SESSION_UPDATES: ReadonlySet<string> = readKnownSessionUpdates();

const ADAPTER_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "session.configure",
  "permission",
  "request.cancel",
  "session.metrics",
  "session.can_stop_runtime",
] as const;

const WARM_PROBE_IDLE_MS = 5_000;

function readPluginPackageVersion(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
    ) as { version?: unknown };
    if (typeof manifest.version === "string" && manifest.version.trim().length > 0) {
      return manifest.version.trim();
    }
  } catch {
    // Bundled or standalone callers without adjacent package.json fall back below.
  }
  return "0.0.0";
}

const DEFAULT_CLIENT_INFO: ProviderClientInfo = {
  name: "paseo",
  title: "Paseo",
  version: readPluginPackageVersion(),
};

interface AcpBoundarySession {
  runtime: AcpRuntime;
  capabilities: readonly ProviderCapability[];
  mutationLane: Promise<void>;
}

export async function createAcpProviderConnection(
  options: RunAcpProviderOptions,
  request: ProviderConnectRequest,
): Promise<ProviderConnection> {
  if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION)) {
    throw new Error(`ACP adapter requires provider protocol ${PROVIDER_PROTOCOL_VERSION}`);
  }
  const clientInfo = request.clientInfo ?? DEFAULT_CLIENT_INFO;
  const probe = await AcpRuntime.start({
    options,
    launch: request.launch,
    clientInfo,
    boundarySessionId: "capability-probe",
    env: {},
    emit: () => undefined,
  });
  const supportedCapabilities: ProviderCapability[] = [...ADAPTER_CAPABILITIES];
  // A connector stream has no process of its own to wrap.
  if (options.command) supportedCapabilities.push("session.launch_wrap");
  if (probe.agentCapabilities.promptCapabilities?.image) {
    supportedCapabilities.push("prompt.image");
  }
  // Importing a listed session replays its history, which a resume-only agent cannot do.
  if (probe.agentCapabilities.sessionCapabilities?.list && !isResumeOnly(probe.agentCapabilities)) {
    supportedCapabilities.push("session.list");
  }
  if (canRestoreSessions(probe.agentCapabilities)) {
    supportedCapabilities.push("session.persistence");
  }
  if (
    options.acpOptions?.deferTurnOnRunningTools ||
    options.transformers?.some((transformer) => transformer.steer !== undefined)
  ) {
    supportedCapabilities.push("prompt.steer");
  }
  supportedCapabilities.push("session.subsession", "session.subsession.lifecycle");
  const capabilities = negotiateProviderCapabilities(request.capabilities, supportedCapabilities);
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, AcpBoundarySession>();
  const inFlight = new Set<Promise<void>>();
  const retiring = new Set<Promise<void>>();
  // Catalogue and listing requests each run a probe runtime that cancellation stops.
  const cancellable = new Map<string, AbortController>();
  // Aborted on connection.close() so opening sessions shut down before draining inFlight.
  const shutdown = new AbortController();
  let closed = false;
  let closePromise: Promise<void> | null = null;

  // Keep the initialized capability probe briefly so an immediate global catalog/sessions
  // request reuses the already-initialized process instead of spawning a second one.
  let warmProbe: { runtime: AcpRuntime; timer: ReturnType<typeof setTimeout> } | null = null;
  let warmProbeClose: Promise<void> | null = null;
  const disposeWarmProbe = (): Promise<void> => {
    if (warmProbe) {
      const { runtime, timer } = warmProbe;
      warmProbe = null;
      clearTimeout(timer);
      warmProbeClose = runtime.close().catch(() => undefined);
    }
    return warmProbeClose ?? Promise.resolve();
  };
  const discardWarmProbe = (): void => {
    void disposeWarmProbe();
  };
  const claimWarmProbe = (binding: {
    boundarySessionId: string;
    emit: (event: ProviderEvent) => void;
  }): AcpRuntime | null => {
    if (!warmProbe) return null;
    const { runtime, timer } = warmProbe;
    warmProbe = null;
    clearTimeout(timer);
    if (!runtime.isUsable()) {
      warmProbeClose = runtime.close().catch(() => undefined);
      return null;
    }
    runtime.rebindRequest(binding);
    return runtime;
  };
  const warmProbeTimer = setTimeout(discardWarmProbe, WARM_PROBE_IDLE_MS);
  warmProbeTimer.unref?.();
  warmProbe = { runtime: probe, timer: warmProbeTimer };

  const emit = (event: ProviderEvent) => {
    if (closed) return;
    // An older host rejects metrics it did not negotiate.
    if (event.type === "session.metrics" && !capabilities.includes("session.metrics")) return;
    const parsed = ProviderEventSchema.parse(rewriteError(event, options.transformers ?? []));
    for (const listener of listeners) listener(parsed);
  };
  const state: AcpConnectionState = {
    options,
    launch: request.launch,
    clientInfo,
    attachments: request.attachments,
    capabilities,
    sessions,
    emit,
    isClosed: () => closed,
    retireSession(sessionId, error) {
      const session = sessions.get(sessionId);
      if (!session) return false;
      sessions.delete(sessionId);
      session.runtime.closeSubagentSessions();
      const cleanup = session.runtime.close().catch(() => undefined);
      retiring.add(cleanup);
      void cleanup.then(() => retiring.delete(cleanup));
      emit({ type: "session.closed", sessionId, ...(error ? { error } : {}) });
      return true;
    },
    claimWarmProbe,
    discardWarmProbe,
  };

  return {
    version: PROVIDER_PROTOCOL_VERSION,
    capabilities,
    async send(input) {
      if (closed) throw new Error("ACP provider connection is closed");
      input = parseProviderInput(input);
      validateAdmission(input, { capabilities, sessions });
      if (input.type === "request.cancel") {
        cancellable.get(input.requestId)?.abort(new Error("Paseo canceled the request"));
        return;
      }
      const admitted = input;
      const controller = new AbortController();
      const { signal } = controller;
      if (admitted.type === "catalog" || admitted.type === "sessions") {
        cancellable.set(admitted.requestId, controller);
      }
      const operation = Promise.resolve().then(async () => {
        if (closed) return undefined;
        await dispatch(admitted, state, signal, shutdown.signal);
        return undefined;
      });
      const settled = operation.catch((error) => {
        if (!signal.aborted && !shutdown.signal.aborted) {
          emitOperationFailure(admitted, emit, error);
        }
      });
      inFlight.add(settled);
      void settled.finally(() => {
        inFlight.delete(settled);
        if ("requestId" in admitted && cancellable.get(admitted.requestId) === controller) {
          cancellable.delete(admitted.requestId);
        }
      });
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      if (closePromise) return closePromise;
      closed = true;
      closePromise = (async () => {
        const closingWarmProbe = disposeWarmProbe();
        const reason = new Error("ACP provider connection closed");
        shutdown.abort(reason);
        for (const controller of cancellable.values()) {
          controller.abort(reason);
        }
        await Promise.all(inFlight);
        const active = [...sessions.values()];
        sessions.clear();
        await Promise.all([
          closingWarmProbe,
          ...retiring,
          ...active.map(({ runtime }) => runtime.closeSession()),
        ]);
        listeners.clear();
      })();
      return closePromise;
    },
  };
}

/** Runs `AcpTransformer.error` over the failure an event reports. */
function rewriteError(
  event: ProviderEvent,
  transformers: readonly AcpTransformer[],
): ProviderEvent {
  const rewrite = (error: ProviderError): ProviderError => {
    const context = errorContexts.get(error) ?? {};
    let rewritten = error;
    for (const transformer of transformers) {
      try {
        rewritten = transformer.error?.(rewritten, context) ?? rewritten;
      } catch (failure) {
        console.error("Error in ACP error transformer", failure);
      }
    }
    return rewritten;
  };
  if (event.type === "session.prompt_result") {
    if (event.result.type !== "failed") return event;
    return { ...event, result: { ...event.result, error: rewrite(event.result.error) } };
  }
  const canFail =
    event.type === "session.turn" ||
    event.type === "session.runtime_failed" ||
    event.type === "session.closed" ||
    event.type === "request.failed";
  if (canFail && "error" in event && event.error) {
    return { ...event, error: rewrite(event.error) };
  }
  return event;
}

/** Restores a session's context with `session/resume`, without replaying its history. */
function isResumeOnly(agentCapabilities: AgentCapabilities): boolean {
  return !agentCapabilities.loadSession && Boolean(agentCapabilities.sessionCapabilities?.resume);
}

function canRestoreSessions(agentCapabilities: AgentCapabilities): boolean {
  return (
    agentCapabilities.loadSession === true || Boolean(agentCapabilities.sessionCapabilities?.resume)
  );
}

interface AcpConnectionState {
  launch?: ProviderLaunch;
  clientInfo: ProviderClientInfo;
  attachments?: PluginAttachments;
  options: RunAcpProviderOptions;
  capabilities: readonly ProviderCapability[];
  sessions: Map<string, AcpBoundarySession>;
  emit(event: ProviderEvent): void;
  isClosed(): boolean;
  retireSession(sessionId: string, error?: ProviderError): boolean;
  claimWarmProbe(binding: {
    boundarySessionId: string;
    emit: (event: ProviderEvent) => void;
  }): AcpRuntime | null;
  discardWarmProbe(): void;
}

function validateAdmission(
  input: ProviderInput,
  state: Pick<AcpConnectionState, "capabilities" | "sessions">,
): void {
  if (input.type === "session.open") {
    if (state.sessions.has(input.sessionId))
      throw new Error(`Session already exists: ${input.sessionId}`);
    requireProviderCapabilities(state.capabilities, input);
    return;
  }
  if (!("sessionId" in input)) {
    requireProviderCapabilities(state.capabilities, input);
    return;
  }
  const session = requireSession(state as AcpConnectionState, input.sessionId);
  requireProviderCapabilities(session.capabilities, input);
}

function emitOperationFailure(
  input: ProviderInput,
  emit: (event: ProviderEvent) => void,
  error: unknown,
): void {
  const failure = toProviderError(error);
  if (input.type === "session.prompt") {
    emit({
      type: "session.prompt_result",
      sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: { type: "failed", error: failure },
    });
    return;
  }
  if ("requestId" in input) {
    emit({ type: "request.failed", requestId: input.requestId, error: failure });
    return;
  }
  if ("sessionId" in input) {
    emit({ type: "session.runtime_failed", sessionId: input.sessionId, error: failure });
  }
}

async function dispatch(
  input: Exclude<ProviderInput, { type: "request.cancel" }>,
  state: AcpConnectionState,
  signal: AbortSignal,
  shutdownSignal: AbortSignal,
): Promise<void> {
  switch (input.type) {
    case "catalog":
      await discover(input, state, signal);
      return;
    case "sessions":
      await listSessions(input, state, signal);
      return;
    case "session.open":
      await openSession(input, state, shutdownSignal);
      return;
    case "session.prompt": {
      const session = requireSession(state, input.sessionId);
      await mutateSession(session, () => session.runtime.prompt(input));
      return;
    }
    case "session.interrupt": {
      const session = requireSession(state, input.sessionId);
      const result = await session.runtime.interrupt();
      state.emit({ type: "request.completed", requestId: input.requestId });
      if (result.retired) state.retireSession(input.sessionId, result.error);
      return;
    }
    case "session.permission":
      requireSession(state, input.sessionId).runtime.respondToPermission(
        input.permissionId,
        input.response,
      );
      return;
    case "session.configure": {
      const session = requireSession(state, input.sessionId);
      await mutateSession(session, () => session.runtime.configure(input.changes));
      state.emit({ type: "request.completed", requestId: input.requestId });
      return;
    }
    case "session.can_stop_runtime":
      state.emit({
        type: "session.can_stop_runtime",
        requestId: input.requestId,
        sessionId: input.sessionId,
        canStop: requireSession(state, input.sessionId).runtime.canStopRuntime(),
      });
      return;
    case "session.close": {
      const session = requireSession(state, input.sessionId);
      // The session stays routable until its process is confirmed gone, so a failed close can retry.
      await session.runtime.closeSession();
      state.retireSession(input.sessionId);
      state.emit({ type: "request.completed", requestId: input.requestId });
      return;
    }
    case "session.archive":
    case "session.unarchive":
    case "session.revert":
      state.emit({
        type: "request.failed",
        requestId: input.requestId,
        error: { message: `${input.type} is not supported by this ACP provider` },
      });
  }
}

/**
 * Runs one request in its own short-lived runtime and publishes its result before shutting the
 * runtime down, so a slow session close cannot delay the reply. Aborting `signal` until shutdown
 * ends closes the runtime, which terminates its process and fails whatever the request awaits.
 */
async function withRequestRuntime<Result>(
  state: AcpConnectionState,
  request: {
    boundarySessionId: string;
    cwd?: string;
    signal: AbortSignal;
    run(runtime: AcpRuntime): Promise<Result>;
    publish(result: Result): void;
  },
): Promise<void> {
  const { signal } = request;
  signal.throwIfAborted();
  let runtime: AcpRuntime | null = null;
  if (request.cwd === undefined) {
    runtime = state.claimWarmProbe({
      boundarySessionId: request.boundarySessionId,
      emit: state.emit,
    });
  } else {
    state.discardWarmProbe();
  }
  runtime ??= await AcpRuntime.start({
    options: state.options,
    launch: state.launch,
    clientInfo: state.clientInfo,
    boundarySessionId: request.boundarySessionId,
    cwd: request.cwd,
    env: {},
    emit: state.emit,
    signal,
  });
  const closeOnAbort = () => void runtime.close().catch(() => undefined);
  signal.addEventListener("abort", closeOnAbort, { once: true });
  try {
    signal.throwIfAborted();
    const result = await request.run(runtime);
    signal.throwIfAborted();
    request.publish(result);
  } finally {
    await (signal.aborted ? runtime.close() : runtime.closeSession());
    signal.removeEventListener("abort", closeOnAbort);
  }
}

async function discover(
  input: Extract<ProviderInput, { type: "catalog" }>,
  state: AcpConnectionState,
  signal: AbortSignal,
): Promise<void> {
  if (input.cwd === undefined && state.options.acpOptions?.workspaceOnlyCatalog) {
    state.discardWarmProbe();
    state.emit({ type: "catalog", requestId: input.requestId, catalog: { models: [], modes: [] } });
    return;
  }
  await withRequestRuntime(state, {
    boundarySessionId: "catalog",
    cwd: input.cwd,
    signal,
    async run(runtime) {
      let catalog = await runtime.discover(input.cwd);
      const context = { ...runtime.configContext(), agentInfo: runtime.agentInfo };
      for (const transformer of state.options.transformers ?? []) {
        if (transformer.discover) {
          catalog = await transformer.discover(catalog, context);
        }
      }
      return catalog;
    },
    publish(catalog) {
      state.emit({ type: "catalog", requestId: input.requestId, catalog });
    },
  });
}

async function listSessions(
  input: Extract<ProviderInput, { type: "sessions" }>,
  state: AcpConnectionState,
  signal: AbortSignal,
): Promise<void> {
  const extraScanDeadline = performance.now() + EXTRA_SESSION_SCAN_BUDGET_MS;
  await withRequestRuntime(state, {
    boundarySessionId: "sessions",
    signal,
    run: (runtime) =>
      runtime.listSessions({
        cwd: input.cwd,
        query: normalizeImportSessionQuery(input.query),
        limit: input.limit,
        extraScanDeadline,
        signal,
      }),
    publish(selected) {
      state.emit({
        type: "sessions",
        requestId: input.requestId,
        sessions: selected.map((session) => ({
          persistence: nativePersistence(session.sessionId),
          cwd: session.cwd,
          title: session.title ?? undefined,
          updatedAt: session.updatedAt ?? undefined,
        })),
      });
    },
  });
}

function shouldAdvertiseSubagents(
  options: RunAcpProviderOptions,
  capabilities: readonly ProviderCapability[],
): boolean {
  if (
    !capabilities.includes("session.subsession") ||
    !capabilities.includes("session.subsession.lifecycle")
  ) {
    return false;
  }
  const explicit = options.acpOptions?.clientCapabilities?.subagents;
  if (explicit !== undefined) return explicit;
  return !options.transformers?.some(
    (transformer) => transformer.createSessionObserver !== undefined,
  );
}

function subagentRoutingSessionId(boundarySessionId: string, nativeChildId: string): string {
  return `acp-subagent:${JSON.stringify([boundarySessionId, nativeChildId])}`;
}

function nonAssistantSubagentRowItem(
  id: string,
  row: Exclude<AcpSubagentRow, { type: "assistant_message" }>,
): ProviderTimelineItem {
  if (row.type === "user_message") {
    return { type: "user_message", id, messageId: row.messageId, text: row.text };
  }
  if (row.type === "notification") {
    return { type: "notification", id, level: row.level, message: row.message };
  }
  return { type: "error", id, message: row.message };
}

async function openSession(
  input: Extract<ProviderInput, { type: "session.open" }>,
  state: AcpConnectionState,
  shutdownSignal: AbortSignal,
): Promise<void> {
  if (state.sessions.has(input.sessionId))
    throw new Error(`Session already exists: ${input.sessionId}`);
  state.discardWarmProbe();
  const runtime = await AcpRuntime.start({
    options: state.options,
    launch: state.launch,
    clientInfo: state.clientInfo,
    attachments: state.attachments,
    boundarySessionId: input.sessionId,
    cwd: input.config.cwd,
    env: input.config.env,
    wrap: input.config.wrap,
    advertiseSubagents: shouldAdvertiseSubagents(state.options, state.capabilities),
    emit: state.emit,
    signal: shutdownSignal,
    onRetired: (error) => state.retireSession(input.sessionId, error),
  });
  try {
    shutdownSignal.throwIfAborted();
    const capabilities = await runtime.open(input, state.capabilities, state.isClosed);
    if (state.isClosed()) {
      await runtime.close();
      return;
    }
    state.sessions.set(input.sessionId, {
      runtime,
      capabilities,
      mutationLane: Promise.resolve(),
    });
    state.emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
    runtime.markReady();
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

async function mutateSession(
  session: AcpBoundarySession,
  operation: () => Promise<void>,
): Promise<void> {
  const result = session.mutationLane.then(operation);
  session.mutationLane = result.catch(() => undefined);
  return result;
}

function requireSession(state: AcpConnectionState, sessionId: string): AcpBoundarySession {
  const session = state.sessions.get(sessionId);
  if (!session) throw new Error(`Unknown session: ${sessionId}`);
  return session;
}

interface StartRuntimeOptions {
  launch?: ProviderLaunch;
  clientInfo?: ProviderClientInfo;
  attachments?: PluginAttachments;
  options: RunAcpProviderOptions;
  boundarySessionId: string;
  cwd?: string;
  env: Readonly<Record<string, string>>;
  wrap?: readonly [string, ...string[]];
  /** True only on real sessions where the host negotiated `session.subsession.lifecycle` and ACP v1 subagents are active. */
  advertiseSubagents?: boolean;
  /** Aborting it during startup closes the runtime and rejects with the abort reason. */
  signal?: AbortSignal;
  emit(event: ProviderEvent): void;
  onRetired?: (error?: ProviderError) => boolean;
}

type InterruptResult = { retired: false } | { retired: true; error?: ProviderError };

/** The turn an agent request arrived in. */
interface RequestArrival {
  /** Absent when no turn was running. */
  turnId: string | undefined;
  /** The user has pressed Stop since, or that turn has ended. */
  isExpired(): boolean;
}

interface PendingPermissionBase {
  ownerSessionId: string;
  turnId: string | undefined;
  /** Answers the agent without a decision from the user. */
  cancel(): void;
  cleanup?: () => void;
}

function toolPermissionId(ownerSessionId: string, toolCallId: string): string {
  return `permission:${JSON.stringify([ownerSessionId, toolCallId])}`;
}

interface PendingToolPermission extends PendingPermissionBase {
  kind: "tool";
  request: RequestPermissionRequest;
  resolve(response: RequestPermissionResponse): void;
}

interface PendingElicitation extends PendingPermissionBase {
  kind: "elicitation";
  form: AcpFormElicitation;
  resolve(response: AcpFormElicitationResponse): void;
}

/** A question a transformer asked through `AcpRequestContext.promptPermission`. */
interface PendingPrompt extends PendingPermissionBase {
  kind: "prompt";
  resolve(response: ProviderPermissionResponse): void;
}

type PendingPermission = PendingToolPermission | PendingElicitation | PendingPrompt;

type DeferredTurnOutcome =
  | { type: "complete"; terminalizeTools: boolean }
  | { type: "cancel" }
  | { type: "fail"; error: ProviderError };

function mergeTurnOutcome(
  current: DeferredTurnOutcome | null,
  next: DeferredTurnOutcome,
): DeferredTurnOutcome {
  if (current?.type === "cancel" || next.type === "cancel") return { type: "cancel" };
  return current?.type === "fail" ? current : next;
}

interface DeferredTurnState {
  timer: ReturnType<typeof setTimeout> | null;
  resolve(outcome: DeferredTurnOutcome): void;
}

type DeferredReplyState = "idle" | "open" | "settled_with_open_tools" | "settled";

interface TurnBase {
  turnId: string;
  settled: Promise<void>;
  cancelling: boolean;
  /** True only for explicit user Stop; prompt replacement leaves this false. */
  explicitStop: boolean;
  steerAbort: AbortController;
  retired: boolean;
}

/** A turn the user's prompt opened. The prompt's response ends it. */
interface ForegroundTurn extends TurnBase {
  kind: "foreground";
  wirePromptsInFlight: number;
  unansweredPrompts: number;
  wireUnansweredPrompts: number;
  steerSequence: number;
  latestSteerReply: { sequence: number; outcome: DeferredTurnOutcome | null } | null;
  waitingSteers: Array<{ prompt: ContentBlock[]; clientMessageId: string }>;
  onDrained?: () => void;
  lastPromptResponseWireSeq: number | null;
  postResponseMessageSeq: number | null;
  crossedEndTurn: boolean;
  replyState: DeferredReplyState;
  deferred: DeferredTurnState | null;
  lastAssistantMessage?: string;
  outcome: DeferredTurnOutcome | null;
}

/** A turn the agent opened by itself. Only a `session_state` update can end it. */
interface AutonomousTurn extends TurnBase {
  kind: "autonomous";
  /** Resolves `settled`. */
  settle(): void;
}

type ActiveTurn = ForegroundTurn | AutonomousTurn;
type SessionStateUpdate = Extract<AcpVendorUpdate, { type: "session_state" }>;

const DEFAULT_DEFERRED_SETTLE_DELAY_MS = 500;
const DEFAULT_INTERRUPT_GRACE_MS = 10_000;
const DEFAULT_INTERRUPT_KILL_GRACE_MS = 2_000;
const SESSION_SCAN_LIMIT = 500;
const EXTRA_SESSION_SCAN_BUDGET_MS = 2_000;
// COMPAT(acpAutoAccept): added in v0.17.4, remove after 2027-05-23. The generic ACP adapter saves
// its Auto Accept toggle as this setting on agents that later moved to a bundled ACP provider.
const LEGACY_AUTO_ACCEPT_SETTING = "auto_accept";
const DEFAULT_DEFERRED_QUIET_LIMIT_MS = 120_000;

interface AcpToolCallPresentation {
  source: AcpToolCallSnapshot;
  presentation: AcpToolCallSnapshot;
}

interface AcpToolCallState extends AcpToolCallPresentation {
  /** False when `includeToolCall` kept the call out of the timeline; it still backs permissions. */
  included: boolean;
  /** True once a standard `tool_call` timeline row has been emitted for this call. */
  publishedToolRow: boolean;
  /** Saved host image references extracted from inline ACP image blocks for this tool call. */
  images?: ToolCallImage[];
  /** SHA-256 digest of the last extracted inline image blocks so unchanged updates never re-save. */
  imageContentDigest?: string | null;
  /** Last standard tool_call row emitted for this call, used to skip unchanged image re-emits. */
  lastEmittedItem?: ToolCallTimelineItem;
}

type FallbackChunkKind = "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk";

interface ChildSessionState {
  readonly routingSessionId: string;
  readonly messages: Map<string, string>;
  readonly fallbackChunkIds: Map<FallbackChunkKind, string>;
  readonly toolCalls: Map<string, AcpToolCallState>;
  readonly openToolIds: Set<string>;
  readonly canceledToolCallIds: Set<string>;
}

interface OrderedLoad {
  requestId?: string | number;
  responseSequence?: number;
  historyLane: Promise<void>;
  pendingLive: Array<() => void | Promise<void>>;
}

function beginOrderedLoad(historyLane: Promise<void>): OrderedLoad {
  return { historyLane, pendingLive: [] };
}

class AcpRuntime {
  readonly connection: ClientConnection;
  agentCapabilities: AgentCapabilities = {};
  agentInfo: AcpAuthContext["agentInfo"];
  nativeSessionId = "";
  private authMethods: AcpAuthContext["authMethods"] = [];
  /** True once the host can answer this session's permissions. */
  private isOpen = false;
  private models: AcpSessionModels | null = null;
  /** Notifications that arrived before the session's observers existed. */
  private observerBacklog: Array<{ method: string; params: unknown }> | null = null;
  /** Vendor notifications naming a session before `session/new` said which one is ours. */
  private unroutedNotifications: Array<{ method: string; params: unknown }> = [];
  private readonly child: ChildProcessWithoutNullStreams | null;
  private emit: (event: ProviderEvent) => void;
  private readonly messages = new Map<string, string>();
  private readonly toolCalls = new Map<string, AcpToolCallState>();
  private mcpServerNames: readonly string[] = [];
  private readonly liveOpenToolIds = new Set<string>();
  /** IDs of calls that were open when `toolCallTimeline` replaced them; also suppressed on cancel. */
  private readonly replacedOpenToolIds = new Set<string>();
  private readonly canceledToolCallIds = new Set<string>();
  // Running tool rows published by transformers; the turn's terminal closes any left open.
  private readonly vendorToolCalls = new Map<string, ToolCallTimelineItem>();
  private readonly pendingCompactions = new Set<string>();
  private readonly permissions = new Map<string, PendingPermission>();
  private elicitationSequence = 0;
  private promptSequence = 0;
  private stopCount = 0;
  /** Orders `session.configure` with the configuration writes request handlers make. */
  private configLane: Promise<unknown> = Promise.resolve();
  private readonly transformers: readonly AcpTransformer[];
  private configOptions: SessionConfigOption[] = [];
  private modes: NewSessionResponse["modes"] = null;
  private commandWaiter: (() => void) | null = null;
  private receivedInitialCommands = false;
  private messageSequence = 0;
  /**
   * Fallback ids for streamed chunks that carry no `messageId`, one per
   * chunk kind. Consecutive chunks of a kind continue the same timeline
   * item; a chunk of another kind, a tool call, a plan, or a turn boundary
   * ends it (#4699).
   */
  private readonly fallbackChunkIds = new Map<FallbackChunkKind, string>();
  private readonly acpSubagentsEnabled: boolean;
  private readonly subagents: AcpSubagentSessions;
  private readonly childSessions = new Map<string, ChildSessionState>();
  private readonly openedSubagentIds = new Set<string>();
  private readonly pendingReplaySubagentEvents: SessionTreeEvent[] = [];
  private readonly pendingLiveSubagentEvents: SessionTreeEvent[] = [];
  private readyEmitted = false;
  private sessionTree: ObserverSessionTree | null = null;
  private rootCwd: string;
  /**
   * Replay updates count as history until the session reports ready.
   * Once ready, suppress late replay rows until the first prompt.
   */
  private replayWindow: "replay" | "skip" | null = null;
  private loadReplayEndsAtResponse = false;
  private orderedLoad: OrderedLoad | null = null;
  private lastLoadHistoryAt = 0;
  private lastPartialWireAt = 0;
  private closing = false;
  private closingSession = false;
  private closePromise: Promise<void> | null = null;
  private activeInterrupt: Promise<InterruptResult> | null = null;
  private activeRetirement: Promise<InterruptResult> | null = null;
  private pendingRetirement: { turnId: string; error?: ProviderError } | null = null;
  private retirementFinalized = false;
  private processFailed = false;
  private processFailureMessage: string | null = null;
  private streamFailure: ProviderStreamLimitError | null = null;
  private canReopen = false;
  private hadWorkAtTransportClose = false;
  private configTransaction = false;
  private stagedTransformerConfig: ProviderConfigState | null = null;
  private readonly closeConnector: (options?: {
    force?: boolean;
    timeoutMs?: number;
  }) => Promise<void>;
  private readonly whenConnectorClosed: () => Promise<void> | null;
  private notificationLane: Promise<void> = Promise.resolve();
  private incomingWireSeq = 0;
  private pendingSessionUpdate: PendingSessionUpdate | null = null;
  private readonly pendingWirePromptIds = new Set<string | number>();
  private autoAccept = false;
  /** The one turn that owns the session's output, whoever opened it. */
  private activeTurn: ActiveTurn | null = null;
  /** The agent began a turn that cannot open yet; `openPendingAutonomousTurn` opens it. */
  private autonomousTurnPending = false;
  /** The agent reported work, such as a background process, that outlives its turns. */
  private backgroundActive = false;
  private lastUsage: ProviderUsage = {};
  private readonly effectiveLaunch?: ProviderLaunch;
  private readonly observers: AcpSessionObserver[] = [];
  private closeObserversPromise: Promise<void> | null = null;
  private observersClosed = false;

  static async start(options: StartRuntimeOptions): Promise<AcpRuntime> {
    options.signal?.throwIfAborted();
    let child: ChildProcessWithoutNullStreams | null = null;
    let spawnFailure: Promise<never> | null = null;
    let stream: Stream;
    let effectiveLaunch: ProviderLaunch | undefined;
    let closeConnector: (options?: {
      force?: boolean;
      timeoutMs?: number;
    }) => Promise<void> = async () => {};
    let whenConnectorClosed: () => Promise<void> | null = () => null;
    let onPartialWireRead: (() => void) | null = null;
    let onStreamLimit: ((error: ProviderStreamLimitError) => void) | null = null;
    if (options.options.command) {
      // COMPAT(pluginProviderLaunch): added in v0.10.0, remove after 2027-03-29 once plugin host floor >= v0.10.0.
      // Standalone callers and older hosts do not send a daemon-resolved launch.
      const launch = options.launch ?? {
        command: options.options.command[0],
        args: options.options.command.slice(1),
        env: process.env,
      };
      const effectiveEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(launch.env)) {
        if (typeof value === "string") effectiveEnv[key] = value;
      }
      Object.assign(effectiveEnv, options.env);
      effectiveLaunch = {
        command: launch.command,
        args: [...launch.args],
        env: effectiveEnv,
      };
      child = spawnProcess(launch.command, launch.args, {
        wrap: options.wrap,
        cwd: options.cwd,
        env: effectiveEnv,
        stdio: "pipe",
      });
      spawnFailure = new Promise<never>((_resolve, reject) => child!.once("error", reject));
      child.stderr.on("data", () => undefined);
      const output = Writable.toWeb(child.stdin) as unknown as NodeWritableStream;
      const rawInput = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
      const input = observePartialWireReads(rawInput, () => onPartialWireRead?.());
      stream = createBoundedAcpNdJsonStream(output, input, (error) => onStreamLimit?.(error));
    } else {
      if (options.wrap) throw new Error("An ACP connector cannot run behind a launch wrap");
      const owned = ownConnectorStream(await options.options.connector());
      stream = owned.stream;
      closeConnector = owned.close;
      whenConnectorClosed = owned.whenClosed;
    }
    const runtime = new AcpRuntime(
      stream,
      child,
      closeConnector,
      whenConnectorClosed,
      options,
      effectiveLaunch,
    );
    onPartialWireRead = () => runtime.notePartialWireRead();
    onStreamLimit = (error) => runtime.handleStreamLimit(error);
    try {
      await runtime.handshake(spawnFailure);
      return runtime;
    } catch (error) {
      await runtime.close();
      options.signal?.throwIfAborted();
      throw error;
    }
  }

  /** Runs `initialize`, then `authenticate` when the author selects a method for it. */
  private async handshake(spawnFailure: Promise<never> | null): Promise<void> {
    const { options: provider, clientInfo, signal } = this.options;
    const acpOptions = provider.acpOptions;
    const clientMeta = acpOptions?.clientCapabilities?.meta;
    const startupTimeoutMs = acpOptions?.startupTimeoutMs ?? 10_000;
    const initRequest: InitializeRequest = {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        elicitation: { form: {} },
        ...(this.acpSubagentsEnabled ? { subagents: {} } : {}),
        ...(clientMeta ? { _meta: { ...clientMeta } } : {}),
      },
      clientInfo: clientInfo ?? DEFAULT_CLIENT_INFO,
    };
    const initialize = withTimeout(
      this.call(this.connection.agent.request(methods.agent.initialize, initRequest)),
      startupTimeoutMs,
      `ACP provider ${provider.id} did not initialize`,
    );
    const initialized = spawnFailure
      ? await Promise.race([initialize, spawnFailure])
      : await initialize;
    signal?.throwIfAborted();
    this.agentCapabilities = initialized.agentCapabilities ?? {};
    this.agentInfo = initialized.agentInfo;
    this.authMethods = readAuthMethods(initialized.authMethods);
    this.loadReplayEndsAtResponse =
      acpOptions?.loadReplayEndsAtResponse?.(initialized.agentInfo) ?? false;
    await withTimeout(
      this.authenticate("initialize"),
      startupTimeoutMs,
      `ACP provider ${provider.id} did not authenticate`,
    );
    signal?.throwIfAborted();
  }

  private constructor(
    stream: Stream,
    child: ChildProcessWithoutNullStreams | null,
    closeConnector: (options?: { force?: boolean; timeoutMs?: number }) => Promise<void>,
    whenConnectorClosed: () => Promise<void> | null,
    private readonly options: StartRuntimeOptions,
    effectiveLaunch?: ProviderLaunch,
  ) {
    this.child = child;
    this.closeConnector = closeConnector;
    this.whenConnectorClosed = whenConnectorClosed;
    this.effectiveLaunch = effectiveLaunch;
    this.emit = options.emit;
    this.transformers = options.options.transformers ?? [];
    this.acpSubagentsEnabled = options.advertiseSubagents === true;
    this.rootCwd = options.cwd ?? "";
    this.subagents = this.createSubagentSessions();
    const app = client()
      .onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
        this.requestPermission(params, signal),
      )
      .onRequest(methods.client.elicitation.create, ({ params, signal }) =>
        this.createElicitation(params, signal),
      )
      .onRequest("*", ({ method, params, signal }) => this.incomingRequest(method, params, signal))
      .onNotification(methods.client.session.update, ({ params }) =>
        this.enqueueSessionUpdate(params),
      )
      .onNotification(
        UNKNOWN_SESSION_UPDATE_METHOD,
        (params) => params,
        ({ params }) =>
          this.enqueueObserverNotification({
            method: methods.client.session.update,
            params,
            beforeNotify: () => this.dropForeignToolPermission(params),
          }),
      )
      .onNotification("*", ({ method, params }) => this.receiveNotification(method, params));
    this.connection = app.connect(
      routeIncomingMessages(
        stream,
        (message) => this.shouldBypassSessionUpdateRouter(message),
        (message) => this.observeWireMessage(message),
        (message) => this.observeOutgoingMessage(message),
      ),
    );
    void this.connection.closed.then(() => {
      if (child) {
        // The pipe can close and reject pending RPCs before the child emits "close".
        this.hadWorkAtTransportClose = this.hasPendingWork();
        // A child that outlives its pipe can no longer receive an answer.
        this.cancelPendingPermissions();
      } else {
        this.handleUnexpectedExit("ACP transport closed unexpectedly");
      }
      return undefined;
    });
    child?.on("error", (error) => {
      const message = describeError(error);
      this.processFailed = true;
      this.processFailureMessage = message;
      this.settlePendingWork(message);
      if (this.closing || !this.nativeSessionId) return;
      this.emit({
        type: "session.runtime_failed",
        sessionId: this.options.boundarySessionId,
        error: { message },
      });
    });
    child?.once("close", (code, signal) => {
      this.handleUnexpectedExit(`ACP process exited (${signal ?? code ?? "unknown"})`);
    });
    if (options.signal?.aborted) this.onShutdown();
    else options.signal?.addEventListener("abort", this.onShutdown, { once: true });
  }

  private readonly onShutdown = () => {
    const reason = this.options.signal
      ? abortError(this.options.signal)
      : new Error("ACP provider connection closed");
    this.activeTurn?.steerAbort.abort(reason);
    if (!this.isOpen) void this.close().catch(() => undefined);
  };

  private isShuttingDown(): boolean {
    if (this.closing || this.processFailed) return true;
    return this.options.signal?.aborted === true;
  }

  /**
   * Whether the user can no longer be asked anything. Wider than `isShuttingDown`, which promises
   * that teardown itself will settle pending prompts: a closing session or a closed pipe does not.
   */
  private isInteractionClosed(): boolean {
    return this.isShuttingDown() || this.closingSession || this.connection.signal.aborted;
  }

  isUsable(): boolean {
    if (this.closing || this.processFailed) return false;
    if (this.child && (this.child.exitCode !== null || this.child.signalCode !== null))
      return false;
    return true;
  }

  rebindRequest(binding: {
    boundarySessionId: string;
    emit: (event: ProviderEvent) => void;
  }): void {
    this.options.boundarySessionId = binding.boundarySessionId;
    this.emit = binding.emit;
  }

  async open(
    input: Extract<ProviderInput, { type: "session.open" }>,
    connectionCapabilities: readonly ProviderCapability[],
    isConnectionClosed: () => boolean,
  ): Promise<readonly ProviderCapability[]> {
    this.rootCwd = input.config.cwd;
    const mcpServers = toAcpMcpServers(input.config);
    this.mcpServerNames = mcpServers.map((server) => server.name);
    let nativeSessionId = readNativeSessionId(input.persistence);
    if (
      connectionCapabilities.includes("session.subsession") &&
      this.transformers.some((transformer) => transformer.createSessionObserver !== undefined)
    ) {
      this.observerBacklog = [];
    }
    const metadata: Record<string, unknown> = {};
    for (const transformer of this.transformers) {
      const prepared = transformer.sessionOpen?.({
        persistence: input.persistence,
        systemPrompt: input.config.systemPrompt,
        agentMetadata: this.agentMetadata(),
        agentInfo: this.agentInfo,
      });
      nativeSessionId ??= prepared?.sessionId ?? null;
      Object.assign(metadata, prepared?.metadata);
    }
    const meta = Object.keys(metadata).length > 0 ? metadata : undefined;
    const resumeOnly = isResumeOnly(this.agentCapabilities);
    const replaysExisting = nativeSessionId !== null && input.history === "replay";
    const isLoadedReplay = replaysExisting && !resumeOnly;
    let response: SessionSetup;
    if (!nativeSessionId) {
      response = await this.createNewSession(input.config.cwd, mcpServers, meta);
    } else if (resumeOnly) {
      response = await this.resumeExistingSession(nativeSessionId, input, mcpServers, meta);
    } else {
      response = await this.loadExistingSession(nativeSessionId, input, mcpServers, meta);
    }
    this.adoptSessionSetup(response);
    await this.applyInitialConfig(input.config);
    const canConfigure = this.canConfigureSession();
    const sessionCapabilities = connectionCapabilities.filter(
      (capability) => capability !== "session.configure" || canConfigure,
    );
    this.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: input.sessionId,
      capabilities: sessionCapabilities,
      restoration: "core",
      persistence: nativePersistence(this.nativeSessionId),
      title: input.config.title,
      cwd: input.config.cwd,
    });
    this.emitConfig();
    if (sessionCapabilities.includes("session.subsession")) {
      this.sessionTree = new ObserverSessionTree(input.sessionId, (reason) => {
        this.reportObserverDrop(reason);
      });
      this.flushPendingReplaySubagentEvents();
    } else {
      this.pendingReplaySubagentEvents.length = 0;
      this.pendingLiveSubagentEvents.length = 0;
    }
    this.startSessionObservers(input, sessionCapabilities, isLoadedReplay);
    this.releaseOrderedLoad(true);
    await this.finishSessionOpen(isConnectionClosed);
    await this.settleObservers(isConnectionClosed);
    this.canReopen =
      input.config.persist &&
      canRestoreSessions(this.agentCapabilities) &&
      sessionCapabilities.includes("session.persistence");
    this.isOpen = true;
    return sessionCapabilities;
  }

  private canConfigureSession(): boolean {
    const hasNativeConfig = this.modes !== null || this.models !== null;
    if (hasNativeConfig || this.configOptions.length > 0) return true;
    const hasAutoAccept = this.options.options.acpOptions?.autoAcceptMode !== undefined;
    const hasTransformerConfig = this.transformers.some(
      (transformer) => transformer.configure !== undefined,
    );
    return hasAutoAccept || hasTransformerConfig;
  }

  private startSessionObservers(
    input: Extract<ProviderInput, { type: "session.open" }>,
    sessionCapabilities: readonly ProviderCapability[],
    isLoadedReplay: boolean,
  ): void {
    if (!sessionCapabilities.includes("session.subsession")) return;
    this.initializeObservers(input, isLoadedReplay);
    if (isLoadedReplay && this.observers.length > 0) this.replayToolCallsToObservers();
    const backlog = this.observerBacklog ?? [];
    this.observerBacklog = null;
    for (const { method, params } of backlog) this.notifyObservers(method, params);
  }

  /**
   * Settles observers before `session.ready`, after any history replay has finished.
   */
  private async settleObservers(isConnectionClosed: () => boolean): Promise<void> {
    if (this.observers.length === 0) return;
    if (this.closing || this.processFailed || isConnectionClosed()) return;
    await this.runObserverAsync("onReady", [...this.observers], (observer) => observer.onReady?.());
  }

  private replayToolCallsToObservers(): void {
    for (const tool of this.toolCalls.values()) {
      if (!tool.included) continue;
      for (const observer of this.observers) {
        this.runObserverSync("onToolCall", () => observer.onToolCall?.(tool.presentation));
      }
    }
  }

  private async loadExistingSession(
    nativeSessionId: string,
    input: Extract<ProviderInput, { type: "session.open" }>,
    mcpServers: ReturnType<typeof toAcpMcpServers>,
    meta: Record<string, unknown> | undefined,
  ): Promise<SessionSetup> {
    // ACP agents replay the loaded session's updates before session/load resolves,
    // so the native id must be registered first for them to pass the session filter.
    this.nativeSessionId = nativeSessionId;
    if (this.acpSubagentsEnabled) {
      this.subagents.open(nativeSessionId, this.rootCwd);
      this.subagents.beginReplay();
    }
    this.replayWindow = input.history === "replay" ? "replay" : "skip";
    const usesOrderedLoad = this.loadReplayEndsAtResponse || this.tracksSubagentLoadResponse();
    const load = usesOrderedLoad ? beginOrderedLoad(this.notificationLane) : null;
    this.orderedLoad = load;
    const response = await this.withAuthentication(() => {
      // A refused attempt's response must not count as the end of the history.
      if (load) load.responseSequence = undefined;
      return this.call(
        this.connection.agent.request(methods.agent.session.load, {
          sessionId: nativeSessionId,
          cwd: input.config.cwd,
          mcpServers,
          ...(meta ? { _meta: meta } : {}),
        }),
      );
    });
    if (load) {
      // The SDK dispatches pre-response notifications before resolving loadSession.
      // Wait only for those handlers. Later notifications wait for session.opened.
      await load.historyLane;
      if (this.acpSubagentsEnabled) this.subagents.endReplay();
      this.replayWindow = null;
      this.fallbackChunkIds.clear();
    } else {
      await this.drainNotifications();
      if (!this.options.options.acpOptions?.loadReplayQuietPeriodMs) {
        if (this.acpSubagentsEnabled) this.subagents.endReplay();
        this.replayWindow = null;
      }
    }
    return response;
  }

  private async resumeExistingSession(
    nativeSessionId: string,
    input: Extract<ProviderInput, { type: "session.open" }>,
    mcpServers: ReturnType<typeof toAcpMcpServers>,
    meta: Record<string, unknown> | undefined,
  ): Promise<SessionSetup> {
    this.nativeSessionId = nativeSessionId;
    if (this.acpSubagentsEnabled) {
      this.subagents.open(nativeSessionId, this.rootCwd);
    }
    const response = await this.withAuthentication(() =>
      this.call(
        this.connection.agent.request(methods.agent.session.resume, {
          sessionId: nativeSessionId,
          cwd: input.config.cwd,
          mcpServers,
          ...(meta ? { _meta: meta } : {}),
        }),
      ),
    );
    await this.drainNotifications();
    return response;
  }

  private async createNewSession(
    cwd: string,
    mcpServers: ReturnType<typeof toAcpMcpServers>,
    meta: Record<string, unknown> | undefined,
  ): Promise<SessionSetup> {
    const newSession = await this.withAuthentication(() =>
      this.call(
        this.connection.agent.request(methods.agent.session.new, {
          cwd,
          mcpServers,
          ...(meta ? { _meta: meta } : {}),
        }),
      ),
    );
    this.nativeSessionId = newSession.sessionId;
    if (this.acpSubagentsEnabled) {
      this.subagents.open(this.nativeSessionId, cwd);
    }
    for (const { method, params } of this.unroutedNotifications.splice(0)) {
      this.routeNotification(method, params);
    }
    return newSession;
  }

  private adoptSessionSetup(response: SessionSetup): void {
    this.modes = response.modes ?? null;
    this.configOptions = response.configOptions ?? [];
    this.models = readSessionModels(response);
  }

  private async authenticate(trigger: AcpAuthContext["trigger"]): Promise<boolean> {
    const methodId = this.options.options.acpOptions?.selectAuthMethod?.({
      authMethods: this.authMethods,
      agentInfo: this.agentInfo,
      agentCapabilities: this.agentCapabilities,
      trigger,
    });
    if (methodId === null || methodId === undefined) return false;
    await this.call(this.connection.agent.request(methods.agent.authenticate, { methodId }));
    return true;
  }

  /** Retries a session request once after answering the agent's `auth_required`. */
  private async withAuthentication<Value>(operation: () => Promise<Value>): Promise<Value> {
    try {
      return await operation();
    } catch (error) {
      if (this.closing || !isAuthRequiredError(error)) throw error;
      if (!(await this.authenticate("auth_required"))) throw error;
      if (this.closing) throw error;
      return operation();
    }
  }

  private async finishSessionOpen(isConnectionClosed: () => boolean): Promise<void> {
    if (this.options.options.acpOptions?.waitForInitialCommands) {
      await this.waitForInitialCommands();
    }
    const quietPeriod = this.options.options.acpOptions?.loadReplayQuietPeriodMs;
    if (this.replayWindow && quietPeriod && quietPeriod > 0) {
      await this.waitForLoadReplay(quietPeriod, isConnectionClosed);
      if (this.acpSubagentsEnabled && this.subagents.isReplaying) {
        this.subagents.endReplay();
      }
      this.replayWindow = "skip";
    }
    if (this.processFailed && !isConnectionClosed()) {
      throw new Error(this.processFailureMessage ?? "ACP process exited during session open");
    }
  }

  async discover(cwd?: string): Promise<ProviderCatalog> {
    if (cwd === undefined && this.options.options.acpOptions?.workspaceOnlyCatalog) {
      return { models: [], modes: [] };
    }
    const response = await this.createNewSession(cwd ?? process.cwd(), [], undefined);
    this.adoptSessionSetup(response);
    let catalog = this.catalog();
    const acpOptions = this.options.options.acpOptions;
    if (acpOptions?.perModelThinkingOptions) {
      catalog = { ...catalog, models: await this.modelsWithOwnThinkingOptions(catalog) };
    }
    return {
      ...catalog,
      modes: availableModes(catalog.modes, acpOptions),
      defaultMode: acpOptions?.autoAcceptMode?.default
        ? acpOptions.autoAcceptMode.mode.id
        : catalog.defaultMode,
    };
  }

  /**
   * Selects each model in the discovery session to read the thinking options the agent lists for
   * it, then selects the opening model again for the transformers that run after discovery.
   */
  private async modelsWithOwnThinkingOptions(catalog: ProviderCatalog): Promise<ProviderModel[]> {
    const models: ProviderModel[] = [];
    for (const model of catalog.models) {
      await this.selectModel(model.id);
      const { thinkingOptions, thinkingOption } = this.configState();
      models.push({
        ...model,
        thinkingOptions: [...thinkingOptions],
        defaultThinkingOptionId: thinkingOption,
      });
    }
    if (catalog.defaultModel) await this.selectModel(catalog.defaultModel);
    return models;
  }

  private async selectModel(model: string): Promise<void> {
    if (this.configState().model === model) return;
    await this.applyNativeConfigChange({ target: "model", value: model });
  }

  private configState(): ProviderConfigState {
    return toProviderConfigState(this.modes, this.configOptions, this.models);
  }

  private catalog(): ProviderCatalog {
    return toProviderCatalog(this.configState());
  }

  async prompt(input: Extract<ProviderInput, { type: "session.prompt" }>): Promise<void> {
    if (this.closing || this.processFailed || this.activeRetirement) {
      throw new Error("ACP session is closed");
    }
    if (input.prompt.delivery === "steer") {
      await this.steer(input.prompt);
      return;
    }
    // The agent can open another turn of its own as soon as the running one settles.
    while (this.activeTurn) await this.endTurnForReplacement(this.activeTurn);
    const turnId = `acp:${input.prompt.clientMessageId}`;
    const prompt = this.acceptPrompt(input.prompt, turnId);
    this.emit({
      type: "session.turn",
      sessionId: this.options.boundarySessionId,
      turnId,
      state: "started",
    });
    const turn: ForegroundTurn = {
      kind: "foreground",
      turnId,
      settled: Promise.resolve(),
      cancelling: false,
      explicitStop: false,
      steerAbort: new AbortController(),
      retired: false,
      wirePromptsInFlight: 0,
      unansweredPrompts: 0,
      wireUnansweredPrompts: 0,
      steerSequence: 0,
      latestSteerReply: null,
      waitingSteers: [],
      lastPromptResponseWireSeq: null,
      postResponseMessageSeq: null,
      crossedEndTurn: false,
      replyState: "idle",
      deferred: null,
      outcome: null,
    };
    this.activeTurn = turn;
    turn.settled = this.runTurn(turn, prompt).finally(() => {
      turn.steerAbort.abort(new Error("Turn ended"));
      if (this.activeTurn !== turn) return;
      this.activeTurn = null;
      this.openPendingAutonomousTurn();
    });
  }

  private async endTurnForReplacement(active: ActiveTurn): Promise<void> {
    const isHeldOnlyByTools =
      active.kind === "foreground" && active.deferred !== null && active.wirePromptsInFlight === 0;
    if (isHeldOnlyByTools) {
      // Wire session/prompt already resolved; finish the deferred turn without sending
      // session/cancel so running background tools stay alive into the follow-up turn.
      this.finishDeferredTurn(active, { type: "complete", terminalizeTools: false });
    } else {
      const result = await this.interrupt({ explicitStop: false });
      if (result.retired) {
        // Notify caller that the session closed before failing the replacement prompt.
        this.options.onRetired?.(result.error);
        throw new Error(
          result.error?.message ?? "ACP session retired after stopping unresponsive turn",
        );
      }
    }
    await active.settled;
    if (this.closing || this.processFailed || this.activeRetirement) {
      throw new Error("ACP session is closed");
    }
  }

  /**
   * Applies what the agent reports about its own work. `running` opens a turn only when no prompt
   * owns the session, and `idle` ends only such a turn: a user's turn ends with its prompt response.
   */
  private applySessionState(update: SessionStateUpdate, wireSeq: number): void {
    if (this.replayWindow !== null || this.isShuttingDown()) return;
    if (update.backgroundActive !== undefined) this.backgroundActive = update.backgroundActive;
    const active = this.activeTurn;
    if (update.state === "idle") {
      this.autonomousTurnPending = false;
      if (active?.kind === "autonomous") this.finishAutonomousTurn(active, update);
      return;
    }
    if (active?.kind === "autonomous") return;
    // The agent may already be on its own work while the answered prompt's updates still drain.
    if (active && !this.isPostWirePrompt(active, wireSeq)) return;
    this.autonomousTurnPending = true;
    this.openPendingAutonomousTurn();
  }

  private openPendingAutonomousTurn(): void {
    if (!this.autonomousTurnPending || !this.readyEmitted || this.activeTurn) return;
    this.autonomousTurnPending = false;
    if (this.isShuttingDown() || this.activeRetirement) return;
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const turnId = `acp:autonomous:${randomUUID()}`;
    this.activeTurn = {
      kind: "autonomous",
      turnId,
      settled,
      settle,
      cancelling: false,
      explicitStop: false,
      steerAbort: new AbortController(),
      retired: false,
    };
    this.fallbackChunkIds.clear();
    this.emit({
      type: "session.turn",
      sessionId: this.options.boundarySessionId,
      turnId,
      state: "started",
    });
  }

  private finishAutonomousTurn(
    turn: AutonomousTurn,
    update: Extract<SessionStateUpdate, { state: "idle" }>,
  ): void {
    const defaultStopReason = turn.cancelling ? "cancelled" : "end_turn";
    const stopReason = update.stopReason ?? defaultStopReason;
    if (update.stopReason === "error") {
      this.finishTurn(turn.turnId, "failed", update.error);
    } else if (stopReason === "cancelled") {
      this.finishTurn(turn.turnId, "canceled", undefined, { suppressTrailingToolEcho: true });
    } else {
      this.finishTurn(turn.turnId, "completed");
    }
    this.releaseAutonomousTurn(turn);
  }

  private releaseAutonomousTurn(turn: AutonomousTurn): void {
    if (this.activeTurn === turn) this.activeTurn = null;
    turn.settle();
  }

  async interrupt({
    explicitStop = true,
  }: { explicitStop?: boolean } = {}): Promise<InterruptResult> {
    this.stopCount += 1;
    const active = this.activeTurn;
    if (active) {
      if (explicitStop) active.explicitStop = true;
      active.steerAbort.abort(new Error("Turn was interrupted"));
    }
    if (this.activeRetirement) return this.activeRetirement;
    if (this.activeInterrupt) return this.activeInterrupt;
    if (this.pendingRetirement) {
      const pending = this.pendingRetirement;
      const killGraceMs =
        this.options.options.acpOptions?.interruptKillGraceMs ?? DEFAULT_INTERRUPT_KILL_GRACE_MS;
      const retry = this.closeAndRetire(
        pending.turnId,
        {
          force: true,
          timeoutMs: killGraceMs,
          killGraceMs,
        },
        pending.error,
      ).catch((error) => {
        if (this.activeRetirement === retry) this.activeRetirement = null;
        throw error;
      });
      this.activeRetirement = retry;
      return retry;
    }
    if (this.closing || this.processFailed) {
      if (this.retirementFinalized || !active) {
        // Retiring announces the session gone, so the process must be confirmed gone first.
        await this.close();
        return { retired: true };
      }
    }
    if (active) active.cancelling = true;
    // Questions asked between turns are withdrawn with the agent's background work.
    this.finishTurnPermissions(undefined);
    if (!active) {
      await this.call(
        this.connection.agent.notify(methods.agent.session.cancel, {
          sessionId: this.nativeSessionId,
        }),
      );
      return { retired: false };
    }
    if (active.kind === "foreground" && this.steerPendingPrompt) {
      active.outcome = { type: "cancel" };
      this.rejectUnsentSteers(active);
    }
    if (active.kind === "foreground" && active.deferred) {
      const retirement = this.retireDeferredTurn(active).catch((error) => {
        if (this.activeRetirement === retirement) this.activeRetirement = null;
        throw error;
      });
      this.activeRetirement = retirement;
      return retirement;
    }
    const interrupting = this.interruptActiveTurn(active).finally(() => {
      if (this.activeInterrupt === interrupting) this.activeInterrupt = null;
    });
    this.activeInterrupt = interrupting;
    return interrupting;
  }

  private async interruptActiveTurn(active: ActiveTurn): Promise<InterruptResult> {
    // An agent may wait for its outstanding permission replies before ending the prompt.
    this.finishTurnPermissions(active.turnId);
    let cancelWriteSettled = false;
    const cancelWrite = this.call(
      this.connection.agent.notify(methods.agent.session.cancel, {
        sessionId: this.nativeSessionId,
      }),
    )
      .catch(() => undefined)
      .finally(() => {
        cancelWriteSettled = true;
      });
    const graceMs = this.options.options.acpOptions?.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    if (await settlesWithin(active.settled, graceMs)) {
      await settlesWithin(cancelWrite, 50);
      return { retired: false };
    }
    if (this.closing || this.activeTurn !== active) {
      return { retired: false };
    }
    const retirement = this.retireUnresponsiveTurn(active, !cancelWriteSettled).catch((error) => {
      if (this.activeRetirement === retirement) this.activeRetirement = null;
      throw error;
    });
    this.activeRetirement = retirement;
    return retirement;
  }

  private finalizeRetiredTurn(turnId: string, emitRetired: boolean, error?: ProviderError): void {
    if (this.retirementFinalized) return;
    this.retirementFinalized = true;
    this.pendingRetirement = null;
    if (this.activeTurn?.turnId === turnId) {
      this.activeTurn.steerAbort.abort(new Error("Turn retired"));
      this.activeTurn = null;
    }
    this.finishTurn(turnId, "canceled", undefined, {
      suppressTrailingToolEcho: true,
    });
    if (emitRetired) this.options.onRetired?.(error);
  }

  private whenCloseSettles(): Promise<void> | null {
    const child = this.child;
    if (child) {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const done = () => {
          child.off("exit", done);
          child.off("close", done);
          resolve();
        };
        child.once("exit", done);
        child.once("close", done);
      });
    }
    return this.whenConnectorClosed();
  }

  private async closeAndRetire(
    turnId: string,
    options: { force: boolean; timeoutMs: number; killGraceMs?: number },
    error?: ProviderError,
  ): Promise<InterruptResult> {
    const attempt = { turnId, error };
    this.pendingRetirement = attempt;
    try {
      await this.close(options);
    } catch (closeError) {
      void this.whenCloseSettles()?.then(
        () => {
          // A retry owns retirement once it starts. Its request must complete before session closure.
          if (this.pendingRetirement === attempt) this.finalizeRetiredTurn(turnId, true, error);
          return undefined;
        },
        () => undefined,
      );
      throw closeError;
    }
    this.finalizeRetiredTurn(turnId, false, error);
    return { retired: true, ...(error ? { error } : {}) };
  }

  private markOpenToolsCanceled(): void {
    for (const id of this.liveOpenToolIds) this.canceledToolCallIds.add(id);
    for (const id of this.replacedOpenToolIds) this.canceledToolCallIds.add(id);
  }

  private async retireUnresponsiveTurn(
    active: ActiveTurn,
    forceClose: boolean,
  ): Promise<InterruptResult> {
    active.retired = true;
    this.markOpenToolsCanceled();
    const killGraceMs =
      this.options.options.acpOptions?.interruptKillGraceMs ?? DEFAULT_INTERRUPT_KILL_GRACE_MS;
    const error: ProviderError | undefined = canRestoreSessions(this.agentCapabilities)
      ? undefined
      : {
          message: `Stopped unresponsive ${this.options.options.id} process after cancel timed out. This provider does not support session resume; start a new agent or reload to continue.`,
        };
    return this.closeAndRetire(
      active.turnId,
      { force: forceClose, timeoutMs: killGraceMs, killGraceMs },
      error,
    );
  }

  private async retireDeferredTurn(active: ForegroundTurn): Promise<InterruptResult> {
    active.retired = true;
    // Record open tools owned by Stop before writing session/cancel so any failure
    // update arriving during cancel preserves their canceled state.
    this.markOpenToolsCanceled();
    let cancelTimedOut = false;
    if (!this.closing) {
      try {
        await withTimeout(
          this.call(
            this.connection.agent.notify(methods.agent.session.cancel, {
              sessionId: this.nativeSessionId,
            }),
          ),
          1_000,
          `ACP session ${this.nativeSessionId} did not accept cancel`,
        );
      } catch {
        cancelTimedOut = true;
      } finally {
        // An agent may wait for its outstanding permission replies before ending the prompt.
        this.finishTurnPermissions(active.turnId);
      }
    }
    // ACP v1 has no response or end boundary for session/cancel once session/prompt
    // already returned. Close the process first while the turn still appears running,
    // then emit the canceled turn synchronously before request.completed and session.closed
    // so queued work and config changes immediately observe the retired session.
    return this.closeAndRetire(active.turnId, { force: cancelTimedOut, timeoutMs: 1_000 });
  }

  /** Selects the most recent sessions from a bounded scan of the provider's pages. */
  async listSessions({
    cwd,
    query,
    limit,
    extraScanDeadline,
    signal,
  }: {
    cwd?: string;
    query?: string;
    limit?: number;
    extraScanDeadline: number;
    signal: AbortSignal;
  }): Promise<SessionInfo[]> {
    const wanted = Math.min(limit ?? SESSION_SCAN_LIMIT, SESSION_SCAN_LIMIT);
    const candidates: { session: SessionInfo; updatedAt: number }[] = [];
    const keepNewest = () => {
      candidates.sort((a, b) => b.updatedAt - a.updatedAt);
      if (candidates.length > wanted) candidates.length = wanted;
    };
    let scanned = 0;
    let cursor: string | undefined;
    for (let pages = 0; pages < SESSION_SCAN_LIMIT; pages += 1) {
      // Raw rows govern paging and timeouts even if none of them match.
      const remainingMs =
        cursor && scanned >= wanted ? extraScanDeadline - performance.now() : undefined;
      if (remainingMs !== undefined && remainingMs <= 0) break;
      const request = this.call(
        this.connection.agent.request(methods.agent.session.list, { cwd, cursor }),
      );
      const page =
        remainingMs === undefined
          ? await request
          : await withTimeout(request, remainingMs, "ACP listing scan budget expired").catch(
              () => undefined,
            );
      if (!page) break;
      // A search can use the full response even when the page exceeds the paging budget.
      const count = query
        ? page.sessions.length
        : Math.min(page.sessions.length, SESSION_SCAN_LIMIT - scanned);
      for (let index = 0; index < count; index += 1) {
        if (index > 0 && index % 4096 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          signal.throwIfAborted();
        }
        const session = page.sessions[index];
        if (!matchesSessionQuery(session, query)) continue;
        candidates.push({ session, updatedAt: Date.parse(session.updatedAt ?? "") || 0 });
        // ACP pages can be unordered and arbitrarily large. Stable sorts preserve ties.
        if (candidates.length === 2 * SESSION_SCAN_LIMIT) keepNewest();
      }
      scanned += page.sessions.length;
      cursor = page.nextCursor ?? undefined;
      if (!cursor || scanned >= SESSION_SCAN_LIMIT) break;
    }
    keepNewest();
    return candidates.map(({ session }) => session);
  }

  async drainNotifications(): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await this.notificationLane;
  }

  respondToPermission(
    permissionId: string,
    response: Extract<ProviderInput, { type: "session.permission" }>["response"],
  ): void {
    const pending = this.permissions.get(permissionId);
    if (!pending) return;
    const active = this.activeTurn;
    if (active?.cancelling && this.isOwnedByActiveTurn(pending)) {
      return;
    }
    if (pending.kind === "elicitation") {
      this.closePermission(permissionId, () => pending.resolve(pending.form.respond(response)));
      return;
    }
    if (pending.kind === "prompt") {
      this.closePermission(permissionId, () => pending.resolve(response));
      return;
    }
    const selected = selectPermissionOption(pending.request.options, response);
    if (response.selectedActionId !== undefined && !selected) {
      throw new Error(
        `ACP permission action '${response.selectedActionId}' does not exist or does not match '${response.behavior}' behavior`,
      );
    }
    this.closePermission(permissionId, () =>
      pending.resolve({
        outcome: selected
          ? { outcome: "selected", optionId: selected.optionId }
          : { outcome: "cancelled" },
      }),
    );
  }

  private finishTurnPermissions(turnId: string | undefined): void {
    for (const [permissionId, pending] of this.permissions) {
      if (pending.ownerSessionId !== this.nativeSessionId || pending.turnId !== turnId) continue;
      this.closePermission(permissionId, () => pending.cancel());
    }
  }

  /** An agent that ends a tool call has withdrawn the permission it asked for that call. */
  private dropToolPermission(ownerSessionId: string, toolCallId: string): void {
    const permissionId = toolPermissionId(ownerSessionId, toolCallId);
    const pending = this.permissions.get(permissionId);
    if (pending?.kind !== "tool") return;
    this.closePermission(permissionId, () => pending.cancel());
  }

  private isOwnedByActiveTurn(pending: PendingPermission): boolean {
    return (
      this.activeTurn !== null &&
      pending.ownerSessionId === this.nativeSessionId &&
      pending.turnId === this.activeTurn.turnId
    );
  }

  private hasActiveTurnPermissions(): boolean {
    for (const pending of this.permissions.values()) {
      if (this.isOwnedByActiveTurn(pending)) return true;
    }
    return false;
  }

  private dropForeignToolPermission(params: unknown): void {
    const sessionId = namedSessionId(params);
    if (!sessionId || !this.nativeSessionId || sessionId === this.nativeSessionId) return;
    const { update } = params as { update?: unknown };
    if (typeof update !== "object" || update === null) return;
    const { sessionUpdate, toolCallId, status } = update as {
      sessionUpdate?: unknown;
      toolCallId?: unknown;
      status?: unknown;
    };
    if (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") return;
    if (status !== "completed" && status !== "failed") return;
    if (typeof toolCallId !== "string") return;
    this.dropToolPermission(sessionId, toolCallId);
  }

  private closePermission(permissionId: string, answer: () => void): void {
    const pending = this.permissions.get(permissionId);
    if (!pending) return;
    this.permissions.delete(permissionId);
    pending.cleanup?.();
    answer();
    this.emit({
      type: "session.permission_resolved",
      sessionId: this.options.boundarySessionId,
      permissionId,
    });
    if (this.foregroundTurn?.deferred && this.isOwnedByActiveTurn(pending)) {
      this.scheduleDeferredSettle();
    }
  }

  /** Registers a question for the user. Every permission goes through here and `closePermission`. */
  private openPermission(
    pending: PendingPermission,
    request: ProviderPermissionRequest,
    signal?: AbortSignal,
  ): void {
    const isRootSession = pending.ownerSessionId === this.nativeSessionId;
    const wireTurnId = isRootSession ? pending.turnId : null;
    const onAbort = signal
      ? () => {
          // Connection close aborts every incoming request signal too; let handleUnexpectedExit
          // and settlePendingWork observe hasPendingWork() before clearing permissions.
          if (this.connection.signal.aborted) return;
          this.closePermission(request.id, () => pending.cancel());
        }
      : undefined;
    if (signal && onAbort) {
      pending.cleanup = () => signal.removeEventListener("abort", onAbort);
    }
    this.permissions.set(request.id, pending);
    if (signal && onAbort) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      if (this.foregroundTurn?.deferred && this.isOwnedByActiveTurn(pending)) {
        this.scheduleDeferredSettle();
      }
      this.emit({
        type: "session.permission",
        sessionId: this.options.boundarySessionId,
        request,
        ...(wireTurnId === undefined ? {} : { turnId: wireTurnId }),
      });
    } catch (error) {
      this.permissions.delete(request.id);
      pending.cleanup?.();
      throw error;
    }
  }

  private canAskUser(): boolean {
    if (!this.isOpen || this.isInteractionClosed()) return false;
    return !this.activeTurn?.cancelling;
  }

  /**
   * Binds questions to the moment their agent request arrived. A handler can still be working when
   * that turn ends or the user presses Stop, and must not ask the user afterwards.
   */
  private captureArrival(stops = this.stopCount): RequestArrival {
    const turn = this.activeTurn;
    return {
      turnId: turn?.turnId,
      isExpired: () => this.stopCount !== stops || (turn !== null && this.activeTurn !== turn),
    };
  }

  private promptPermissionForRequest(
    arrival: RequestArrival,
  ): AcpRequestContext["promptPermission"] {
    return (request) => {
      if (arrival.isExpired() || !this.canAskUser()) {
        return Promise.resolve({ behavior: "deny" });
      }
      const id = `prompt:${++this.promptSequence}`;
      return new Promise((resolve) => {
        this.openPermission(
          {
            kind: "prompt",
            ownerSessionId: this.nativeSessionId,
            turnId: arrival.turnId,
            resolve,
            cancel: () => resolve({ behavior: "deny" }),
          },
          { ...request, id },
        );
      });
    };
  }

  private promptFormElicitationForRequest(
    arrival: RequestArrival,
    signal: AbortSignal,
  ): AcpRequestContext["promptFormElicitation"] {
    return (request) => {
      const withdrawn = signal.aborted || arrival.isExpired();
      if (withdrawn || this.isInteractionClosed() || this.activeTurn?.cancelling) {
        return Promise.resolve({ action: "cancel" });
      }
      if (!this.isOpen || arrival.turnId === undefined) {
        return Promise.resolve({ action: "decline" });
      }
      return this.promptForm(
        {
          mode: "form",
          message: request.message,
          requestedSchema: request.requestedSchema,
        },
        {
          ownerSessionId: this.nativeSessionId,
          title: request.title,
          turnId: arrival.turnId,
        },
        signal,
      );
    };
  }

  /**
   * Waits until everything the agent sent before a request has been applied. That includes its own
   * turn, which opens only once the answered prompt's turn has settled: a question asked in that
   * turn must not be cancelled with the previous one.
   */
  private async precedingUpdates(): Promise<void> {
    await this.notificationLane;
    // A prompt's turn held open by its tools can itself be waiting for this request's answer.
    if (this.options.options.acpOptions?.deferTurnOnRunningTools) return;
    if (this.autonomousTurnPending) await this.activeTurn?.settled;
  }

  private async incomingRequest(
    method: string,
    params: unknown,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const stops = this.stopCount;
    let arrival = this.captureArrival(stops);
    await this.precedingUpdates();
    // An agent's own turn that is open by now was announced before this request.
    if (this.activeTurn?.kind === "autonomous") arrival = this.captureArrival(stops);
    const request = { method, params: jsonValue(params ?? null) };
    const context: AcpRequestContext = {
      sessionId: this.options.boundarySessionId,
      nativeSessionId: this.nativeSessionId || undefined,
      request: this.request,
      config: this.publishingConfigAccess(),
      promptPermission: this.promptPermissionForRequest(arrival),
      promptFormElicitation: this.promptFormElicitationForRequest(arrival, signal),
      emit: (update) => this.emitVendorUpdate(update),
    };
    for (const transformer of this.transformers) {
      const outcome = await transformer.request?.(request, context);
      // JSON-RPC allows any JSON result; the SDK types extension results as objects.
      if (outcome?.handled) return outcome.result as Record<string, unknown>;
    }
    throw RequestError.methodNotFound(method);
  }

  configure(
    changes: Extract<ProviderInput, { type: "session.configure" }>["changes"],
  ): Promise<void> {
    return this.inConfigLane(() => this.commitConfiguration(changes));
  }

  private inConfigLane<Value>(operation: () => Promise<Value>): Promise<Value> {
    const result = this.configLane.then(operation);
    this.configLane = result.catch(() => undefined);
    return result;
  }

  private async commitConfiguration(
    changes: Extract<ProviderInput, { type: "session.configure" }>["changes"],
  ): Promise<void> {
    const autoAcceptMode = this.options.options.acpOptions?.autoAcceptMode;
    if (
      autoAcceptMode &&
      changes.mode !== undefined &&
      (changes.mode === autoAcceptMode.mode.id) !== this.autoAccept &&
      (this.activeTurn || this.permissions.size > 0)
    ) {
      throw new Error(
        `Finish or stop the current turn before switching to or from ${autoAcceptMode.mode.label}.`,
      );
    }
    const requested: AcpConfigChange[] = [];
    if (changes.model !== undefined) requested.push({ target: "model", value: changes.model });
    if (changes.mode !== undefined) requested.push({ target: "mode", value: changes.mode });
    if (changes.thinkingOption !== undefined) {
      requested.push({ target: "thinking", value: changes.thinkingOption });
    }
    for (const [id, value] of Object.entries(changes.providerOptions ?? changes.settings ?? {})) {
      requested.push({ target: "setting", id, value: jsonValue(value) });
    }
    const ordered = this.inAgentOrder(requested);
    const previousAutoAccept = this.autoAccept;
    const previousModes = this.modes ? structuredClone(this.modes) : null;
    const previousOptions = structuredClone(this.configOptions);
    const previousModels = this.models;
    this.configTransaction = true;
    this.stagedTransformerConfig = null;
    let committedConfig: ProviderConfigState | null = null;
    try {
      for (const change of ordered) await this.applyConfigChange(change);
      committedConfig = this.stagedTransformerConfig ?? this.configState();
    } catch (error) {
      try {
        await this.restoreConfig(previousModes, previousOptions, previousModels);
      } catch (rollbackError) {
        const failure = new AggregateError(
          [error, rollbackError],
          `ACP configuration failed and rollback could not restore the previous state`,
        );
        this.emit({
          type: "session.runtime_failed",
          sessionId: this.options.boundarySessionId,
          error: toProviderError(failure),
        });
        await this.close();
        throw failure;
      }
      this.autoAccept = previousAutoAccept;
      this.modes = previousModes;
      this.configOptions = previousOptions;
      this.models = previousModels;
      this.stagedTransformerConfig = null;
      throw error;
    } finally {
      this.configTransaction = false;
    }
    this.stagedTransformerConfig = null;
    this.emitConfigSnapshot(committedConfig);
  }

  async closeSession(): Promise<void> {
    this.closingSession = true;
    this.disconnectSubagents();
    const closingObservers = this.closeObservers();
    if (closingObservers) await closingObservers;
    if (this.cancelPendingPermissions()) {
      // Let the ACP SDK flush the cancel response on the wire before closing the session/stream.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (this.nativeSessionId && !this.closing) {
      await withTimeout(
        this.call(
          this.connection.agent.request(methods.agent.session.close, {
            sessionId: this.nativeSessionId,
          }),
        ),
        1_000,
        `ACP session ${this.nativeSessionId} did not close`,
      ).catch(() => undefined);
    }
    await this.close();
  }

  /** Closes any open ACP child sessions on the provider connection before the root closes. */
  closeSubagentSessions(): void {
    if (!this.acpSubagentsEnabled || !this.sessionTree) return;
    for (const closedEvent of this.sessionTree.closeDescendants(this.options.boundarySessionId)) {
      this.emit(closedEvent);
    }
  }

  close(options?: { force?: boolean; timeoutMs?: number; killGraceMs?: number }): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const promise = this.closeInternal(options).catch((error) => {
      if (this.closePromise === promise) this.closePromise = null;
      throw error;
    });
    this.closePromise = promise;
    return promise;
  }

  private async closeInternal(options?: {
    force?: boolean;
    timeoutMs?: number;
    killGraceMs?: number;
  }): Promise<void> {
    this.options.signal?.removeEventListener("abort", this.onShutdown);
    this.releaseOrderedLoad(false);
    const closingObservers = this.closeObservers();
    if (closingObservers) await closingObservers;
    this.settlePendingWork();
    await this.closeConnector(options);
    const child = this.child;
    if (!child || this.processFailed) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      destroyChildStreams(child);
      return;
    }
    // Wait for process exit rather than stream "close" alone: on Windows, a grandchild that
    // inherited stdio handles can keep the pipes open long after the ACP child exits.
    const exited = new Promise<void>((resolve) => {
      const done = () => {
        child.off("exit", done);
        child.off("close", done);
        resolve();
      };
      child.once("exit", done);
      child.once("close", done);
    });
    const killGraceMs = options?.killGraceMs ?? 1_000;
    await terminateProcess(child, "SIGTERM");
    if (await settlesWithin(exited, killGraceMs)) {
      destroyChildStreams(child);
      return;
    }
    await terminateProcess(child);
    destroyChildStreams(child);
    if (!(await settlesWithin(exited, 1_000))) {
      throw new Error(`ACP provider ${this.options.options.id} did not terminate after SIGKILL`);
    }
  }

  private async applyInitialConfig(config: ProviderSessionConfig): Promise<void> {
    const requested: AcpConfigChange[] = [];
    if (config.model) requested.push({ target: "model", value: config.model });
    const autoAcceptMode = this.options.options.acpOptions?.autoAcceptMode;
    const { settings, legacyAutoAccept } = this.withoutLegacyAutoAccept(
      jsonRecord(config.providerOptions ?? config.settings),
    );
    // The toggle stays saved after a mode is chosen here, so it counts only while the saved mode
    // is one the generic adapter wrote.
    const mode =
      legacyAutoAccept && autoAcceptMode && !this.offersMode(config.mode)
        ? autoAcceptMode.mode.id
        : (config.mode ?? (autoAcceptMode?.default ? autoAcceptMode.mode.id : undefined));
    if (mode) requested.push({ target: "mode", value: mode });
    if (config.thinkingOption) {
      requested.push({ target: "thinking", value: config.thinkingOption });
    }
    for (const [id, value] of Object.entries(settings)) {
      requested.push({ target: "setting", id, value });
    }
    for (const change of this.inAgentOrder(requested)) await this.applyConfigChange(change);
  }

  private offersMode(mode: string | undefined): boolean {
    if (mode === undefined) return false;
    if (mode === this.options.options.acpOptions?.autoAcceptMode?.mode.id) return true;
    return this.catalog().modes.some(({ id }) => id === mode);
  }

  /** Reads the generic ACP adapter's saved Auto Accept toggle unless the agent has such a setting. */
  private withoutLegacyAutoAccept(settings: Readonly<Record<string, JsonValue>>): {
    settings: Readonly<Record<string, JsonValue>>;
    legacyAutoAccept: boolean;
  } {
    if (this.configOptions.some((option) => option.id === LEGACY_AUTO_ACCEPT_SETTING)) {
      return { settings, legacyAutoAccept: false };
    }
    const { [LEGACY_AUTO_ACCEPT_SETTING]: saved, ...rest } = settings;
    return { settings: rest, legacyAutoAccept: saved === true };
  }

  // One option can reset another: choosing an fx provider also selects that provider's saved
  // model, so a model applied first would be lost. Agents list the option that decides first.
  private inAgentOrder(changes: readonly AcpConfigChange[]): AcpConfigChange[] {
    const position = (change: AcpConfigChange): number => {
      if (change.target === "model" && this.usesSessionModels()) return -1;
      const configId = this.configIdFor(change);
      const index = this.configOptions.findIndex((option) => option.id === configId);
      return index === -1 ? this.configOptions.length : index;
    };
    return changes.toSorted((left, right) => position(left) - position(right));
  }

  private usesSessionModels(): boolean {
    return listedSessionModels(this.configOptions, this.models) !== null;
  }

  private async setSessionModel(modelId: string): Promise<void> {
    await this.call(
      this.connection.agent.request("session/set_model", {
        sessionId: this.nativeSessionId,
        modelId,
      }),
    );
    if (this.models) this.models = { ...this.models, currentModelId: modelId };
  }

  private configIdFor(change: AcpConfigChange): string | undefined {
    if (change.target === "setting") return change.id;
    if (change.target === "model") return modelOption(this.configOptions)?.id;
    if (change.target === "thinking") {
      return this.configOptions.find((option) => option.category === "thought_level")?.id;
    }
    return modeOption(this.configOptions)?.id;
  }

  private async applyConfigChange(change: AcpConfigChange): Promise<void> {
    const autoAcceptMode = this.options.options.acpOptions?.autoAcceptMode;
    if (
      change.target === "mode" &&
      autoAcceptMode &&
      (this.autoAccept || change.value === autoAcceptMode.mode.id)
    ) {
      const enableAutoAccept = change.value === autoAcceptMode.mode.id;
      const nativeMode = enableAutoAccept ? autoAcceptMode.nativeMode : change.value;
      this.autoAccept = false;
      if (nativeMode !== this.nativeModeId()) {
        await this.applyNativeConfigChange({ target: "mode", value: nativeMode });
      }
      if (nativeMode !== this.nativeModeId()) {
        throw new Error(`ACP agent did not switch to mode '${nativeMode}'`);
      }
      this.autoAccept = enableAutoAccept;
      return;
    }
    const context: AcpConfigureContext = {
      ...this.configContext(),
      nativeSessionId: this.nativeSessionId,
      catalog: () => this.catalog(),
      apply: (nativeChange) => this.applyNativeConfigChange(nativeChange),
    };
    for (const transformer of this.transformers) {
      if ((await transformer.configure?.(change, context)) === "handled") {
        return;
      }
    }
    await this.applyNativeConfigChange(change);
  }

  private async applyNativeConfigChange(change: AcpConfigChange): Promise<void> {
    if (change.target === "mode" && this.modes && !modeOption(this.configOptions)) {
      if (!change.value) {
        throw new Error("ACP session does not expose mode configuration");
      }
      await this.call(
        this.connection.agent.request(methods.agent.session.setMode, {
          sessionId: this.nativeSessionId,
          modeId: change.value,
        }),
      );
      this.modes = { ...this.modes, currentModeId: change.value };
      return;
    }
    if (change.target === "model" && this.usesSessionModels()) {
      if (!change.value) throw new Error("ACP configuration model cannot be cleared");
      await this.setSessionModel(change.value);
      return;
    }
    const configId = this.configIdFor(change);
    if (!configId) {
      throw new Error(`ACP session does not expose ${change.target} configuration`);
    }
    if (change.value === null) {
      throw new Error(`ACP configuration ${configId} cannot be cleared`);
    }
    const response = await this.call(
      this.connection.agent.request(methods.agent.session.setConfigOption, {
        sessionId: this.nativeSessionId,
        configId,
        ...(typeof change.value === "boolean"
          ? { type: "boolean" as const, value: change.value }
          : { value: String(change.value) }),
      }),
    );
    this.configOptions = response.configOptions;
  }

  private agentMetadata(): JsonValue {
    return jsonValue(this.agentCapabilities._meta ?? null);
  }

  configContext() {
    return {
      sessionId: this.options.boundarySessionId,
      config: this.configAccess(),
      request: this.request,
    };
  }

  private async extRequest(
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<JsonValue> {
    signal?.throwIfAborted();
    return jsonValue(await this.call(this.connection.agent.request(method, params), signal));
  }

  private readonly request: AcpRequest = (method, params) => this.extRequest(method, params);

  private configAccess(): AcpConfigAccess {
    return {
      read: async () => configValues(this.configOptions),
      set: async (id, value) => {
        if (typeof value !== "string" && typeof value !== "boolean") {
          throw new Error(`ACP configuration ${id} accepts only string or boolean values`);
        }
        const response = await this.call(
          this.connection.agent.request(methods.agent.session.setConfigOption, {
            sessionId: this.nativeSessionId,
            configId: id,
            ...(typeof value === "boolean" ? { type: "boolean" as const, value } : { value }),
          }),
        );
        this.configOptions = response.configOptions;
      },
    };
  }

  /**
   * Config access for changes made outside a `session.configure`, which Paseo must be told of.
   * Writes wait for a running configuration change, so its rollback cannot undo them.
   */
  private publishingConfigAccess(): AcpConfigAccess {
    const access = this.configAccess();
    return {
      read: () => access.read(),
      set: (id, value) =>
        this.inConfigLane(async () => {
          await access.set(id, value);
          this.emitConfig();
        }),
    };
  }

  private emitConfig(): void {
    if (this.configTransaction) return;
    this.emitConfigSnapshot(this.configState());
  }

  private nativeModeId(): string | undefined {
    return selectedValue(modeOption(this.configOptions)) ?? this.modes?.currentModeId;
  }

  private emitConfigSnapshot(config: ProviderConfigState): void {
    const acpOptions = this.options.options.acpOptions;
    const autoAcceptMode = acpOptions?.autoAcceptMode;
    if (autoAcceptMode && this.nativeModeId() !== autoAcceptMode.nativeMode) {
      this.autoAccept = false;
    }
    config = {
      ...config,
      mode: autoAcceptMode && this.autoAccept ? autoAcceptMode.mode.id : config.mode,
      modes: availableModes(config.modes, acpOptions),
    };
    const context = { sessionId: this.options.boundarySessionId };
    for (const transformer of this.transformers) {
      config = transformer.config?.(config, context) ?? config;
    }
    this.emit({
      type: "session.config",
      sessionId: this.options.boundarySessionId,
      config,
    });
  }

  private async restoreConfig(
    modes: NewSessionResponse["modes"],
    options: readonly SessionConfigOption[],
    models: AcpSessionModels | null,
  ): Promise<void> {
    const listed = listedSessionModels(options, models);
    if (listed && this.models?.currentModelId !== listed.currentModelId) {
      await this.setSessionModel(listed.currentModelId);
    }
    if (
      !modeOption(options) &&
      modes?.currentModeId &&
      this.modes?.currentModeId !== modes.currentModeId
    ) {
      await this.call(
        this.connection.agent.request(methods.agent.session.setMode, {
          sessionId: this.nativeSessionId,
          modeId: modes.currentModeId,
        }),
      );
    }
    const currentValues = configValues(this.configOptions);
    for (const option of options) {
      const value = option.currentValue;
      if (currentValues[option.id] === value) continue;
      await this.call(
        this.connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId: this.nativeSessionId,
          configId: option.id,
          ...(typeof value === "boolean" ? { type: "boolean" as const, value } : { value }),
        }),
      );
    }
  }

  private isPermissionRequestCancelled(isRootSession: boolean, signal?: AbortSignal): boolean {
    if (this.isInteractionClosed() || signal?.aborted) return true;
    return isRootSession && this.activeTurn?.cancelling === true;
  }

  private async requestPermission(
    request: RequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<RequestPermissionResponse> {
    await this.precedingUpdates();
    const isRootSession = request.sessionId === this.nativeSessionId;
    const child =
      this.acpSubagentsEnabled && !isRootSession
        ? this.subagents.getChild(request.sessionId)
        : undefined;
    if (this.isPermissionRequestCancelled(isRootSession, signal)) {
      return { outcome: { outcome: "cancelled" } };
    }
    if (
      this.autoAccept &&
      this.nativeModeId() === this.options.options.acpOptions?.autoAcceptMode?.nativeMode
    ) {
      const allowOptions = request.options.filter((option) => option.kind.startsWith("allow"));
      const allowOnce = allowOptions.find((option) => option.kind === "allow_once");
      if (
        allowOnce &&
        new Set(allowOptions.map((option) => option.kind)).size === allowOptions.length
      ) {
        return { outcome: { outcome: "selected", optionId: allowOnce.optionId } };
      }
    }
    const permissionId = toolPermissionId(request.sessionId, request.toolCall.toolCallId);
    const childState = isRootSession ? undefined : this.childSessions.get(request.sessionId);
    const { presentation } = this.presentToolCall({
      update: request.toolCall,
      sessionId: childState?.routingSessionId ?? this.options.boundarySessionId,
      tool: isRootSession
        ? this.toolCalls.get(request.toolCall.toolCallId)
        : childState?.toolCalls.get(request.toolCall.toolCallId),
    });
    const baseTitle = request.toolCall.title ?? presentation.title;
    let title = request.toolCall.title ?? undefined;
    let description: string | undefined;
    let metadata: Record<string, JsonValue> | undefined;
    if (child) {
      title = `${child.displayLabel}: ${baseTitle}`;
      description = child.description
        ? `${child.displayLabel} (${child.description})`
        : child.displayLabel;
      metadata = {
        childSessionId: child.nativeSessionId,
        childTitle: child.displayLabel,
      };
    }
    return new Promise((resolve) => {
      this.openPermission(
        {
          kind: "tool",
          ownerSessionId: request.sessionId,
          request,
          resolve,
          cancel: () => resolve({ outcome: { outcome: "cancelled" } }),
          turnId: isRootSession ? this.activeTurn?.turnId : undefined,
        },
        {
          id: permissionId,
          name: presentation.name ?? presentation.title,
          ...(presentation.mcp ? { mcp: presentation.mcp } : {}),
          kind: "tool",
          title,
          ...(description ? { description } : {}),
          input: jsonRecord(request.toolCall.rawInput),
          detail: this.toolCallDetail(presentation),
          actions: request.options.map((option) => ({
            id: option.optionId,
            label: option.name,
            behavior: option.kind.startsWith("allow") ? "allow" : "deny",
          })),
          ...(metadata ? { metadata } : {}),
        },
        signal,
      );
    });
  }

  private promptForm(
    request: AcpFormElicitationInput,
    options: {
      ownerSessionId: string;
      toolName?: string;
      toolCallId?: string;
      title?: string;
      child?: { nativeSessionId: string; displayLabel: string };
      turnId: string | undefined;
    },
    signal?: AbortSignal,
  ): Promise<AcpFormElicitationResponse> {
    const form = AcpFormElicitation.parse(request, {
      toolName: options.toolName,
      title: options.title,
    });
    if (!form) {
      return Promise.resolve({ action: "decline" });
    }
    const permissionId = options.toolCallId
      ? `elicitation:${options.toolCallId}:${++this.elicitationSequence}`
      : `elicitation:${++this.elicitationSequence}`;
    const child = options.child;
    const decoratedRequest: ProviderPermissionRequest = {
      id: permissionId,
      ...form.request,
      ...(child
        ? {
            title: form.request.title
              ? `${child.displayLabel}: ${form.request.title}`
              : child.displayLabel,
            metadata: {
              ...form.request.metadata,
              childSessionId: child.nativeSessionId,
              childTitle: child.displayLabel,
            },
          }
        : {}),
    };
    return new Promise((resolve) => {
      this.openPermission(
        {
          kind: "elicitation",
          ownerSessionId: options.ownerSessionId,
          form,
          resolve,
          cancel: () => resolve({ action: "cancel" }),
          turnId: options.turnId,
        },
        decoratedRequest,
        signal,
      );
    });
  }

  private async createElicitation(
    request: CreateElicitationRequest,
    signal?: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    await this.precedingUpdates();
    const ownerSessionId =
      "sessionId" in request && typeof request.sessionId === "string" ? request.sessionId : null;
    if (request.mode !== "form" || !ownerSessionId || !this.nativeSessionId || !this.isOpen) {
      return { action: "decline" };
    }
    const isRootSession = ownerSessionId === this.nativeSessionId;
    if (this.isPermissionRequestCancelled(isRootSession, signal)) {
      return { action: "cancel" };
    }
    const child =
      this.acpSubagentsEnabled && !isRootSession
        ? this.subagents.getChild(ownerSessionId)
        : undefined;
    const toolCallId =
      "toolCallId" in request && typeof request.toolCallId === "string"
        ? request.toolCallId
        : undefined;
    const toolMap = isRootSession
      ? this.toolCalls
      : this.childSessions.get(ownerSessionId)?.toolCalls;
    const toolName = toolCallId ? toolMap?.get(toolCallId)?.presentation.name : undefined;
    const turnId = isRootSession ? this.activeTurn?.turnId : undefined;
    return this.promptForm(
      request,
      { ownerSessionId, toolName, toolCallId, child, turnId },
      signal,
    );
  }

  private shouldBypassSessionUpdateRouter(message: unknown): boolean {
    if (!isSessionUpdateNotification(message)) return false;
    if (isUnknownSessionUpdateTag(message.params)) return true;
    return !this.acpSubagentsEnabled && this.belongsToOtherSession(message.params);
  }

  private observeOutgoingMessage(message: AnyMessage): void {
    if (!("method" in message) || !("id" in message) || message.id === null) return;
    if (message.method === "session/load" && this.orderedLoad) {
      this.orderedLoad.requestId = message.id;
    }
    if (message.method === "session/prompt") this.pendingWirePromptIds.add(message.id);
  }

  private observeWireMessage(message: unknown): void {
    if (typeof message !== "object" || message === null) return;
    const record = message as Record<string, unknown>;
    if (!("id" in record) && record.method === methods.client.session.update) {
      this.pendingSessionUpdate = {
        wireSeq: ++this.incomingWireSeq,
        rawParams: record.params,
      };
      return;
    }
    const load = this.orderedLoad;
    if (load?.requestId !== undefined && !("method" in record) && record.id === load.requestId) {
      load.responseSequence = ++this.incomingWireSeq;
      return;
    }
    if (
      !("method" in record) &&
      "id" in record &&
      record.id !== null &&
      this.pendingWirePromptIds.delete(record.id as string | number)
    ) {
      const active = this.foregroundTurn;
      if (active) {
        active.wireUnansweredPrompts = Math.max(0, active.wireUnansweredPrompts - 1);
        if (active.wireUnansweredPrompts === 0) {
          active.lastPromptResponseWireSeq = ++this.incomingWireSeq;
        }
      }
      return;
    }
  }

  private isPostWirePrompt(active: ForegroundTurn, wireSeq: number): boolean {
    return (
      active.wireUnansweredPrompts === 0 &&
      active.lastPromptResponseWireSeq !== null &&
      wireSeq > active.lastPromptResponseWireSeq
    );
  }

  private tracksSubagentLoadResponse(): boolean {
    return this.acpSubagentsEnabled && !this.options.options.acpOptions?.loadReplayQuietPeriodMs;
  }

  private shouldSkipSubagentUpdate(): boolean {
    return this.replayWindow === "skip" && this.subagents.isReplaying;
  }

  private sessionUpdate(notification: SessionNotification, wireSeq: number): void | Promise<void> {
    if (notification.sessionId !== this.nativeSessionId) return;
    if (this.replayWindow && !this.orderedLoad && isReplayHistoryUpdate(notification.update)) {
      this.lastLoadHistoryAt = performance.now();
    }
    if (
      !this.shouldSkipSubagentUpdate() &&
      this.handleSubagentCoordinatorUpdate(notification.sessionId, notification.update)
    ) {
      return;
    }
    if (this.replayWindow === "skip") {
      if (isSessionStateUpdate(notification.update)) {
        this.reduceStateUpdate(notification.update, wireSeq);
      }
      return;
    }
    if (this.acpSubagentsEnabled) {
      this.subagents.flushSession(this.nativeSessionId);
    }
    if (
      this.replayWindow === "replay" &&
      notification.update.sessionUpdate === "user_message_chunk"
    ) {
      this.reduceUserMessageChunk(notification.update);
      return;
    }
    return this.reduceUpdate(notification.update, wireSeq);
  }

  private handleSubagentCoordinatorUpdate(sessionId: string, update: SessionUpdate): boolean {
    if (!this.acpSubagentsEnabled) return false;
    if (
      update.sessionUpdate !== "subagent_update" &&
      update.sessionUpdate !== "session_message" &&
      update.sessionUpdate !== "session_message_chunk"
    ) {
      return false;
    }
    if (update.sessionUpdate === "subagent_update") {
      this.clearSessionFallbackChunks(sessionId);
      this.clearSessionFallbackChunks(update.sessionId);
    }
    this.subagents.receive(sessionId, update);
    return true;
  }

  private childSessionUpdate(notification: SessionNotification): void {
    const childSessionId = notification.sessionId;
    const update = notification.update;
    if (this.replayWindow && !this.orderedLoad && isReplayHistoryUpdate(update)) {
      this.lastLoadHistoryAt = performance.now();
    }
    if (this.shouldSkipSubagentUpdate()) return;
    if (this.handleSubagentCoordinatorUpdate(childSessionId, update)) return;
    this.subagents.flushSession(childSessionId);
    const child = this.childSessionState(childSessionId);
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "user_message_chunk"
    ) {
      this.reduceChildChunk(child, update);
      return;
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      this.reduceChildToolCall({ childSessionId, child, update });
      return;
    }
    if (update.sessionUpdate === "plan") {
      child.fallbackChunkIds.clear();
      this.emitSubagentEvent({
        type: "timeline.item",
        sessionId: child.routingSessionId,
        item: planUpdateToTodoItem(update),
      });
      return;
    }
    if (update.sessionUpdate === "compaction_update") {
      this.emitSubagentEvent({
        type: "timeline.item",
        sessionId: child.routingSessionId,
        item: compactionUpdateToTimelineItem(update),
      });
    }
    // Ignore child available_commands_update, config_option_update, current_mode_update,
    // usage_update, session_info_update, and notice so children never mutate parent state or cost.
  }

  private reduceChildChunk(
    child: ChildSessionState,
    update: Extract<
      SessionUpdate,
      { sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk" }
    >,
  ): void {
    const kind = update.sessionUpdate;
    if (kind === "user_message_chunk") {
      child.fallbackChunkIds.delete("agent_message_chunk");
      child.fallbackChunkIds.delete("agent_thought_chunk");
      if (update._meta?.hideFromScrollback === true) return;
    } else {
      child.fallbackChunkIds.delete(
        kind === "agent_message_chunk" ? "agent_thought_chunk" : "agent_message_chunk",
      );
      child.fallbackChunkIds.delete("user_message_chunk");
    }
    const chunkText = contentBlockToText(update.content);
    if (chunkText.length === 0) return;
    const id = this.resolveChunkIdIn({
      fallbackChunkIds: child.fallbackChunkIds,
      kind,
      messageId: update.messageId,
    });
    const text = `${child.messages.get(id) ?? ""}${chunkText}`;
    child.messages.set(id, text);
    this.emitSubagentEvent({
      type: "timeline.item",
      sessionId: child.routingSessionId,
      item: chunkUpdateToTimelineItem({ kind, id, text, messageId: update.messageId }),
    });
  }

  private reduceChildToolCall(input: {
    childSessionId: string;
    child: ChildSessionState;
    update: Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;
  }): void {
    const { childSessionId, child, update } = input;
    if (update.status === "completed" || update.status === "failed") {
      this.dropToolPermission(childSessionId, update.toolCallId);
      child.canceledToolCallIds.delete(update.toolCallId);
    }
    if (update.sessionUpdate === "tool_call") {
      child.canceledToolCallIds.delete(update.toolCallId);
    }
    const tool = child.toolCalls.get(update.toolCallId);
    const { state, row, replacement } = this.advanceToolCall({
      update,
      sessionId: child.routingSessionId,
      ownerNativeSessionId: childSessionId,
      tool,
    });
    child.toolCalls.set(state.presentation.id, state);
    if (!state.included) return;
    const snapshot = state.presentation;
    const isOpen = snapshot.status === "pending" || snapshot.status === "in_progress";
    if (replacement !== undefined) {
      child.openToolIds.delete(snapshot.id);
      if (row) {
        const item = child.canceledToolCallIds.has(row.callId)
          ? terminalToolItem(row, "canceled")
          : row;
        this.emitSubagentEvent({
          type: "timeline.item",
          sessionId: child.routingSessionId,
          item,
        });
      }
      if (replacement.length > 0) {
        child.fallbackChunkIds.clear();
        for (const item of replacement) {
          this.emitSubagentEvent({
            type: "timeline.item",
            sessionId: child.routingSessionId,
            item,
          });
        }
      }
      return;
    }
    const revealedAfterSuppression = tool?.included === true && !tool.publishedToolRow;
    if (update.sessionUpdate === "tool_call" || revealedAfterSuppression) {
      child.fallbackChunkIds.clear();
    }
    if (isOpen && !child.canceledToolCallIds.has(snapshot.id)) {
      child.openToolIds.add(snapshot.id);
    } else {
      child.openToolIds.delete(snapshot.id);
    }
    if (row) {
      const item = child.canceledToolCallIds.has(row.callId)
        ? terminalToolItem(row, "canceled")
        : row;
      this.emitSubagentEvent({
        type: "timeline.item",
        sessionId: child.routingSessionId,
        item,
      });
    }
  }

  private reduceUpdate(update: SessionUpdate, wireSeq: number): void | Promise<void> {
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "user_message_chunk"
    ) {
      if (update.sessionUpdate === "user_message_chunk") {
        this.fallbackChunkIds.clear();
        return;
      }
      // A chunk of one kind ends every other kind's open item, whatever its
      // content or id: reasoning, then text, then reasoning again are three items.
      this.fallbackChunkIds.delete(
        update.sessionUpdate === "agent_message_chunk"
          ? "agent_thought_chunk"
          : "agent_message_chunk",
      );
      this.fallbackChunkIds.delete("user_message_chunk");
      if (update.content.type !== "text") return;
      if (
        this.steerPendingPrompt &&
        this.foregroundTurn &&
        this.isPostWirePrompt(this.foregroundTurn, wireSeq)
      ) {
        this.startPostResponseMessage(this.foregroundTurn);
      }
      const id = this.resolveChunkId(update.sessionUpdate, update.messageId);
      const text = `${this.messages.get(id) ?? ""}${update.content.text}`;
      this.messages.set(id, text);
      this.recordLastAssistantMessage(
        update.sessionUpdate === "agent_message_chunk" ? text : undefined,
      );
      this.emit({
        type: "timeline.item",
        sessionId: this.options.boundarySessionId,
        item: chunkUpdateToTimelineItem({
          kind: update.sessionUpdate,
          id,
          text,
          messageId: update.messageId,
        }),
      });
      this.noteDeferredChunk(update.sessionUpdate, wireSeq);
      return;
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      return this.reduceToolCall(update, wireSeq);
    }
    if (update.sessionUpdate === "plan") {
      this.fallbackChunkIds.clear();
      this.recordLastAssistantMessage(undefined);
    }
    this.reduceStateUpdate(update, wireSeq);
  }

  // Historical user messages arrive only as replayed chunks; a live prompt
  // already echoes its own user message when it is admitted.
  private reduceUserMessageChunk(
    update: Extract<SessionUpdate, { sessionUpdate: "user_message_chunk" }>,
  ): void {
    // The agent wrote this prompt to wake itself: no row, but what follows is a new message.
    if (update._meta?.hideFromScrollback === true) {
      this.fallbackChunkIds.clear();
      return;
    }
    this.fallbackChunkIds.delete("agent_message_chunk");
    this.fallbackChunkIds.delete("agent_thought_chunk");
    if (update.content.type !== "text") return;
    const id = this.resolveChunkId("user_message_chunk", update.messageId);
    const text = `${this.messages.get(id) ?? ""}${update.content.text}`;
    this.messages.set(id, text);
    this.emit({
      type: "timeline.item",
      sessionId: this.options.boundarySessionId,
      item: chunkUpdateToTimelineItem({
        kind: "user_message_chunk",
        id,
        text,
        messageId: update.messageId,
      }),
    });
  }

  private resolveChunkId(kind: FallbackChunkKind, messageId: string | null | undefined): string {
    return this.resolveChunkIdIn({ fallbackChunkIds: this.fallbackChunkIds, kind, messageId });
  }

  private resolveChunkIdIn(input: {
    fallbackChunkIds: Map<FallbackChunkKind, string>;
    kind: FallbackChunkKind;
    messageId: string | null | undefined;
  }): string {
    const { fallbackChunkIds, kind, messageId } = input;
    if (messageId) {
      fallbackChunkIds.delete(kind);
      // Native IDs identify a message within its chunk kind. Timeline IDs must
      // also distinguish reasoning from replies and from generated fallback IDs.
      return JSON.stringify([kind, messageId]);
    }
    let id = fallbackChunkIds.get(kind);
    if (!id) {
      id = `${kind}:${++this.messageSequence}`;
      fallbackChunkIds.set(kind, id);
    }
    return id;
  }

  private clearSessionFallbackChunks(nativeSessionId: string): void {
    if (nativeSessionId === this.nativeSessionId) {
      this.fallbackChunkIds.clear();
      return;
    }
    this.childSessions.get(nativeSessionId)?.fallbackChunkIds.clear();
  }

  private reduceStateUpdate(update: SessionUpdate, wireSeq: number): void {
    if (update.sessionUpdate === "plan") {
      this.emit({
        type: "timeline.item",
        sessionId: this.options.boundarySessionId,
        item: planUpdateToTodoItem(update),
      });
      return;
    }
    if (update.sessionUpdate === "available_commands_update") {
      const context = { sessionId: this.options.boundarySessionId };
      const commands = update.availableCommands.map((command) => {
        let entry: ProviderCommand = {
          name: command.name,
          description: command.description,
          argumentHint: command.input?.hint,
        };
        for (const transformer of this.transformers) {
          entry = transformer.command?.(entry, context) ?? entry;
        }
        return entry;
      });
      this.emit({ type: "session.commands", sessionId: this.options.boundarySessionId, commands });
      this.receivedInitialCommands = true;
      this.commandWaiter?.();
      return;
    }
    if (update.sessionUpdate === "current_mode_update") {
      const option = modeOption(this.configOptions);
      if (option?.type === "select") {
        this.configOptions = this.configOptions.map((candidate) =>
          candidate === option ? { ...option, currentValue: update.currentModeId } : candidate,
        );
      }
      if (this.modes) this.modes = { ...this.modes, currentModeId: update.currentModeId };
      this.emitConfig();
      return;
    }
    if (update.sessionUpdate === "config_option_update") {
      this.configOptions = update.configOptions;
      this.emitConfig();
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      this.publishUsage({
        contextWindowUsedTokens: update.used,
        contextWindowMaxTokens: update.size,
        totalCostUsd: update.cost?.currency === "USD" ? update.cost.amount : undefined,
      });
      this.noteDeferredUsageUpdate(wireSeq);
      return;
    }
    if (update.sessionUpdate === "compaction_update") {
      this.publishCompaction(compactionUpdateToTimelineItem(update));
    }
  }

  /** Publishes a compaction row, remembering a loading one so the turn's end can settle it. */
  private publishCompaction(item: Extract<ProviderTimelineItem, { type: "compaction" }>): void {
    if (item.status === "completed") this.pendingCompactions.delete(item.id);
    else this.pendingCompactions.add(item.id);
    this.emit({ type: "timeline.item", sessionId: this.options.boundarySessionId, item });
    // A pending compaction holds a deferred turn open, so each change re-checks it.
    if (this.foregroundTurn?.deferred) this.scheduleDeferredSettle();
  }

  private terminalizeTransientItems(
    state: "completed" | "failed" | "canceled",
    options?: { preserveQualifyingOpenTools?: boolean; suppressTrailingToolEcho?: boolean },
  ): void {
    const preserve = options?.preserveQualifyingOpenTools === true;
    for (const [id, tool] of this.toolCalls) {
      const snapshot = tool.presentation;
      if (!tool.included || !tool.publishedToolRow) continue;
      if (snapshot.status !== "pending" && snapshot.status !== "in_progress") continue;
      if (preserve && this.liveOpenToolIds.has(id) && this.toolKeepsTurnOpen(snapshot)) continue;
      this.liveOpenToolIds.delete(id);
      const completed: AcpToolCallSnapshot = {
        ...snapshot,
        status: state === "completed" ? "completed" : "failed",
      };
      const terminalItem = terminalToolItem(this.toolTimelineItem(snapshot, tool.images), state);
      this.toolCalls.set(id, {
        source: { ...tool.source, status: completed.status },
        presentation: completed,
        included: true,
        publishedToolRow: true,
        images: tool.images,
        imageContentDigest: tool.imageContentDigest,
        lastEmittedItem: terminalItem,
      });
      this.emit({
        type: "timeline.item",
        sessionId: this.options.boundarySessionId,
        item: terminalItem,
      });
    }
    for (const item of this.vendorToolCalls.values()) {
      this.emit({
        type: "timeline.item",
        sessionId: this.options.boundarySessionId,
        item: terminalToolItem(item, state),
      });
    }
    this.vendorToolCalls.clear();
    for (const id of this.pendingCompactions) {
      this.emit({
        type: "timeline.item",
        sessionId: this.options.boundarySessionId,
        item: { type: "compaction", id, status: "completed" },
      });
    }
    this.pendingCompactions.clear();
  }

  /** Merges an update into the call's earlier updates and runs it through the transformers. */
  private presentToolCall({
    update,
    sessionId,
    tool,
  }: {
    update: ToolCall | ToolCallUpdate;
    sessionId: string;
    tool: AcpToolCallPresentation | undefined;
  }): AcpToolCallPresentation & { context: AcpToolCallContext } {
    const source = mergeToolCallSnapshot(update, tool?.source, this.mcpServerNames);
    const context: AcpToolCallContext = {
      sessionId,
      mcpServerNames: this.mcpServerNames,
      previous: tool?.presentation,
      contentUpdated: update.content !== undefined,
    };
    let presentation: AcpToolCallSnapshot = source;
    for (const transformer of this.transformers)
      presentation = transformer.toolCall?.(presentation, context) ?? presentation;
    return { source, presentation, context };
  }

  private transformToolCallTimeline(
    snapshot: AcpToolCallSnapshot,
    context: AcpToolCallContext,
  ): AcpToolCallTimelineResult | undefined {
    for (const transformer of this.transformers) {
      const transformed = transformer.toolCallTimeline?.(snapshot, context);
      if (transformed !== undefined) return transformed;
    }
    return undefined;
  }

  /**
   * Applies an update to a call: its next state, the standard row to publish for it, and the items
   * a transformer put in that row's place. The one decision behind every session's tool rows.
   */
  private advanceToolCall({
    update,
    sessionId,
    ownerNativeSessionId,
    tool,
  }: {
    update: ToolCall | ToolCallUpdate;
    sessionId: string;
    ownerNativeSessionId?: string;
    tool: AcpToolCallState | undefined;
  }): {
    state: AcpToolCallState;
    row?: ToolCallTimelineItem;
    replacement?: readonly ProviderTimelineItem[];
  } {
    const { source, presentation, context } = this.presentToolCall({ update, sessionId, tool });
    if (
      this.acpSubagentsEnabled &&
      ownerNativeSessionId !== undefined &&
      update.toolCallId.length > 0 &&
      Array.isArray(source.content)
    ) {
      this.subagents.linkToolCall(ownerNativeSessionId, update.toolCallId, source.content);
    }
    const included = tool?.included ?? this.includesToolCall(presentation);
    const replacement = included
      ? this.transformToolCallTimeline(presentation, context)?.items
      : undefined;
    const rowTakesUpdate = included && replacement === undefined;
    const hadRow = tool?.publishedToolRow ?? false;
    const publishedToolRow = rowTakesUpdate || hadRow;
    const state = { source, presentation, included, publishedToolRow };
    // A replaced call keeps its row off the timeline, except to settle one already there.
    if (!rowTakesUpdate && !(hadRow && isSettled(presentation))) return { state, replacement };
    return { state, replacement, row: this.toolTimelineItem(presentation) };
  }

  private toolCallDetail(snapshot: AcpToolCallSnapshot): ProviderToolCallDetail {
    if (snapshot.detail !== undefined) return snapshot.detail;
    if (this.acpSubagentsEnabled && Array.isArray(snapshot.content)) {
      const subAgentDetail = resolveSubAgentToolCallDetail({
        content: snapshot.content,
        fallbackTitle: snapshot.title,
        lookupChild: (childSessionId) => this.subagents.getChild(childSessionId),
      });
      if (subAgentDetail) return subAgentDetail;
    }
    return standardToolCallDetail(snapshot);
  }

  private toolTimelineItem(
    snapshot: AcpToolCallSnapshot,
    images?: ToolCallImage[],
  ): ToolCallTimelineItem {
    return toolTimelineItem(snapshot, { detail: this.toolCallDetail(snapshot), images });
  }

  /** Another session's calls, presented as this session's are and remembered apart from them. */
  private toolCallPresenter(sessionId: string): AcpToolCallPresenter {
    const calls = new Map<string, AcpToolCallState>();
    return {
      present: (update) => {
        const parsed = rawToolCallUpdate.safeParse(update);
        if (!parsed.success) return undefined;
        const wire = parsed.data as ToolCall | ToolCallUpdate;
        const tool = calls.get(wire.toolCallId);
        const {
          state,
          row,
          replacement = [],
        } = this.advanceToolCall({
          update: wire,
          sessionId,
          tool,
        });
        calls.set(state.presentation.id, state);
        return { call: state.presentation, items: [...(row ? [row] : []), ...replacement] };
      },
    };
  }

  private reduceToolCall(
    update: Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
    wireSeq: number,
  ): void | Promise<void> {
    if (update.status === "completed" || update.status === "failed") {
      this.dropToolPermission(this.nativeSessionId, update.toolCallId);
    }
    if (
      update.sessionUpdate === "tool_call_update" &&
      this.canceledToolCallIds.has(update.toolCallId)
    ) {
      return;
    }
    if (update.sessionUpdate === "tool_call") {
      this.canceledToolCallIds.delete(update.toolCallId);
    }
    const tool = this.toolCalls.get(update.toolCallId);
    const current = tool?.presentation;
    const wasOpenQualifying =
      current !== undefined &&
      this.liveOpenToolIds.has(current.id) &&
      this.toolKeepsTurnOpen(current);
    const { state, row, replacement } = this.advanceToolCall({
      update,
      sessionId: this.options.boundarySessionId,
      ownerNativeSessionId: this.nativeSessionId,
      tool,
    });
    if (!state.included) {
      this.toolCalls.set(state.presentation.id, state);
      return;
    }
    const finalize = (
      images: ToolCallImage[] | undefined,
      imageContentDigest: string | null,
      unchangedImageContent: boolean,
    ) => {
      if (this.closing) return;
      const nextState: AcpToolCallState = {
        ...state,
        images,
        imageContentDigest,
        lastEmittedItem: tool?.lastEmittedItem,
      };
      if (replacement !== undefined) {
        const settledRow = row ? this.toolTimelineItem(state.presentation, images) : undefined;
        this.applyToolCallReplacement(
          nextState,
          settledRow,
          replacement,
          wasOpenQualifying,
          wireSeq,
        );
        return;
      }
      const revealedAfterSuppression = tool?.included === true && !tool.publishedToolRow;
      this.publishToolCallRow(
        update.sessionUpdate === "tool_call" || revealedAfterSuppression,
        nextState,
        wasOpenQualifying,
        wireSeq,
        unchangedImageContent,
      );
    };

    const extracted = extractAcpToolCallImages(state.presentation.content);
    const digest = digestExtractedAcpImages(extracted);
    const hadImages = (tool?.images?.length ?? 0) > 0;
    if (digest === null) {
      // Emit an explicit empty array when updated content clears previously saved images.
      finalize(hadImages ? [] : undefined, null, false);
      return;
    }
    if (tool && tool.imageContentDigest === digest) {
      finalize(tool.images, digest, true);
      return;
    }
    const attachments = this.options.attachments;
    if (!attachments) {
      finalize(hadImages ? [] : undefined, digest, false);
      return;
    }
    return saveExtractedAcpImages(extracted, attachments, (error) => {
      console.error(
        `[acp:${this.options.options.id}] failed to save tool call image: ${describeError(error)}`,
      );
    }).then((images) => {
      finalize(images ?? (hadImages ? [] : undefined), digest, false);
      return undefined;
    });
  }

  /** Publishes a standard tool_call timeline row and updates live open-tool tracking. */
  private publishToolCallRow(
    clearsFallbackChunks: boolean,
    state: AcpToolCallState,
    wasOpenQualifying: boolean,
    wireSeq: number,
    unchangedImageContent = false,
  ): void {
    const snapshot = state.presentation;
    const item = this.toolTimelineItem(snapshot, state.images);
    if (
      unchangedImageContent &&
      state.lastEmittedItem !== undefined &&
      isDeepStrictEqual(item, state.lastEmittedItem)
    ) {
      this.toolCalls.set(snapshot.id, state);
      return;
    }
    const nextState: AcpToolCallState = { ...state, lastEmittedItem: item };
    this.toolCalls.set(snapshot.id, nextState);
    if (clearsFallbackChunks) this.fallbackChunkIds.clear();
    this.recordLastAssistantMessage(undefined);
    this.replacedOpenToolIds.delete(snapshot.id);
    const isOpen = snapshot.status === "pending" || snapshot.status === "in_progress";
    if (this.replayWindow === null) {
      if (isOpen) this.liveOpenToolIds.add(snapshot.id);
      else this.liveOpenToolIds.delete(snapshot.id);
    }
    this.emit({
      type: "timeline.item",
      sessionId: this.options.boundarySessionId,
      item,
    });
    for (const observer of this.observers) {
      this.runObserverSync("onToolCall", () => observer.onToolCall?.(snapshot));
    }
    const isOpenQualifying =
      this.liveOpenToolIds.has(snapshot.id) && this.toolKeepsTurnOpen(snapshot);
    this.noteDeferredToolTransition(wasOpenQualifying, isOpenQualifying, isOpen, snapshot, wireSeq);
  }

  /** Publishes a replaced call's timeline items and keeps its row off the timeline. */
  private applyToolCallReplacement(
    state: AcpToolCallState,
    row: ToolCallTimelineItem | undefined,
    replacement: readonly ProviderTimelineItem[],
    wasOpenQualifying: boolean,
    wireSeq: number,
  ): void {
    const snapshot = state.presentation;
    this.toolCalls.set(snapshot.id, state);
    const isOpen = snapshot.status === "pending" || snapshot.status === "in_progress";
    this.liveOpenToolIds.delete(snapshot.id);
    if (this.replayWindow === null) {
      if (isOpen) this.replacedOpenToolIds.add(snapshot.id);
      else this.replacedOpenToolIds.delete(snapshot.id);
    }
    if (row) {
      this.emit({ type: "timeline.item", sessionId: this.options.boundarySessionId, item: row });
    }
    if (replacement.length > 0) {
      this.fallbackChunkIds.clear();
      this.recordLastAssistantMessage(undefined);
      for (const item of replacement) this.emitVendorTimelineItem(item);
    }
    this.noteDeferredToolTransition(wasOpenQualifying, false, false, snapshot, wireSeq);
  }

  private initializeObservers(
    input: Extract<ProviderInput, { type: "session.open" }>,
    isLoadedReplay: boolean,
  ): void {
    const sessionTree =
      this.sessionTree ??
      new ObserverSessionTree(input.sessionId, (reason) => {
        this.reportObserverDrop(reason);
      });
    this.sessionTree = sessionTree;
    const context: AcpSessionObserverContext = {
      sessionId: input.sessionId,
      nativeSessionId: this.nativeSessionId,
      cwd: input.config.cwd,
      launch: this.effectiveLaunch,
      wrap: input.config.wrap,
      history: isLoadedReplay ? "replay" : "skip",
      toolCallPresenter: (sessionId) => this.toolCallPresenter(sessionId),
      emit: (event) => this.emitObserverEvent(event, sessionTree),
    };
    for (const transformer of this.transformers) {
      this.runObserverSync("createSessionObserver", () => {
        const observer = transformer.createSessionObserver?.(context);
        if (observer) this.observers.push(observer);
      });
    }
  }

  private emitObserverEvent(
    event: AcpSessionObserverEvent,
    sessionTree: ObserverSessionTree,
  ): void {
    if (this.observersClosed) return;
    if (event.type === "session.opened") {
      if (event.sessionId === this.options.boundarySessionId) {
        throw new Error("ACP session observer cannot reopen the parent session");
      }
      if (event.restoration !== "parent" || !event.parentSessionId) {
        throw new Error(
          "ACP session observer session.opened requires parentSessionId and restoration: 'parent'",
        );
      }
    } else if (
      (event.type === "session.turn" || event.type === "session.closed") &&
      event.sessionId === this.options.boundarySessionId
    ) {
      throw new Error(`ACP session observer cannot emit ${event.type} for the parent session`);
    }
    for (const admitted of sessionTree.admit(event)) this.emit(admitted);
  }

  private closeObservers(): Promise<void> | undefined {
    if (this.closeObserversPromise) return this.closeObserversPromise;
    if (this.observers.length === 0) {
      this.observersClosed = true;
      return undefined;
    }
    const active = this.observers.splice(0);
    this.closeObserversPromise = (async () => {
      await this.runObserverAsync("onClose", active, (observer) => observer.onClose?.());
      this.observersClosed = true;
    })();
    return this.closeObserversPromise;
  }

  private runObserverSync(hook: string, action: () => void): void {
    try {
      action();
    } catch (error) {
      this.reportObserverError(hook, error);
    }
  }

  private async runObserverAsync(
    hook: string,
    observers: readonly AcpSessionObserver[],
    action: (observer: AcpSessionObserver) => Promise<void> | void,
  ): Promise<void> {
    const results = await Promise.allSettled(
      observers.map(async (observer) => {
        await action(observer);
      }),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        this.reportObserverError(hook, result.reason);
      }
    }
  }

  private reportObserverDrop(reason: string): void {
    console.error(`[acp:${this.options.options.id}] session observer event dropped: ${reason}`);
  }

  private reportObserverError(hook: string, error: unknown): void {
    console.error(
      `[acp:${this.options.options.id}] session observer ${hook} failed: ${describeError(error)}`,
    );
  }

  private includesToolCall(snapshot: AcpToolCallSnapshot): boolean {
    return this.options.options.acpOptions?.includeToolCall?.(snapshot) ?? true;
  }

  private releaseOrderedLoad(ready: boolean): void {
    const load = this.orderedLoad;
    this.orderedLoad = null;
    if (!load) return;
    const queued = load.pendingLive.splice(0);
    if (!ready) return;
    for (const run of queued) {
      void this.enqueueNotification(run);
    }
  }

  private enqueueObserverNotification({
    method,
    params,
    wireSeq,
    beforeNotify,
  }: EnqueueObserverNotificationInput): Promise<void> {
    if (!beforeNotify && !this.observerBacklog && this.observers.length === 0) {
      return Promise.resolve();
    }
    const run = (): void | Promise<void> => {
      const work = beforeNotify?.();
      if (work instanceof Promise) {
        return work.then(() => {
          this.notifyOrBacklogObserver(method, params);
          return undefined;
        });
      }
      this.notifyOrBacklogObserver(method, params);
      return undefined;
    };
    return this.enqueueInWireOrder(run, wireSeq);
  }

  /** Runs `operation` after everything the agent sent before it. */
  private enqueueInWireOrder(
    operation: () => void | Promise<void>,
    wireSeq?: number,
  ): Promise<void> {
    const load = this.orderedLoad;
    const isPostResponse =
      load?.responseSequence !== undefined &&
      (wireSeq === undefined || wireSeq > load.responseSequence);
    if (isPostResponse) {
      // Queue outside notificationLane so incoming requests during applyInitialConfig cannot deadlock.
      load.pendingLive.push(operation);
      return Promise.resolve();
    }
    const result = this.enqueueNotification(operation);
    if (load) load.historyLane = this.notificationLane;
    return result;
  }

  private enqueueSessionUpdate(notification: SessionNotification): Promise<void> {
    const pending = this.pendingSessionUpdate;
    this.pendingSessionUpdate = null;
    const wireSeq = pending?.wireSeq ?? ++this.incomingWireSeq;
    const rawParams = pending?.rawParams ?? notification;
    return this.enqueueObserverNotification({
      method: methods.client.session.update,
      params: rawParams,
      wireSeq,
      beforeNotify: () => {
        if (this.belongsToOtherSession(notification)) {
          if (this.acpSubagentsEnabled && this.subagents.isKnownSession(notification.sessionId)) {
            this.childSessionUpdate(notification);
            return;
          }
          this.dropForeignToolPermission(notification);
          return;
        }
        return this.sessionUpdate(notification, wireSeq);
      },
    });
  }

  private createSubagentSessions(): AcpSubagentSessions {
    return new AcpSubagentSessions({
      onWarning: (message) => {
        console.error(`[acp:${this.options.options.id}] ${message}`);
      },
      sink: {
        upsert: (patch) => this.emitSubagentUpsert(patch),
        row: (childSessionId, row) => this.emitSubagentRow(childSessionId, row),
        cancelPermissions: (childSessionId) => this.cancelSessionPermissions(childSessionId),
        cancelOpenToolCalls: (childSessionId) => this.cancelOpenChildToolCalls(childSessionId),
      },
    });
  }

  private childSessionState(nativeChildId: string): ChildSessionState {
    let state = this.childSessions.get(nativeChildId);
    if (!state) {
      state = {
        routingSessionId: subagentRoutingSessionId(this.options.boundarySessionId, nativeChildId),
        messages: new Map(),
        fallbackChunkIds: new Map(),
        toolCalls: new Map(),
        openToolIds: new Set(),
        canceledToolCallIds: new Set(),
      };
      this.childSessions.set(nativeChildId, state);
    }
    return state;
  }

  private emitSubagentUpsert(patch: AcpSubagentUpsertPatch): void {
    const child = this.childSessionState(patch.id);
    if (!this.openedSubagentIds.has(patch.id)) {
      this.openedSubagentIds.add(patch.id);
      const parentRoutingId =
        patch.parentSubagentId === null
          ? this.options.boundarySessionId
          : subagentRoutingSessionId(this.options.boundarySessionId, patch.parentSubagentId);
      const cwd = patch.cwd ?? this.subagents.getEffectiveCwd(patch.id) ?? this.rootCwd;
      this.emitSubagentEvent({
        type: "session.opened",
        sessionId: child.routingSessionId,
        subagentId: patch.id,
        parentSessionId: parentRoutingId,
        restoration: "parent",
        capabilities: ["session.subsession"],
        cwd,
        ...(patch.title != null ? { title: patch.title } : {}),
        ...(patch.description != null ? { description: patch.description } : {}),
        ...(patch.toolCallId != null && patch.toolCallId.length > 0
          ? { toolCallId: patch.toolCallId }
          : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.subtitle !== undefined ? { subtitle: patch.subtitle } : {}),
      });
      return;
    }
    this.emitSubagentEvent({
      type: "session.updated",
      sessionId: child.routingSessionId,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
      ...(patch.toolCallId !== undefined ? { toolCallId: patch.toolCallId } : {}),
      ...(patch.subtitle !== undefined ? { subtitle: patch.subtitle } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
    });
  }

  private emitSubagentRow(childSessionId: string | null, row: AcpSubagentRow): void {
    if (childSessionId === null) {
      const item = this.buildSubagentRowItem({
        messages: this.messages,
        fallbackChunkIds: this.fallbackChunkIds,
        row,
      });
      const event: SessionTreeEvent = {
        type: "timeline.item",
        sessionId: this.options.boundarySessionId,
        item,
      };
      if (!this.subagents.isReplaying && !this.readyEmitted) {
        this.emitSubagentEvent(event);
      } else {
        this.emit(event);
      }
      return;
    }
    const child = this.childSessionState(childSessionId);
    const item = this.buildSubagentRowItem({
      messages: child.messages,
      fallbackChunkIds: child.fallbackChunkIds,
      row,
    });
    this.emitSubagentEvent({ type: "timeline.item", sessionId: child.routingSessionId, item });
  }

  private buildSubagentRowItem(input: {
    messages: Map<string, string>;
    fallbackChunkIds: Map<FallbackChunkKind, string>;
    row: AcpSubagentRow;
  }): ProviderTimelineItem {
    const { messages, fallbackChunkIds, row } = input;
    if (row.type === "assistant_message") {
      const id = JSON.stringify(["session_message", row.messageId]);
      const text = `${messages.get(id) ?? ""}${row.text}`;
      messages.set(id, text);
      return { type: "assistant_message", id, messageId: row.messageId, text };
    }
    fallbackChunkIds.clear();
    return nonAssistantSubagentRowItem(`acp-subagent-row:${++this.messageSequence}`, row);
  }

  /** Releases the live work held back during open after `session.ready` is emitted. */
  markReady(): void {
    this.readyEmitted = true;
    this.openPendingAutonomousTurn();
    if (!this.sessionTree || this.pendingLiveSubagentEvents.length === 0) return;
    for (const event of this.pendingLiveSubagentEvents.splice(0)) {
      for (const admitted of this.sessionTree.admit(event)) {
        this.emit(admitted);
      }
    }
  }

  private emitSubagentEvent(event: SessionTreeEvent): void {
    if (!this.subagents.isReplaying && !this.readyEmitted) {
      // Live child updates arriving during session/resume or right after session/load must stay
      // strictly after session.ready so the host never misclassifies them as replayed history.
      this.pendingLiveSubagentEvents.push(event);
      return;
    }
    if (!this.sessionTree) {
      // Child replay arrives before root session.opened; hold until root opens so the
      // plugin host validates parentSessionId against the root's negotiated capabilities.
      this.pendingReplaySubagentEvents.push(event);
      return;
    }
    for (const admitted of this.sessionTree.admit(event)) {
      this.emit(admitted);
    }
  }

  private flushPendingReplaySubagentEvents(): void {
    if (!this.sessionTree || this.pendingReplaySubagentEvents.length === 0) return;
    for (const event of this.pendingReplaySubagentEvents.splice(0)) {
      for (const admitted of this.sessionTree.admit(event)) {
        this.emit(admitted);
      }
    }
  }

  private cancelSessionPermissions(ownerSessionId: string): void {
    for (const [permissionId, pending] of this.permissions) {
      if (pending.ownerSessionId !== ownerSessionId) continue;
      this.closePermission(permissionId, () => pending.cancel());
    }
  }

  private cancelOpenChildToolCalls(childSessionId: string): void {
    const child = this.childSessions.get(childSessionId);
    if (!child) return;
    for (const toolCallId of child.openToolIds) {
      child.openToolIds.delete(toolCallId);
      if (child.canceledToolCallIds.has(toolCallId)) continue;
      child.canceledToolCallIds.add(toolCallId);
      const tool = child.toolCalls.get(toolCallId);
      if (!tool || !tool.included || !tool.publishedToolRow) continue;
      const row = this.toolTimelineItem(tool.presentation);
      if (row.status !== "running") continue;
      this.emitSubagentEvent({
        type: "timeline.item",
        sessionId: child.routingSessionId,
        item: terminalToolItem(row, "canceled"),
      });
    }
  }

  private disconnectSubagents(): void {
    if (!this.acpSubagentsEnabled) return;
    this.subagents.disconnect();
  }

  private notifyOrBacklogObserver(method: string, params: unknown): void {
    if (this.observerBacklog) this.observerBacklog.push({ method, params });
    else if (this.observers.length > 0) this.notifyObservers(method, params);
  }

  /**
   * Forwards every notification in wire order to observers via the single ordering point, and
   * non-standard methods on this session to the vendor notification transforms.
   */
  private receiveNotification(method: string, params: unknown): void {
    void this.enqueueObserverNotification({ method, params });
    this.routeNotification(method, params);
  }

  private routeNotification(method: string, params: unknown): void {
    // Subagents and other native sessions share the connection; only observers see them.
    if (this.belongsToOtherSession(params)) return;
    if (CLIENT_NOTIFICATION_METHODS.has(method)) return;
    if (!this.nativeSessionId && namedSessionId(params)) {
      this.unroutedNotifications.push({ method, params });
      return;
    }
    try {
      this.vendorNotification(method, params);
    } catch (error) {
      console.error("Error handling ACP vendor notification", error);
    }
  }

  private belongsToOtherSession(params: unknown): boolean {
    if (!this.nativeSessionId) return false;
    const sessionId = namedSessionId(params);
    return sessionId !== null && sessionId !== this.nativeSessionId;
  }

  private notifyObservers(method: string, params: unknown): void {
    for (const observer of this.observers) {
      this.runObserverSync("onNotification", () =>
        observer.onNotification?.({ method, params: jsonValue(params ?? null) }),
      );
    }
  }

  /**
   * Transforms run as the notification arrives, so a configuration change they report still lands
   * in the open configuration transaction. Everything else waits its turn behind earlier updates.
   */
  private vendorNotification(method: string, params: unknown): void {
    const notification = { method, params: jsonValue(params) };
    const context = { sessionId: this.options.boundarySessionId };
    const wireSeq = ++this.incomingWireSeq;
    for (const transformer of this.transformers) {
      const transformed = transformer.notification?.(notification, context);
      if (!transformed) continue;
      const updates = Array.isArray(transformed) ? transformed : [transformed];
      for (const update of updates) {
        if (update.type === "config") this.emitVendorUpdate(update);
        else void this.enqueueInWireOrder(() => this.publishVendorUpdate(update, wireSeq), wireSeq);
      }
    }
  }

  private publishVendorUpdate(update: AcpVendorUpdate, wireSeq: number): void {
    try {
      this.emitVendorUpdate(update, wireSeq);
      // Like `usage_update`, this can end a follow-up reply.
      if (update.type === "usage") this.noteDeferredUsageUpdate(wireSeq);
    } catch (error) {
      console.error("Error handling ACP vendor notification", error);
    }
  }

  private emitVendorUpdate(update: AcpVendorUpdate, wireSeq = this.incomingWireSeq): void {
    if (update.type === "session_state") {
      this.applySessionState(update, wireSeq);
    } else if (update.type === "usage") {
      this.publishUsage(update.usage, update.turnId);
    } else if (update.type === "metrics") {
      this.emit({
        type: "session.metrics",
        sessionId: this.options.boundarySessionId,
        metrics: [...update.metrics],
      });
    } else if (update.type === "commands") {
      this.emit({
        type: "session.commands",
        sessionId: this.options.boundarySessionId,
        commands: [...update.commands],
      });
    } else if (update.type === "config") {
      if (this.configTransaction) this.stagedTransformerConfig = update.config;
      else this.emitConfigSnapshot(update.config);
    } else if (update.type === "timeline") {
      this.emitVendorTimelineItem(update.item);
    } else {
      this.emit({
        type: "session.notice",
        sessionId: this.options.boundarySessionId,
        notice: update.notice,
      });
    }
  }

  private emitVendorTimelineItem(item: ProviderTimelineItem): void {
    if (item.type === "compaction") {
      this.publishCompaction(item);
      return;
    }
    if (item.type === "tool_call") {
      if (item.status === "running") this.vendorToolCalls.set(item.id, item);
      else this.vendorToolCalls.delete(item.id);
    }
    this.emit({
      type: "timeline.item",
      sessionId: this.options.boundarySessionId,
      item,
    });
  }

  private call<Value>(operation: Promise<Value>, signal?: AbortSignal): Promise<Value> {
    if (this.connection.signal.aborted) {
      operation.catch(() => undefined);
      return Promise.reject(this.transportClosedError("ACP transport is closed"));
    }
    const closed = this.connection.closed.then(() => {
      throw this.transportClosedError("ACP transport closed unexpectedly");
    });
    const pending = Promise.race([operation, closed]);
    return signal ? withAbortSignal(pending, signal) : pending;
  }

  private transportClosedError(fallback: string): Error {
    if (this.streamFailure) return this.streamFailure;
    const reason = this.connection.signal.reason;
    return reason instanceof ProviderStreamLimitError ? reason : new Error(fallback);
  }

  private handleStreamLimit(error: ProviderStreamLimitError): void {
    this.streamFailure ??= error;
    this.handleUnexpectedExit(error.message, { allowIdleReopen: false });
    void this.closeQuietly();
  }

  private async closeQuietly(): Promise<void> {
    try {
      await this.close();
    } catch {
      // Best-effort cleanup after stream limit rejection.
    }
  }

  private enqueueNotification(operation: () => void | Promise<void>): Promise<void> {
    const result = this.notificationLane.then(operation);
    this.notificationLane = result.catch(() => undefined);
    return result;
  }

  private handleUnexpectedExit(message: string, options?: { allowIdleReopen?: boolean }): void {
    if (this.closing || this.processFailed) return;
    this.processFailed = true;
    this.processFailureMessage = message;
    if (this.observers.length > 0) void this.closeObservers();
    const wasIdle = !this.hadWorkAtTransportClose && !this.hasPendingWork();
    // A clean close lets the host reopen the session on the next prompt.
    if (
      options?.allowIdleReopen !== false &&
      this.canReopen &&
      wasIdle &&
      this.options.onRetired?.()
    ) {
      return;
    }
    this.settlePendingWork(message);
    if (!this.nativeSessionId) return;
    this.emit({
      type: "session.runtime_failed",
      sessionId: this.options.boundarySessionId,
      error: { message },
    });
  }

  private hasPendingWork(): boolean {
    return (
      this.activeTurn !== null ||
      this.backgroundActive ||
      this.configTransaction ||
      this.permissions.size > 0 ||
      this.subagents.hasActiveChildren()
    );
  }

  /**
   * Whether stopping the agent process now would cut off none of its work. Open tools count only
   * when they hold turns open: the others, such as daemons, outlive turns by design.
   */
  canStopRuntime(): boolean {
    const isStopping = this.activeInterrupt !== null || this.activeRetirement !== null;
    const hasUnfinishedRows = this.pendingCompactions.size > 0 || this.vendorToolCalls.size > 0;
    const hasWorkInFlight = this.hasPendingWork() || this.hasQualifyingOpenTools();
    return !(isStopping || hasUnfinishedRows || hasWorkInFlight);
  }

  private cancelPendingPermissions(): boolean {
    if (this.permissions.size === 0) return false;
    const entries = [...this.permissions.entries()];
    this.permissions.clear();
    for (const [permissionId, permission] of entries) {
      permission.cleanup?.();
      permission.cancel();
      this.emit({
        type: "session.permission_resolved",
        sessionId: this.options.boundarySessionId,
        permissionId,
      });
    }
    return true;
  }

  private settlePendingWork(failureMessage?: string): void {
    this.pendingWirePromptIds.clear();
    this.disconnectSubagents();
    this.cancelPendingPermissions();
    this.backgroundActive = false;
    this.autonomousTurnPending = false;
    const active = this.activeTurn;
    active?.steerAbort.abort(new Error(failureMessage ?? "ACP session closed"));
    if (active?.kind === "autonomous") {
      // A deliberate close ends the turn with the session, so only a failure is reported.
      if (failureMessage) this.finishTurn(active.turnId, "failed", { message: failureMessage });
      this.releaseAutonomousTurn(active);
    } else if (active) {
      if (failureMessage && this.steerPendingPrompt) this.rejectUnsentSteers(active);
      this.finishDeferredTurn(
        active,
        failureMessage ? { type: "fail", error: { message: failureMessage } } : { type: "cancel" },
      );
    }
    this.commandWaiter?.();
    this.commandWaiter = null;
  }

  private finishTurn(
    turnId: string,
    state: "completed" | "failed" | "canceled",
    error?: ProviderError,
    options?: { preserveQualifyingOpenTools?: boolean; suppressTrailingToolEcho?: boolean },
  ): void {
    if (this.acpSubagentsEnabled && this.nativeSessionId) {
      this.subagents.flushSession(this.nativeSessionId);
    }
    if (this.activeTurn?.turnId === turnId) {
      this.activeTurn.steerAbort.abort(new Error("Turn ended"));
    }
    this.fallbackChunkIds.clear();
    if (options?.suppressTrailingToolEcho) this.markOpenToolsCanceled();
    this.replacedOpenToolIds.clear();
    this.terminalizeTransientItems(state, options);
    this.finishTurnPermissions(turnId);
    const outcome =
      state === "failed"
        ? { turnId, state, error: error ?? { message: "ACP turn failed" } }
        : { turnId, state };
    for (const observer of this.observers) {
      this.runObserverSync("onTurnEnd", () => observer.onTurnEnd?.(outcome));
    }
    if (state === "failed") {
      this.emit({
        type: "session.turn",
        sessionId: this.options.boundarySessionId,
        turnId,
        state,
        error: error ?? { message: "ACP turn failed" },
      });
      return;
    }
    this.emit({
      type: "session.turn",
      sessionId: this.options.boundarySessionId,
      turnId,
      state,
    });
  }

  private acceptPrompt(input: ProviderPrompt, turnId: string): ContentBlock[] {
    if (this.acpSubagentsEnabled && this.nativeSessionId) {
      this.subagents.flushSession(this.nativeSessionId);
    }
    const prompt = toAcpPrompt(input);
    const { clientMessageId } = input;
    this.replayWindow = null;
    this.fallbackChunkIds.clear();
    this.emit({
      type: "timeline.item",
      sessionId: this.options.boundarySessionId,
      item: {
        type: "user_message",
        id: clientMessageId,
        text: prompt
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n"),
        clientMessageId,
      },
    });
    this.emit({
      type: "session.prompt_result",
      sessionId: this.options.boundarySessionId,
      clientMessageId,
      result: { type: input.delivery === "steer" ? "steer" : "turn", turnId },
    });
    return prompt;
  }

  /** The running turn when a prompt opened it, for the state only a prompt's response settles. */
  private get foregroundTurn(): ForegroundTurn | null {
    return this.activeTurn?.kind === "foreground" ? this.activeTurn : null;
  }

  private get steerPendingPrompt(): boolean {
    return this.options.options.acpOptions?.deferTurnOnRunningTools?.steerPendingPrompt === true;
  }

  private async steer(input: ProviderPrompt): Promise<void> {
    const running = this.steerableTurn();
    const transformers = this.transformers.filter((transformer) => transformer.steer !== undefined);
    if (running && transformers.length > 0) {
      const stops = this.stopCount;
      const { signal } = running.steerAbort;
      // An agent waiting on a permission may not accept a follow-up until it is answered.
      if (input.clearPendingPermissions) this.finishTurnPermissions(running.turnId);
      const context: AcpSteerContext = {
        sessionId: this.options.boundarySessionId,
        nativeSessionId: this.nativeSessionId,
        request: (method, params) => this.extRequest(method, params, signal),
        emit: (update) => {
          if (!signal.aborted) this.emitVendorUpdate(update);
        },
        agentMetadata: this.agentMetadata(),
      };
      for (const transformer of transformers) {
        if (!this.canSteerTurn(running, stops)) break;
        let outcome: "steered" | "pass" | void;
        try {
          outcome = await withAbortSignal(
            Promise.resolve().then(() => transformer.steer?.(input, context)),
            signal,
          );
        } catch (error) {
          if (signal.aborted) break;
          throw error;
        }
        if (!this.canSteerTurn(running, stops)) break;
        if (outcome === "steered") {
          this.acceptPrompt(input, running.turnId);
          return;
        }
      }
    }
    if (this.isShuttingDown()) return;
    this.steerWithPrompt(input);
  }

  private canSteerTurn(active: ActiveTurn, stops: number): boolean {
    if (this.isShuttingDown()) return false;
    if (this.activeTurn !== active || this.stopCount !== stops) return false;
    if (active.cancelling) return false;
    return active.kind === "autonomous" || active.outcome === null;
  }

  private steerableTurn(): ActiveTurn | null {
    const active = this.activeTurn;
    return active && this.canSteerTurn(active, this.stopCount) ? active : null;
  }

  /** Steers with a second `session/prompt`, which `deferTurnOnRunningTools` allows. */
  private steerWithPrompt(input: ProviderPrompt): void {
    const active = this.steerableTurn();
    if (
      active?.kind !== "foreground" ||
      this.connection.signal.aborted ||
      !this.options.options.acpOptions?.deferTurnOnRunningTools ||
      (!active.deferred && (!this.steerPendingPrompt || active.wirePromptsInFlight === 0))
    ) {
      this.emit({
        type: "session.prompt_result",
        sessionId: this.options.boundarySessionId,
        clientMessageId: input.clientMessageId,
        result: {
          type: "failed",
          error: {
            message: this.options.options.acpOptions?.deferTurnOnRunningTools
              ? "ACP session can only steer while waiting on deferred background tools"
              : "ACP agent did not accept the follow-up into the running turn",
          },
        },
      });
      return;
    }
    if (input.clearPendingPermissions) this.finishTurnPermissions(active.turnId);
    const prompt = this.acceptPrompt(input, active.turnId);
    active.waitingSteers.push({ prompt, clientMessageId: input.clientMessageId });
    this.dispatchSteers(active);
  }

  private rejectUnsentSteers(active: ForegroundTurn): void {
    for (const { clientMessageId } of active.waitingSteers.splice(0)) {
      this.emitSteerFailure(clientMessageId, "The turn ended before this follow-up was sent.");
    }
  }

  private dispatchSteers(active: ForegroundTurn): void {
    if (active.cancelling || this.closing || this.processFailed) return;
    if (active.outcome) return this.rejectUnsentSteers(active);
    // A reply already read from the wire may cancel the turn while its updates drain.
    if (active.wirePromptsInFlight > active.unansweredPrompts) return;
    // agy hands off by answering the older request. Sending several new prompts
    // together can reorder them in its history, even though the SDK writes in order.
    const limit = this.steerPendingPrompt ? 2 : 1;
    while (active.wirePromptsInFlight < limit) {
      const next = active.waitingSteers.shift();
      if (!next) return;
      void this.sendPrompt(active, next.prompt, next.clientMessageId);
    }
  }

  private async sendPrompt(
    active: ForegroundTurn,
    prompt: ContentBlock[],
    steerId?: string,
  ): Promise<void> {
    const sequence = steerId === undefined ? 0 : ++active.steerSequence;
    active.wirePromptsInFlight += 1;
    active.unansweredPrompts += 1;
    active.wireUnansweredPrompts += 1;
    active.lastPromptResponseWireSeq = null;
    active.postResponseMessageSeq = null;
    active.lastAssistantMessage = undefined;
    if (active.replyState === "settled_with_open_tools") active.replyState = "idle";
    this.fallbackChunkIds.clear();
    this.scheduleDeferredSettle();
    try {
      const response = await this.call(
        this.connection.agent.request(methods.agent.session.prompt, {
          sessionId: this.nativeSessionId,
          prompt,
        }),
      ).finally(async () => {
        active.unansweredPrompts -= 1;
        await this.drainNotifications();
      });
      if (active.retired || this.closing) return;
      const usage = readPromptUsage(response);
      if (usage) this.recordTurnUsage(active.turnId, usage);
      this.recordPromptReply(active, steerId, sequence, response);
    } catch (error) {
      if (active.retired || this.closing) return;
      if (steerId !== undefined && !this.processFailed && !this.connection.signal.aborted) {
        this.emitSteerFailure(steerId, describeError(error));
      } else {
        active.outcome = mergeTurnOutcome(active.outcome, {
          type: "fail",
          error: toProviderError(error),
        });
        active.steerAbort.abort(new Error("Turn failed"));
      }
    } finally {
      this.releasePrompt(active);
    }
  }

  private recordPromptReply(
    active: ForegroundTurn,
    steerId: string | undefined,
    sequence: number,
    response: Pick<PromptResponse, "stopReason" | "_meta">,
  ): void {
    const outcome = this.promptOutcome(active, response);
    // Overlapping steers can answer in reverse order. A newer end_turn supersedes
    // an older token limit, but a rejected RPC never took over the running tool.
    // Cancellation and failures still apply to the entire turn.
    if (
      steerId !== undefined &&
      this.steerPendingPrompt &&
      (!outcome || outcome.type === "complete")
    ) {
      if (!active.latestSteerReply || sequence > active.latestSteerReply.sequence) {
        active.latestSteerReply = { sequence, outcome };
      }
      return;
    }
    if (!outcome) return;
    if (steerId !== undefined && active.waitingSteers.length > 0) {
      if (outcome.type === "complete") return;
      if (outcome.type === "fail" && !this.steerPendingPrompt) {
        this.emitSteerFailure(steerId, outcome.error.message);
        return;
      }
    }
    active.outcome = mergeTurnOutcome(active.outcome, outcome);
    active.steerAbort.abort(new Error("Turn ended"));
  }

  private releasePrompt(active: ForegroundTurn): void {
    active.wirePromptsInFlight -= 1;
    this.dispatchSteers(active);
    if (active.wirePromptsInFlight > 0) return;
    active.wireUnansweredPrompts = 0;
    active.lastPromptResponseWireSeq ??= this.incomingWireSeq;
    const latest = active.latestSteerReply;
    active.latestSteerReply = null;
    if (latest?.outcome) active.outcome = mergeTurnOutcome(active.outcome, latest.outcome);
    // Keep a later background reply separate from an unlabelled steer response.
    if (latest && active.deferred && active.replyState === "idle") {
      this.startPostResponseMessage(active);
    }
    if (!active.deferred) active.onDrained?.();
    else if (active.outcome) this.finishDeferredTurn(active, active.outcome);
    else this.scheduleDeferredSettle();
  }

  // Text that follows a prompt response is a new message. Several phases reach that
  // boundary; only the first resets, so a message already streaming past it stays whole.
  private startPostResponseMessage(active: ForegroundTurn): void {
    if (active.postResponseMessageSeq === active.lastPromptResponseWireSeq) return;
    this.fallbackChunkIds.clear();
    active.postResponseMessageSeq = active.lastPromptResponseWireSeq;
  }

  private async runTurn(active: ForegroundTurn, prompt: ContentBlock[]): Promise<void> {
    await new Promise<void>((resolve) => {
      active.onDrained = resolve;
      void this.sendPrompt(active, prompt);
    });
    if (active.retired || this.closing) return;
    let outcome = active.outcome;
    const deferred = !outcome && this.shouldDeferTurn(active);
    if (deferred) {
      this.startPostResponseMessage(active);
      outcome = await new Promise<DeferredTurnOutcome>((resolve) => {
        active.deferred = { timer: null, resolve };
        this.scheduleDeferredSettle();
      });
      if (this.closing || this.activeRetirement) return;
    }
    if (outcome?.type === "fail") {
      this.finishTurn(active.turnId, "failed", outcome.error);
      return;
    }
    this.finishTurn(
      active.turnId,
      outcome?.type === "cancel" ? "canceled" : "completed",
      undefined,
      {
        preserveQualifyingOpenTools: outcome?.type === "complete" && !outcome.terminalizeTools,
        suppressTrailingToolEcho:
          outcome?.type === "cancel" && (deferred || this.steerPendingPrompt),
      },
    );
  }

  private toolKeepsTurnOpen(snapshot: AcpToolCallSnapshot): boolean {
    const defer = this.options.options.acpOptions?.deferTurnOnRunningTools;
    if (!defer) return false;
    return defer.keepsTurnOpen ? defer.keepsTurnOpen(snapshot) : true;
  }

  private hasQualifyingOpenTools(): boolean {
    for (const id of this.liveOpenToolIds) {
      const snapshot = this.toolCalls.get(id)?.presentation;
      if (snapshot && this.toolKeepsTurnOpen(snapshot)) return true;
    }
    return false;
  }

  private hasDeferredBlockers(): boolean {
    return (
      (this.foregroundTurn?.wirePromptsInFlight ?? 0) > 0 ||
      this.hasQualifyingOpenTools() ||
      this.hasActiveTurnPermissions() ||
      this.pendingCompactions.size > 0
    );
  }

  private shouldDeferTurn(active: ForegroundTurn): boolean {
    if (!this.options.options.acpOptions?.deferTurnOnRunningTools) return false;
    if (active.cancelling || this.closing || this.processFailed) return false;
    return this.hasQualifyingOpenTools() || active.crossedEndTurn;
  }

  private finishDeferredTurn(active: ForegroundTurn, outcome: DeferredTurnOutcome): void {
    const deferred = active.deferred;
    if (!deferred) return;
    if (deferred.timer) clearTimeout(deferred.timer);
    active.deferred = null;
    active.outcome = outcome;
    active.steerAbort.abort(new Error("Turn ended"));
    deferred.resolve(outcome);
  }

  private noteDeferredToolTransition(
    wasOpenQualifying: boolean,
    isOpenQualifying: boolean,
    isOpen: boolean,
    snapshot: AcpToolCallSnapshot,
    wireSeq: number,
  ): void {
    const active = this.foregroundTurn;
    if (!active || wasOpenQualifying === isOpenQualifying) return;
    if (!active.deferred && !this.isPostWirePrompt(active, wireSeq)) return;
    if (!active.deferred && wasOpenQualifying && !isOpen && this.toolKeepsTurnOpen(snapshot)) {
      active.crossedEndTurn = true;
    }
    if (
      isOpenQualifying ||
      (!isOpen &&
        this.toolKeepsTurnOpen(snapshot) &&
        active.replyState === "settled_with_open_tools")
    ) {
      active.replyState = "idle";
    }
    if (active.deferred) this.scheduleDeferredSettle();
  }

  private noteDeferredChunk(
    kind: "agent_message_chunk" | "agent_thought_chunk",
    wireSeq: number,
  ): void {
    const active = this.foregroundTurn;
    if (!active || !this.isPostWirePrompt(active, wireSeq)) return;
    if (kind === "agent_message_chunk") active.replyState = "open";
    else if (active.replyState !== "open") active.replyState = "idle";
    if (active.deferred) this.scheduleDeferredSettle();
  }

  private noteDeferredUsageUpdate(wireSeq: number): void {
    const active = this.foregroundTurn;
    if (!active || !this.isPostWirePrompt(active, wireSeq) || active.replyState !== "open") return;
    active.replyState = this.hasQualifyingOpenTools() ? "settled_with_open_tools" : "settled";
    if (active.deferred) this.scheduleDeferredSettle();
  }

  private scheduleDeferredSettle(): void {
    const active = this.foregroundTurn;
    const deferred = active?.deferred;
    const config = this.options.options.acpOptions?.deferTurnOnRunningTools;
    if (!active || !deferred || !config || active.cancelling) return;
    if (deferred.timer) {
      clearTimeout(deferred.timer);
      deferred.timer = null;
    }
    if (this.hasDeferredBlockers()) return;
    const settled =
      active.replyState === "settled" || active.replyState === "settled_with_open_tools";
    const delayMs = settled
      ? (config.settleDelayMs ?? DEFAULT_DEFERRED_SETTLE_DELAY_MS)
      : (config.quietLimitMs ?? DEFAULT_DEFERRED_QUIET_LIMIT_MS);
    deferred.timer = setTimeout(() => {
      deferred.timer = null;
      void this.trySettleDeferredTurn(active, deferred);
    }, delayMs);
  }

  private async trySettleDeferredTurn(
    active: ForegroundTurn,
    deferred: DeferredTurnState,
  ): Promise<void> {
    await this.drainNotifications();
    if (
      this.closing ||
      this.processFailed ||
      active.cancelling ||
      active.deferred !== deferred ||
      deferred.timer !== null ||
      this.hasDeferredBlockers()
    ) {
      return;
    }
    const turnFailure = this.evaluateTurnEnd(active, "end_turn");
    if (turnFailure) {
      this.finishDeferredTurn(active, { type: "fail", error: turnFailure.error });
      return;
    }
    this.finishDeferredTurn(active, { type: "complete", terminalizeTools: true });
  }

  private recordTurnUsage(turnId: string, usage: AcpPromptUsage): void {
    this.publishUsage(
      {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedReadTokens ?? undefined,
      },
      turnId,
    );
  }

  private publishUsage(usage: ProviderUsage, turnId?: string): void {
    this.lastUsage = { ...this.lastUsage, ...usage };
    this.emit({
      type: "session.usage",
      sessionId: this.options.boundarySessionId,
      ...(turnId === undefined ? {} : { turnId }),
      usage: this.lastUsage,
    });
  }

  private recordLastAssistantMessage(message: string | undefined): void {
    if (this.replayWindow !== null || !this.foregroundTurn) return;
    this.foregroundTurn.lastAssistantMessage = message;
  }

  private emitSteerFailure(clientMessageId: string, description: string): void {
    this.emit({
      type: "session.notice",
      sessionId: this.options.boundarySessionId,
      notice: {
        id: `acp:steer-error:${clientMessageId}`,
        severity: "error",
        title: "Follow-up prompt failed",
        description,
      },
    });
  }

  private promptOutcome(
    active: ForegroundTurn,
    { stopReason, _meta }: Pick<PromptResponse, "stopReason" | "_meta">,
  ): DeferredTurnOutcome | null {
    // Explicit Stop is final, whatever the agent replies. Prompt replacement and agent-initiated
    // cancellations still run turnEnd so error replies are not hidden.
    if (!active.explicitStop) {
      const resultMeta = _meta == null ? undefined : jsonValue(_meta);
      const failure = this.evaluateTurnEnd(active, stopReason, resultMeta);
      if (failure) return { type: "fail", error: failure.error };
    }
    if (stopReason === "cancelled") return { type: "cancel" };
    if (stopReason === "end_turn") return null;
    return { type: "complete", terminalizeTools: true };
  }

  private evaluateTurnEnd(
    active: ForegroundTurn,
    stopReason: string,
    resultMeta?: JsonValue,
  ): { state: "failed"; error: ProviderError } | null {
    const context: AcpTurnEndContext = {
      sessionId: this.options.boundarySessionId,
      stopReason,
      lastAssistantMessage: active.lastAssistantMessage,
      ...(resultMeta === undefined ? {} : { resultMeta }),
      emit: (update) =>
        this.emitVendorUpdate(
          update.type === "usage" ? { turnId: active.turnId, ...update } : update,
        ),
    };
    for (const transformer of this.transformers) {
      const outcome = transformer.turnEnd?.(context);
      if (outcome?.state === "failed") return outcome;
    }
    return null;
  }

  private waitForInitialCommands(): Promise<void> {
    if (this.receivedInitialCommands) return Promise.resolve();
    const timeoutMs = this.options.options.acpOptions?.initialCommandsTimeoutMs ?? 1_000;
    const commands = new Promise<void>((resolve) => {
      this.commandWaiter = resolve;
    });
    return withTimeout(commands, timeoutMs, "ACP agent did not publish initial commands")
      .catch(() => undefined)
      .finally(() => {
        this.commandWaiter = null;
      });
  }

  private notePartialWireRead(): void {
    if (this.replayWindow && !this.orderedLoad) this.lastPartialWireAt = performance.now();
  }

  // An agent that streams history after its session/load response sends no end marker,
  // so the history ends once a quiet period passes without a history update.
  private async waitForLoadReplay(
    quietPeriod: number,
    isConnectionClosed: () => boolean,
  ): Promise<void> {
    const start = performance.now();
    while (!this.closing && !this.processFailed && !isConnectionClosed()) {
      const lastActivityAt = Math.max(start, this.lastLoadHistoryAt, this.lastPartialWireAt);
      const remaining = lastActivityAt + quietPeriod - performance.now();
      // A stalled event loop reaches the quiet period with history still unread in the pipe.
      // setImmediate lets the loop read pending input once before the silence is trusted.
      await new Promise<void>((resolve) => {
        if (remaining > 0) setTimeout(resolve, remaining);
        else setImmediate(resolve);
      });
      await this.notificationLane;
      if (
        remaining <= 0 &&
        Math.max(start, this.lastLoadHistoryAt, this.lastPartialWireAt) === lastActivityAt
      ) {
        return;
      }
    }
  }
}

function createBoundedAcpNdJsonStream(
  output: NodeWritableStream,
  input: ReadableStream<Uint8Array>,
  onStreamLimit: (error: ProviderStreamLimitError) => void,
): Stream {
  return createBoundedNdJsonStream<AnyMessage>(output, input as unknown as NodeReadableStream, {
    onStreamLimit,
    onInvalidJson: async ({ write }) => {
      await write({
        jsonrpc: "2.0",
        id: null,
        error: RequestError.parseError().toErrorResponse(),
      });
    },
    onParsedMessage: async ({ message, write }) => {
      if ((typeof message === "object" && message !== null) || Array.isArray(message)) {
        return message as AnyMessage;
      }
      await write({
        jsonrpc: "2.0",
        id: null,
        error: RequestError.invalidRequest(message).toErrorResponse(),
      });
      return undefined;
    },
  }) as Stream;
}

function observePartialWireReads(
  input: ReadableStream<Uint8Array>,
  onPartialRead: () => void,
): ReadableStream<Uint8Array> {
  let incompleteLine = false;
  return input.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const wasIncomplete = incompleteLine;
        incompleteLine = hasTrailingIncompleteLine(chunk, incompleteLine);
        if (wasIncomplete || incompleteLine) onPartialRead();
        controller.enqueue(chunk);
      },
    }),
  );
}

function hasTrailingIncompleteLine(chunk: Uint8Array, incompleteLine: boolean): boolean {
  const newline = chunk.lastIndexOf(0x0a);
  const start = newline === -1 ? 0 : newline + 1;
  if (newline !== -1) incompleteLine = false;
  for (let index = start; index < chunk.length; index += 1) {
    const byte = chunk[index];
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) return true;
  }
  return incompleteLine;
}

function isReplayHistoryUpdate(update: SessionUpdate): boolean {
  return (
    update.sessionUpdate === "user_message_chunk" ||
    update.sessionUpdate === "agent_message_chunk" ||
    update.sessionUpdate === "agent_thought_chunk" ||
    update.sessionUpdate === "tool_call" ||
    update.sessionUpdate === "tool_call_update" ||
    update.sessionUpdate === "plan" ||
    update.sessionUpdate === "compaction_update" ||
    update.sessionUpdate === "subagent_update" ||
    update.sessionUpdate === "session_message" ||
    update.sessionUpdate === "session_message_chunk"
  );
}

function isSessionStateUpdate(update: SessionUpdate): boolean {
  return (
    update.sessionUpdate === "available_commands_update" ||
    update.sessionUpdate === "config_option_update" ||
    update.sessionUpdate === "current_mode_update" ||
    update.sessionUpdate === "usage_update"
  );
}

function namedSessionId(params: unknown): string | null {
  if (typeof params !== "object" || params === null || !("sessionId" in params)) return null;
  return typeof params.sessionId === "string" && params.sessionId !== "" ? params.sessionId : null;
}

function isSessionUpdateNotification(
  message: unknown,
): message is AcpSessionUpdateNotificationMessage {
  if (typeof message !== "object" || message === null || Array.isArray(message)) return false;
  const record = message as Record<string, unknown>;
  return !("id" in record) && record.method === methods.client.session.update;
}

function isUnknownSessionUpdateTag(params: unknown): boolean {
  if (typeof params !== "object" || params === null) return false;
  const update = (params as Record<string, unknown>).update;
  if (typeof update !== "object" || update === null) return false;
  const tag = (update as Record<string, unknown>).sessionUpdate;
  return typeof tag === "string" && !KNOWN_SESSION_UPDATES.has(tag);
}

function readPromptUsage(response: PromptResponse): AcpPromptUsage | null {
  const usage = (response as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return null;
  const record = usage as Record<string, unknown>;
  return {
    inputTokens: typeof record.inputTokens === "number" ? record.inputTokens : undefined,
    outputTokens: typeof record.outputTokens === "number" ? record.outputTokens : undefined,
    cachedReadTokens:
      typeof record.cachedReadTokens === "number" || record.cachedReadTokens === null
        ? record.cachedReadTokens
        : undefined,
  };
}

function routeIncomingMessages(
  stream: Stream,
  shouldBypassSessionUpdateRouter: (message: unknown) => boolean,
  observeWire: (message: unknown) => void,
  observeOutgoing?: (message: AcpStreamMessage) => void,
): Stream {
  return {
    writable: observeOutgoing
      ? new WritableStream({
          async write(message) {
            observeOutgoing(message);
            const writer = stream.writable.getWriter();
            try {
              await writer.write(message);
            } finally {
              writer.releaseLock();
            }
          },
        })
      : stream.writable,
    readable: stream.readable.pipeThrough(
      // highWaterMark: 0 keeps transform() strictly 1-for-1 with the SDK's reader.read() loop
      // so pendingSessionUpdate always matches the exact message being dispatched.
      new TransformStream(
        {
          transform(message, controller) {
            if (shouldBypassSessionUpdateRouter(message)) {
              controller.enqueue({ ...message, method: UNKNOWN_SESSION_UPDATE_METHOD });
              return;
            }
            observeWire(message);
            controller.enqueue(message);
          },
        },
        undefined,
        { highWaterMark: 0 },
      ),
    ),
  };
}

function selectPermissionOption(
  options: RequestPermissionRequest["options"],
  response: ProviderPermissionResponse,
): RequestPermissionRequest["options"][number] | null {
  if (response.selectedActionId !== undefined) {
    return (
      options.find(
        (option) =>
          option.optionId === response.selectedActionId &&
          permissionOptionBehavior(option) === response.behavior,
      ) ?? null
    );
  }
  return options.find((option) => permissionOptionBehavior(option) === response.behavior) ?? null;
}

function permissionOptionBehavior(
  option: RequestPermissionRequest["options"][number],
): ProviderPermissionResponse["behavior"] {
  return option.kind.startsWith("allow") ? "allow" : "deny";
}

function ownConnectorStream(source: Stream): {
  stream: Stream;
  close(options?: { force?: boolean; timeoutMs?: number }): Promise<void>;
  whenClosed(): Promise<void> | null;
} {
  const reader = source.readable.getReader();
  const writer = source.writable.getWriter();
  let closing: Promise<void> | null = null;
  const stream: Stream = {
    readable: new ReadableStream({
      async pull(controller) {
        try {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    }),
    writable: new WritableStream({
      write: (message) => writer.write(message),
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    }),
  };
  return {
    stream,
    whenClosed: () => closing,
    async close(options?: { force?: boolean; timeoutMs?: number }) {
      if (!closing) {
        const closeWrite = options?.force
          ? writer.abort(new Error("Paseo aborted the ACP connector"))
          : writer.close();
        closing = Promise.allSettled([
          reader.cancel(new Error("Paseo closed the ACP connector")),
          closeWrite,
        ]).then((results) => {
          if (options?.timeoutMs === undefined) return undefined;
          const rejected = results.find(
            (result): result is PromiseRejectedResult => result.status === "rejected",
          );
          if (rejected) throw rejected.reason;
          return undefined;
        });
      }
      if (options?.timeoutMs !== undefined) {
        await withTimeout(closing, options.timeoutMs, "ACP connector did not close");
      } else {
        await closing.catch(() => undefined);
      }
    },
  };
}

// The runtime's own updates arrive validated by the SDK. An observer holds raw JSON.
const rawToolCallUpdate = z.looseObject({
  sessionUpdate: z.enum(["tool_call", "tool_call_update"]),
  toolCallId: z.string(),
  name: z.string().nullish(),
  title: z.string().nullish(),
  kind: z.string().nullish(),
  status: z.enum(["pending", "in_progress", "completed", "failed"]).nullish(),
  rawInput: z.json().optional(),
  rawOutput: z.json().optional(),
  content: z.array(z.json()).nullish(),
  locations: z.array(z.looseObject({ path: z.string() })).nullish(),
});

function isSettled(snapshot: AcpToolCallSnapshot): boolean {
  return snapshot.status === "completed" || snapshot.status === "failed";
}

function mergeToolCallSnapshot(
  update: ToolCall | ToolCallUpdate,
  current: AcpToolCallSnapshot | undefined,
  mcpServerNames: readonly string[],
): AcpToolCallSnapshot {
  const name = firstText(update.name, current?.name);
  const mcp = name ? parseMcpToolName(name, mcpServerNames) : undefined;
  return {
    id: update.toolCallId,
    name,
    ...(mcp ? { mcp } : {}),
    title: firstText(update.title, current?.title, update.name) ?? "Tool call",
    kind: firstText(update.kind, current?.kind),
    status: firstDefined(update.status, current?.status, "pending") ?? "pending",
    input: jsonValue(firstDefined(update.rawInput, current?.input, null)),
    output: jsonValue(firstDefined(update.rawOutput, current?.output, null)),
    locations: update.locations?.map((location) => location.path) ?? current?.locations ?? [],
    content: update.content === undefined ? current?.content : jsonValue(update.content),
  };
}

function firstDefined<Value>(...values: Array<Value | undefined>): Value | undefined {
  return values.find((value) => value !== undefined);
}

function firstText(...values: Array<string | null | undefined>): string | undefined {
  return values.find((value): value is string => typeof value === "string");
}

function toAcpMcpServers(config: ProviderSessionConfig): McpServer[] {
  return Object.entries(config.mcpServers).map(([name, server]): McpServer => {
    if (server.type === "stdio") {
      return {
        name,
        command: server.command,
        args: server.args ?? [],
        env: Object.entries(server.env ?? {}).map(([key, value]) => ({ name: key, value })),
      };
    }
    if (server.type === "sse") {
      return {
        type: "sse",
        name,
        url: server.url,
        headers: Object.entries(server.headers ?? {}).map(([key, value]) => ({ name: key, value })),
      };
    }
    return {
      type: "http",
      name,
      url: server.url,
      headers: Object.entries(server.headers ?? {}).map(([key, value]) => ({ name: key, value })),
    };
  });
}

function toAcpPrompt(prompt: ProviderPrompt): ContentBlock[] {
  if (prompt.input.type === "command") {
    const suffix = prompt.input.arguments ? ` ${prompt.input.arguments}` : "";
    return [{ type: "text", text: `/${prompt.input.name}${suffix}` }];
  }
  return prompt.input.content.map((content) => {
    if (content.type === "image") return content;
    if (content.type === "text") return { type: "text", text: content.text };
    return { type: "text", text: renderPromptAttachmentAsText(content) };
  });
}

function nativePersistence(sessionId: string): ProviderPersistence {
  return { version: 1, data: { sessionId } };
}

function readNativeSessionId(persistence: ProviderPersistence | undefined): string | null {
  if (
    !persistence ||
    typeof persistence.data !== "object" ||
    persistence.data === null ||
    Array.isArray(persistence.data)
  )
    return null;
  return typeof persistence.data.sessionId === "string" ? persistence.data.sessionId : null;
}

function toProviderConfigState(
  modes: NewSessionResponse["modes"],
  options: readonly SessionConfigOption[],
  sessionModels: AcpSessionModels | null,
): ProviderConfigState {
  const model = modelOption(options);
  const listed = listedSessionModels(options, sessionModels);
  const thinking = options.find((option) => option.category === "thought_level");
  const modeConfig = modeOption(options);
  const modelMetadata = listed ? undefined : sessionModelMetadata(sessionModels);
  return {
    model: listed ? listed.currentModelId : selectedValue(model),
    mode: selectedValue(modeConfig) ?? modes?.currentModeId,
    thinkingOption: selectedValue(thinking),
    models: (listed ? sessionModelChoices(listed) : selectOptions(model)).map((option) => {
      const mapped: ProviderModel = { id: option.value, label: option.label };
      if (option.description !== undefined) mapped.description = option.description;
      const metadata = option.metadata ?? modelMetadata?.get(option.value);
      if (metadata !== undefined) mapped.metadata = metadata;
      return mapped;
    }),
    modes: modeConfig
      ? selectOptions(modeConfig).map((option) => ({
          id: option.value,
          label: option.label,
          description: option.description,
        }))
      : (modes?.availableModes.map((mode) => ({
          id: mode.id,
          label: mode.name,
          description: mode.description ?? undefined,
        })) ?? []),
    thinkingOptions: selectOptions(thinking).map((option) => ({
      id: option.value,
      label: option.label,
    })),
    settings: options
      .filter(
        (option) =>
          option !== model && option.category !== "thought_level" && option !== modeConfig,
      )
      .map(toProviderSetting),
  };
}

// ACP's category is a grouping hint, so one category can hold several controls. fx files its
// provider first, then the model, Fast, and Ultrafast under "model".
function modelOption(options: readonly SessionConfigOption[]): SessionConfigOption | undefined {
  const candidates = options.filter((option) => option.category === "model");
  return candidates.find((option) => option.id === "model") ?? candidates[0];
}

/** The session setup model list, which only counts when no config option selects the model. */
function listedSessionModels(
  options: readonly SessionConfigOption[],
  sessionModels: AcpSessionModels | null,
): AcpSessionModels | null {
  return modelOption(options) ? null : sessionModels;
}

function modeOption(options: readonly SessionConfigOption[]): SessionConfigOption | undefined {
  return options.find((option) => option.category === "mode" && option.type === "select");
}

function toProviderCatalog(state: ProviderConfigState): ProviderCatalog {
  return {
    models: state.models,
    modes: state.modes,
    thinkingOptions: state.thinkingOptions,
    defaultModel: state.model,
    defaultMode: state.mode,
    defaultThinkingOption: state.thinkingOption,
  };
}

function toProviderSetting(option: SessionConfigOption): ProviderSetting {
  if (option.type === "boolean") {
    return {
      type: "toggle",
      id: option.id,
      label: option.name,
      description: option.description ?? undefined,
      value: option.currentValue,
    };
  }
  return {
    type: "select",
    id: option.id,
    label: option.name,
    description: option.description ?? undefined,
    value: option.currentValue,
    options: selectOptions(option).map(({ label, value }) => ({ label, value })),
  };
}

function optionalJsonRecord(
  value: unknown,
): Record<string, ReturnType<typeof jsonValue>> | undefined {
  if (value == null) return undefined;
  const parsed = jsonValue(value);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed;
}

function selectOptions(option: SessionConfigOption | undefined): Array<{
  label: string;
  value: string;
  description?: string;
  metadata?: Record<string, ReturnType<typeof jsonValue>>;
}> {
  if (!option || option.type === "boolean") return [];
  const entries = option.options.flatMap((candidate) =>
    "group" in candidate ? candidate.options : [candidate],
  );
  return entries.map((entry) => ({
    label: entry.name,
    value: entry.value,
    description: entry.description ?? undefined,
    metadata: optionalJsonRecord(entry._meta),
  }));
}

function sessionModelChoices(models: AcpSessionModels): ReturnType<typeof selectOptions> {
  return models.availableModels.map((model) => ({
    label: model.name,
    value: model.modelId,
    description: model.description ?? undefined,
    metadata: optionalJsonRecord(model._meta),
  }));
}

function sessionModelMetadata(
  models: AcpSessionModels | null,
): ReadonlyMap<string, Record<string, ReturnType<typeof jsonValue>>> | undefined {
  if (!models) return undefined;
  const byId = new Map<string, Record<string, ReturnType<typeof jsonValue>>>();
  for (const model of models.availableModels) {
    const metadata = optionalJsonRecord(model._meta);
    if (metadata !== undefined) byId.set(model.modelId, metadata);
  }
  return byId.size > 0 ? byId : undefined;
}

function selectedValue(option: SessionConfigOption | undefined): string | undefined {
  return option && option.type !== "boolean" ? option.currentValue : undefined;
}

function configValues(
  options: readonly SessionConfigOption[],
): Readonly<Record<string, ReturnType<typeof jsonValue>>> {
  return Object.fromEntries(options.map((option) => [option.id, option.currentValue]));
}

type SessionSetup = Pick<NewSessionResponse, "modes" | "configOptions">;

type ToolCallTimelineItem = Extract<ProviderTimelineItem, { type: "tool_call" }>;

function toolTimelineItem(
  snapshot: AcpToolCallSnapshot,
  options?: { detail?: ProviderToolCallDetail; images?: ToolCallImage[] },
): ToolCallTimelineItem {
  const detail = options?.detail ?? snapshot.detail ?? standardToolCallDetail(snapshot);
  const images = options?.images;
  const status =
    snapshot.status === "in_progress" || snapshot.status === "pending"
      ? "running"
      : snapshot.status;
  const base = {
    type: "tool_call" as const,
    id: snapshot.id,
    callId: snapshot.id,
    name: snapshot.name ?? snapshot.title,
    ...(snapshot.mcp ? { mcp: snapshot.mcp } : {}),
    detail,
    ...(images !== undefined ? { images } : {}),
  };
  if (status === "failed") {
    return { ...base, status, error: snapshot.output ?? { message: "Tool failed" } };
  }
  return { ...base, status, error: null };
}

// A row the turn left open ends with the turn. The wire contract requires a non-null error on a
// failed tool call, so a canceled turn cancels its rows instead of failing them.
function terminalToolItem(
  item: ToolCallTimelineItem,
  state: "completed" | "failed" | "canceled",
): ToolCallTimelineItem {
  if (state === "failed") {
    return { ...item, status: "failed", error: item.error ?? { message: "Turn failed" } };
  }
  return { ...item, status: state, error: null };
}

function jsonValue(value: unknown) {
  return z.json().parse(value);
}

function jsonRecord(value: unknown): Record<string, ReturnType<typeof jsonValue>> {
  return optionalJsonRecord(value) ?? {};
}

function availableModes(
  nativeModes: readonly ProviderMode[],
  acpOptions?: AcpOptions,
): ProviderMode[] {
  const modeMetadata = acpOptions?.modeMetadata;
  const decorated = modeMetadata
    ? nativeModes.map((mode) => {
        const metadata = Object.hasOwn(modeMetadata, mode.id) ? modeMetadata[mode.id] : undefined;
        return metadata ? { ...mode, ...metadata } : mode;
      })
    : [...nativeModes];
  const autoAcceptMode = acpOptions?.autoAcceptMode;
  return autoAcceptMode
    ? [...decorated, { ...autoAcceptMode.mode, isUnattended: true }]
    : decorated;
}

interface AcpJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

function isAcpJsonRpcError(value: unknown): value is AcpJsonRpcError {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.code === "number" && typeof record.message === "string";
}

// `ProviderError` crosses the wire, so the JSON-RPC error behind one is kept beside it.
const errorContexts = new WeakMap<ProviderError, AcpErrorContext>();

function toProviderError(error: unknown): ProviderError {
  if (!isAcpJsonRpcError(error)) return { message: describeError(error) };
  const code = String(error.code);
  const data = error.data === undefined ? "" : ` | data=${JSON.stringify(error.data)}`;
  const failure = {
    message: error.message,
    code,
    diagnostic: `${error.message} | code=${code}${data}`,
  };
  errorContexts.set(failure, toErrorContext(error.code, error.data));
  return failure;
}

function toErrorContext(code: number, data: unknown): AcpErrorContext {
  const json = z.json().safeParse(data);
  if (!json.success) return { code };
  return { code, data: json.data };
}

function describeError(error: unknown): string {
  if (isAcpJsonRpcError(error)) return error.message;
  return error instanceof Error ? error.message : String(error);
}

function withTimeout<Value>(
  promise: Promise<Value>,
  timeoutMs: number,
  message: string,
): Promise<Value> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
        return undefined;
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
        return undefined;
      },
    );
  });
}

function destroyChildStreams(child: ChildProcessWithoutNullStreams): void {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      if (!stream.destroyed) stream.destroy();
    } catch {
      // Ignore stream teardown errors after the child has been killed.
    }
  }
}

async function settlesWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function planUpdateToTodoItem(
  update: Extract<SessionUpdate, { sessionUpdate: "plan" }>,
): Extract<ProviderTimelineItem, { type: "todo" }> {
  return {
    type: "todo",
    id: "acp-plan",
    items: update.entries.map((entry, index) => ({
      id: String(index),
      text: entry.content,
      completed: entry.status === "completed",
      status: entry.status,
    })),
  };
}

function compactionUpdateToTimelineItem(
  update: Extract<SessionUpdate, { sessionUpdate: "compaction_update" }>,
): Extract<ProviderTimelineItem, { type: "compaction" }> {
  return {
    type: "compaction",
    id: update.compactionId,
    status: update.status === "completed" ? "completed" : "loading",
  };
}

function chunkUpdateToTimelineItem(input: {
  kind: FallbackChunkKind;
  id: string;
  text: string;
  messageId: string | null | undefined;
}): ProviderTimelineItem {
  if (input.kind === "user_message_chunk") {
    return {
      type: "user_message",
      id: input.id,
      text: input.text,
      ...(input.messageId ? { messageId: input.messageId } : {}),
    };
  }
  return {
    type: input.kind === "agent_message_chunk" ? "assistant_message" : "reasoning",
    id: input.id,
    text: input.text,
    ...(input.kind === "agent_message_chunk" ? { messageId: input.messageId ?? undefined } : {}),
  };
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(String(signal.reason ?? "Operation aborted"));
}

function withAbortSignal<Value>(operation: Promise<Value>, signal: AbortSignal): Promise<Value> {
  if (signal.aborted) {
    void operation.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise<Value>((resolve, reject) => {
    const onAbort = () => {
      void operation.catch(() => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
        return undefined;
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
        return undefined;
      },
    );
  });
}
