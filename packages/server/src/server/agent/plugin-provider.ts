import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { readFileStamp } from "../../utils/file-stamp.js";
import { stripAgentIdentityEnv } from "../paseo-env.js";
import { FORMER_ACP_PROVIDER_IDS } from "./former-acp-providers.js";
import { PluginSessionHistory } from "./plugin-session-history.js";
import { join, resolve as resolvePath } from "node:path";
import type { Logger } from "pino";
import type { JsonValue, ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { ProviderInstallationInspection } from "@getpaseo/protocol/messages";
import { z } from "zod";
import {
  PROVIDER_CAPABILITIES,
  PROVIDER_PROTOCOL_VERSION,
  ProviderInputSchema,
  ProviderStatusSchema,
  parseProviderEvent,
  type ProviderCatalogRefreshMode,
  type ProviderClientInfo,
  type ProviderStatus,
  type ProviderInspection,
  type ProviderUpdateCheck,
  type ProviderUpdateResult,
  type ProviderInstallationLaunch,
  type ProviderLaunch,
  requireProviderCapabilities,
  type ProviderCapability,
  type ProviderCommand,
  type ProviderConfigChanges,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderError,
  type ProviderEvent,
  type ProviderInput,
  type ProviderPersistence,
  type ProviderPrompt,
  type ProviderRegistration,
  type ProviderSessionConfig,
  type ProviderSubsessionStatus,
  type ProviderContent,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentClientAvailability,
  AgentClientInstallation,
  AgentClientUpdateCheckContext,
  AgentClientUpdateContext,
  AgentCreateSessionOptions,
  AgentLaunchContext,
  AgentMode,
  AgentModelDefinition,
  AgentOptionControl,
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentRunOptions,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentSlashCommand,
  AgentStreamEvent,
  AgentTimelineItem,
  FetchCatalogOptions,
  ImportableProviderSession,
  ImportedProviderSession,
  ImportProviderSessionContext,
  ImportProviderSessionInput,
  ListImportableSessionsOptions,
  ProviderCatalog,
  ProviderRefreshContext,
  SteerActiveTurnOptions,
  SteerResult,
  AgentClientDiagnosticContext,
  ConversationRewindCut,
} from "./agent-sdk-types.js";
import { RewindAppliedError, RewindNotAppliedError } from "./agent-sdk-types.js";
import {
  resolveProviderLaunch,
  checkProviderLaunchAvailable,
  createProviderEnv,
  sanitizeProviderEnvOverlay,
  type ProviderRuntimeSettings,
} from "./provider-launch-config.js";
import { ImportedHistory } from "./provider-session-import.js";
import { readPluginOptionState } from "./plugin-provider-options.js";
import {
  buildCommandResolutionDiagnosticRows,
  formatProviderDiagnostic,
  type DiagnosticEntry,
} from "./providers/diagnostic-utils.js";
import { LaunchWrapUnsupportedError } from "./provider-options.js";
import { composeAgentSystemPrompt } from "./system-prompt.js";
import { preapprovedMcpTools } from "./tool-policy.js";
import type { RegisteredProviderDefinition } from "./provider-registry.js";
import { runProviderTurn } from "./providers/provider-runner.js";
import { StaleProviderSessionError } from "./stale-provider-session-error.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import {
  createInProcessInstancePort,
  createWorkerInstancePort,
  type WorkerInstanceCall,
  type WorkerInstanceMetadata,
} from "./provider-instances/index.js";

let cachedPluginClientInfo: ProviderClientInfo | null = null;

function resolvePluginClientInfo(): ProviderClientInfo {
  if (!cachedPluginClientInfo) {
    cachedPluginClientInfo = {
      name: "paseo",
      title: "Paseo",
      version: resolveDaemonVersion(import.meta.url),
    };
  }
  return cachedPluginClientInfo;
}

function firstDiagnosticLine(diagnostic: string): string {
  return (
    diagnostic
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? diagnostic
  );
}

interface Deferred<Value> {
  promise: Promise<Value>;
  resolve(value: Value): void;
  reject(error: Error): void;
}

interface PendingRequest {
  kind: ProviderInput["type"];
  sessionId?: string;
  resolve(event: ProviderEvent): void;
  reject(error: Error): void;
}

interface PendingOpenDescendantState {
  readonly providerSessionIds: Set<string>;
  readonly events: ProviderEvent[];
}

interface OpenProviderSessionInput {
  sessionId: string;
  config: ProviderSessionConfig;
  persistence?: ProviderPersistence;
  history: "replay" | "skip";
}

function deferred<Value>(): Deferred<Value> {
  let resolve!: (value: Value) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Value>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  // Provider events can reject before send() settles and the caller awaits this promise.
  // Observe that interval without replacing the rejecting promise returned to the caller.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function providerError(error: ProviderError): Error {
  return Object.assign(new Error(error.message), {
    code: error.code,
    diagnostic: error.diagnostic,
  });
}

function isProviderRequestReply(
  event: ProviderEvent,
): event is Extract<
  ProviderEvent,
  { type: "request.completed" | "catalog" | "sessions" | "session.can_stop_runtime" }
> {
  return (
    event.type === "request.completed" ||
    event.type === "catalog" ||
    event.type === "sessions" ||
    event.type === "session.can_stop_runtime"
  );
}

function describeVersion(inspection: ProviderInstallationInspection): string {
  if (inspection.status === "not_installed") return "not installed";
  if (inspection.status === "error") return `error: ${inspection.message}`;
  return inspection.version?.trim() || "unknown";
}

function toProviderLaunch(launch: ProviderInstallationLaunch): ProviderLaunch {
  return { command: launch.command, args: launch.args, env: launch.env };
}

class ProviderExecutableNotFoundError extends Error {
  constructor(public readonly command: string) {
    super(`${command} not found on PATH`);
    this.name = "ProviderExecutableNotFoundError";
  }
}

function userLocalBinDirs(env: Readonly<Record<string, string>>): string[] {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  const dirs: string[] = [];
  if (process.platform !== "win32" && env.XDG_BIN_HOME) {
    dirs.push(env.XDG_BIN_HOME);
  }
  if (home) dirs.push(join(home, ".local", "bin"));
  return dirs;
}

class ProviderRuntime {
  private connection: ProviderConnection | null = null;
  connectedLaunch: ProviderLaunch | undefined;
  private connecting: Promise<ProviderConnection> | null = null;
  private listingConnect: Promise<ProviderConnection | null> | null = null;
  private closed = false;
  private generation = 0;
  private closePromise: Promise<void> | null = null;
  private unsubscribe: (() => void) | null = null;
  private readonly sessions = new Map<string, ProviderRuntimeSession>();
  private readonly providerSessions = new Map<string, ProviderRuntimeSession>();
  private readonly sessionListeners = new Set<
    (
      session: ProviderRuntimeSession,
      event: Extract<ProviderEvent, { type: "session.opened" }>,
    ) => void
  >();
  private readonly requests = new Map<string, PendingRequest>();
  private readonly sessionRequests = new Map<string, string>();
  private readonly pendingOpenDescendants = new Map<string, PendingOpenDescendantState>();
  private readonly pendingOpenDescendantsByRoot = new Map<
    ProviderRuntimeSession,
    PendingOpenDescendantState
  >();

  constructor(
    private readonly registration: ProviderRegistration,
    private readonly runtimeSettings?: ProviderRuntimeSettings,
  ) {}

  /** The launch after overrides, and where its executable resolves. */
  private async resolveConfiguredLaunch(options?: { probe?: boolean }) {
    const command = this.registration.command;
    if (!command) return undefined;
    const launch = await resolveProviderLaunch({
      commandConfig: this.runtimeSettings?.command,
      defaultBinary: command[0],
    });
    if (launch.source !== "override") launch.args.unshift(...command.slice(1));
    const env = createProviderEnv({ runtimeSettings: this.runtimeSettings });
    launch.env = env;
    const fallbackDirs =
      launch.source !== "override" && this.runtimeSettings?.env?.PATH === undefined
        ? userLocalBinDirs(env)
        : undefined;
    return {
      launch,
      env,
      availability: await checkProviderLaunchAvailable(launch, undefined, {
        ...options,
        fallbackDirs,
      }),
    };
  }

  /** The effective launch, including when its executable does not resolve. */
  private async resolveEffectiveLaunch(options?: {
    probe?: boolean;
  }): Promise<ProviderInstallationLaunch | undefined> {
    const configured = await this.resolveConfiguredLaunch(options);
    if (!configured) return undefined;
    const { launch, env, availability } = configured;
    if (!availability.resolvedPath)
      return { command: launch.command, args: launch.args, env, resolved: false };
    return {
      command: resolvePath(availability.resolvedPath),
      args: launch.args,
      env,
      resolved: true,
    };
  }

  private async resolveLaunch(): Promise<ProviderLaunch | undefined> {
    const launch = await this.resolveEffectiveLaunch(
      this.registration.status ? { probe: false } : undefined,
    );
    if (!launch) return undefined;
    if (!launch.resolved) throw new ProviderExecutableNotFoundError(launch.command);
    return toProviderLaunch(launch);
  }

  async resolveUsageLaunch(): Promise<ProviderLaunch | undefined> {
    const launch = await this.resolveEffectiveLaunch({ probe: false });
    if (!launch?.resolved) return undefined;
    return toProviderLaunch(launch);
  }

  async inspectInstallation(signal: AbortSignal): Promise<ProviderInspection> {
    const inspect = this.registration.installation?.inspect;
    if (!inspect) throw new Error("Provider does not report its installation");
    const launch = await this.resolveEffectiveLaunch();
    signal.throwIfAborted();
    return await inspect.call(this.registration.installation, { launch, signal });
  }

  async checkForUpdates(context: AgentClientUpdateCheckContext): Promise<ProviderUpdateCheck> {
    const checkForUpdates = this.registration.installation?.checkForUpdates;
    if (!checkForUpdates) throw new Error("Provider does not check for updates");
    const launch = await this.resolveEffectiveLaunch();
    context.signal.throwIfAborted();
    return await checkForUpdates.call(this.registration.installation, { ...context, launch });
  }

  async update(context: AgentClientUpdateContext): Promise<ProviderUpdateResult> {
    const update = this.registration.installation?.update;
    if (!update) throw new Error("Provider does not update itself");
    const launch = await this.resolveEffectiveLaunch();
    context.signal.throwIfAborted();
    return await update.call(this.registration.installation, { ...context, launch });
  }

  /** What the daemon launches, where it found the executable and which version it runs. */
  async launchDiagnosticRows(context: AgentClientDiagnosticContext): Promise<DiagnosticEntry[]> {
    const configured = await this.resolveConfiguredLaunch();
    if (!configured) return [];
    const { launch, env, availability } = configured;
    const rows = [
      ...(await buildCommandResolutionDiagnosticRows(launch, {
        knownBinaryNames: [launch.command],
        pathValue: env.PATH,
      })),
      { label: "Resolved path", value: availability.resolvedPath ?? "not found" },
    ];
    if (!availability.resolvedPath) return rows;
    const inspection = await context.inspectInstallation();
    if (inspection) rows.push({ label: "Version", value: describeVersion(inspection) });
    return rows;
  }

  async checkAvailability(): Promise<AgentClientAvailability> {
    // When the provider owns a custom status() probe, resolve the path without running a separate
    // `--version` probe first so availability runs at most one local check.
    const launch = await this.resolveEffectiveLaunch(
      this.registration.status ? { probe: false } : undefined,
    );
    if (launch && !launch.resolved) {
      return { status: "unavailable" };
    }
    const providerLaunch = launch ? toProviderLaunch(launch) : undefined;
    if (!this.registration.status) {
      if (!this.registration.command) {
        try {
          await this.getConnection();
        } catch {
          return { status: "unavailable" };
        }
      }
      return { status: "available" };
    }
    try {
      const status = ProviderStatusSchema.parse(
        await this.registration.status({ launch: providerLaunch }),
      );
      if (status.available) return { status: "available" };
      return { status: "error", message: firstDiagnosticLine(status.diagnostic) };
    } catch (error) {
      return {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async binaryFingerprint(): Promise<string | undefined> {
    const launch = await this.resolveEffectiveLaunch({ probe: false });
    if (!launch?.resolved) return undefined;
    return await readFileStamp(launch.command);
  }

  async status(): Promise<ProviderStatus> {
    try {
      const launch = await this.resolveEffectiveLaunch(
        this.registration.status ? { probe: false } : undefined,
      );
      if (launch && !launch.resolved) throw new Error(`${launch.command} not found on PATH`);
      const providerLaunch = launch ? toProviderLaunch(launch) : undefined;
      if (this.registration.status)
        return ProviderStatusSchema.parse(
          await this.registration.status({ launch: providerLaunch }),
        );
      if (!this.registration.command) await this.getConnection();
      return { available: true };
    } catch (error) {
      return {
        available: false,
        diagnostic: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async catalogCacheKey(options: FetchCatalogOptions): Promise<string | undefined> {
    const callback = this.registration.getCatalogCacheKey;
    if (!callback) return undefined;
    const launch = await this.resolveEffectiveLaunch({ probe: false });
    // A missing executable gets its own catalogue, so refresh reports it unavailable instead of
    // failing the key or reusing a catalogue cached while it was installed.
    if (launch && !launch.resolved) return JSON.stringify(["unresolved", launch.command]);
    return callback({ ...options, launch: launch && toProviderLaunch(launch) });
  }

  get canProbeSessionListing(): boolean {
    return !this.closed && this.connection === null;
  }

  get negotiatedCapabilities(): readonly string[] {
    return this.connection?.capabilities ?? [];
  }

  /** The live connection's capabilities, connecting first when no connection exists yet. */
  async connectedCapabilities(): Promise<readonly string[]> {
    return (await this.getConnection()).capabilities;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.status()).available;
  }

  async catalog(
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<Extract<ProviderEvent, { type: "catalog" }>["catalog"]> {
    const event = await this.complete({ type: "catalog", requestId: randomUUID(), cwd }, signal);
    if (event.type !== "catalog") throw new Error("Provider returned an invalid catalog response");
    return event.catalog;
  }

  async listSessions(
    input: {
      query?: string;
      cwd?: string;
      limit?: number;
    } = {},
  ): Promise<Extract<ProviderEvent, { type: "sessions" }>["sessions"]> {
    const connection = await this.ensureConnectionForListing();
    if (!connection || !connection.capabilities.includes("session.list")) return [];
    const event = await this.complete({ type: "sessions", requestId: randomUUID(), ...input });
    if (event.type !== "sessions")
      throw new Error("Provider returned an invalid sessions response");
    return event.sessions;
  }

  onSessionOpened(
    listener: (
      session: ProviderRuntimeSession,
      event: Extract<ProviderEvent, { type: "session.opened" }>,
    ) => void,
  ): () => void {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }

  async openSession(input: OpenProviderSessionInput): Promise<ProviderRuntimeSession> {
    if (this.sessions.has(input.sessionId)) {
      throw new Error(`Provider session already exists: ${input.sessionId}`);
    }
    const connection = await this.getConnection();
    input = { ...input, config: configFor(connection.capabilities, input.config) };
    requireProviderCapabilities(connection.capabilities, {
      type: "session.open",
      requestId: "capability-check",
      ...input,
    });
    const session = new ProviderRuntimeSession({
      runtime: this,
      connection,
      id: input.sessionId,
      providerSessionId: input.sessionId,
      restoration: "core",
      parentSessionId: null,
      openedAfterReady: false,
    });
    this.sessions.set(input.sessionId, session);
    this.providerSessions.set(input.sessionId, session);
    const requestId = randomUUID();
    const ready = session.beginOpen(requestId);
    this.sessionRequests.set(requestId, input.sessionId);
    try {
      await connection.send({
        type: "session.open",
        requestId,
        sessionId: input.sessionId,
        config: input.config,
        persistence: input.persistence,
        history: input.history,
      });
      await ready;
      return session;
    } catch (error) {
      this.sessionRequests.delete(requestId);
      this.discardPendingOpenDescendants(session);
      this.sessions.delete(input.sessionId);
      this.providerSessions.delete(input.sessionId);
      throw error;
    }
  }

  async archive(persistence: ProviderPersistence): Promise<void> {
    const connection = await this.getConnection();
    if (!connection.capabilities.includes("session.archive")) return;
    await this.complete({ type: "session.archive", requestId: randomUUID(), persistence });
  }

  async unarchive(persistence: ProviderPersistence): Promise<void> {
    const connection = await this.getConnection();
    if (!connection.capabilities.includes("session.unarchive")) return;
    await this.complete({ type: "session.unarchive", requestId: randomUUID(), persistence });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.generation += 1;
    const connection = this.connection;
    const connecting = connection ? null : this.connecting;
    this.connection = null;
    // A plugin's status hook can outlive shutdown.
    this.listingConnect = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const session of this.sessions.values()) session.connectionClosed();
    this.sessions.clear();
    this.providerSessions.clear();
    this.pendingOpenDescendants.clear();
    this.pendingOpenDescendantsByRoot.clear();
    this.sessionListeners.clear();
    for (const request of this.requests.values()) request.reject(new Error("Provider closed"));
    this.requests.clear();
    this.closePromise = Promise.all([
      connection?.close(),
      connecting?.then(
        () => undefined,
        () => undefined,
      ),
    ]).then(() => undefined);
    return this.closePromise;
  }

  async complete(
    input: ProviderInput & { requestId: string },
    signal?: AbortSignal,
  ): Promise<ProviderEvent> {
    signal?.throwIfAborted();
    const connection = await this.getConnection();
    signal?.throwIfAborted();
    const pending = deferred<ProviderEvent>();
    this.requests.set(input.requestId, {
      kind: input.type,
      sessionId:
        "sessionId" in input
          ? (this.providerSessions.get(input.sessionId)?.id ?? input.sessionId)
          : undefined,
      resolve: pending.resolve,
      reject: pending.reject,
    });
    const abort = () => {
      if (!this.requests.delete(input.requestId)) return;
      pending.reject(
        signal?.reason instanceof Error ? signal.reason : new Error("Provider request aborted"),
      );
      // Without the cancel, a provider keeps the abandoned work and whatever it spawned (#10734).
      if (connection.capabilities.includes("request.cancel")) {
        void connection
          .send({ type: "request.cancel", requestId: input.requestId })
          .catch(() => undefined);
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      await connection.send(input);
      return await pending.promise;
    } catch (error) {
      this.requests.delete(input.requestId);
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  removeSession(sessionId: string, providerSessionId: string): void {
    this.sessions.delete(sessionId);
    this.providerSessions.delete(providerSessionId);
  }

  private ensureConnectionForListing(): Promise<ProviderConnection | null> {
    if (this.closed) return Promise.reject(new Error("Provider runtime is closed"));
    if (this.listingConnect) return this.listingConnect;
    if (this.connection) return Promise.resolve(this.connection);

    const attempt = this.connecting ?? this.connectForListing();
    const pending = attempt
      .catch((error: unknown) => {
        if (error instanceof ProviderExecutableNotFoundError) return null;
        throw error;
      })
      .finally(() => {
        if (this.listingConnect === pending) this.listingConnect = null;
      });
    this.listingConnect = pending;
    return pending;
  }

  private async connectForListing(): Promise<ProviderConnection | null> {
    const launchPromise = this.resolveLaunch();
    const launch = await launchPromise;
    if (this.closed) throw new Error("Provider runtime is closed");
    if (this.registration.status) {
      const status = ProviderStatusSchema.parse(await this.registration.status({ launch }));
      if (this.closed) throw new Error("Provider runtime is closed");
      if (!status.available) return null;
    }
    return this.getConnection(launchPromise);
  }

  private getConnection(
    launchPromise?: Promise<ProviderLaunch | undefined>,
  ): Promise<ProviderConnection> {
    if (this.closed) return Promise.reject(new Error("Provider runtime is closed"));
    if (this.connection) return Promise.resolve(this.connection);
    if (this.connecting) return this.connecting;
    const generation = this.generation;
    const connecting = this.establishConnection(generation, launchPromise ?? this.resolveLaunch());
    this.connecting = connecting;
    connecting.then(
      () => {
        if (this.connecting === connecting) this.connecting = null;
        return undefined;
      },
      () => {
        if (this.connecting === connecting) this.connecting = null;
        return undefined;
      },
    );
    return connecting;
  }

  private async establishConnection(
    generation: number,
    launchPromise: Promise<ProviderLaunch | undefined>,
  ): Promise<ProviderConnection> {
    const launch = await launchPromise;
    if (this.closed) throw new Error("Provider runtime is closed");
    const rawConnection = await this.registration.connect({
      launch,
      clientInfo: resolvePluginClientInfo(),
      versions: [PROVIDER_PROTOCOL_VERSION],
      capabilities: PROVIDER_CAPABILITIES,
    });
    if (this.closed || generation !== this.generation) {
      await rawConnection.close().catch(() => undefined);
      throw new Error("Provider runtime is closed");
    }
    try {
      this.validateConnection(rawConnection);
    } catch (error) {
      await rawConnection.close().catch(() => undefined);
      throw error;
    }
    this.connectedLaunch = launch;
    const connection = normalizeConnection(rawConnection);
    const unsubscribe = connection.onEvent((event) => this.accept(event));
    if (this.closed || generation !== this.generation) {
      unsubscribe();
      await connection.close().catch(() => undefined);
      throw new Error("Provider runtime is closed");
    }
    this.unsubscribe = unsubscribe;
    this.connection = connection;
    return connection;
  }

  private validateConnection(connection: ProviderConnection): void {
    if (connection.version !== PROVIDER_PROTOCOL_VERSION) {
      throw new Error(`Provider selected unsupported version ${connection.version}`);
    }
  }

  private accept(event: ProviderEvent): void {
    if (event.type === "request.failed") {
      this.failRequest(event);
      return;
    }
    if (isProviderRequestReply(event)) {
      this.finishRequest(event);
      return;
    }
    this.finishSessionReadyRequest(event);
    if (this.holdPendingOpenDescendant(event)) return;
    if (this.acceptProviderChild(event)) return;
    if ("sessionId" in event) {
      const session = this.providerSessions.get(event.sessionId);
      if (!session) return;
      event = {
        ...event,
        sessionId: session.id,
        ...(event.type === "session.opened" && event.parentSessionId
          ? { parentSessionId: this.providerSessions.get(event.parentSessionId)?.id }
          : {}),
      } as ProviderEvent;
    }
    if (event.type === "session.runtime_failed") {
      this.failSessionRequests(event.sessionId, providerError(event.error));
    } else if (event.type === "session.closed") {
      this.settleClosedSessionRequests(
        event.sessionId,
        new Error(event.error?.message ?? `Provider session ${event.sessionId} closed`),
        event,
      );
    }
    if ("sessionId" in event) {
      const session = this.sessions.get(event.sessionId);
      session?.accept(event);
      if (event.type === "session.closed" && session) {
        this.removeSession(session.id, session.providerId);
      }
    }
  }

  private finishSessionReadyRequest(event: ProviderEvent): void {
    if (event.type !== "session.ready" || !event.requestId) return;
    this.sessionRequests.delete(event.requestId);
    const request = this.requests.get(event.requestId);
    if (!request) return;
    this.requests.delete(event.requestId);
    request.resolve(event);
  }

  markSessionTreeReady(rootSessionId: string): void {
    const readyIds = new Set<string>([rootSessionId]);
    this.sessions.get(rootSessionId)?.markReadyBoundary();
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const session of this.sessions.values()) {
        if (readyIds.has(session.id)) continue;
        if (!session.parentSessionId || !readyIds.has(session.parentSessionId)) continue;
        readyIds.add(session.id);
        session.markReadyBoundary();
        expanded = true;
      }
    }
  }

  private acceptProviderChild(event: ProviderEvent): boolean {
    if (event.type !== "session.opened" || this.providerSessions.has(event.sessionId)) return false;
    const parent = event.parentSessionId
      ? this.providerSessions.get(event.parentSessionId)
      : undefined;
    if (!parent) return true;
    const sessionId = randomUUID();
    const session = new ProviderRuntimeSession({
      runtime: this,
      connection: this.connection!,
      id: sessionId,
      providerSessionId: event.sessionId,
      restoration: event.restoration,
      parentSessionId: parent.id,
      openedAfterReady: parent.isReady || parent.openedAfterReady,
    });
    this.sessions.set(sessionId, session);
    this.providerSessions.set(event.sessionId, session);
    const mappedEvent = { ...event, sessionId, parentSessionId: parent.id };
    session.accept(mappedEvent);
    for (const listener of this.sessionListeners) listener(session, mappedEvent);
    return true;
  }

  private holdPendingOpenDescendant(event: ProviderEvent): boolean {
    if (!("sessionId" in event)) return false;
    let state = this.pendingOpenDescendants.get(event.sessionId);
    if (event.type === "session.opened" && event.parentSessionId) {
      const parent = this.providerSessions.get(event.parentSessionId);
      state =
        this.pendingOpenDescendants.get(event.parentSessionId) ??
        (parent?.hasPendingOpen() ? this.pendingOpenDescendantStateFor(parent) : undefined);
      if (state) {
        state.providerSessionIds.add(event.sessionId);
        this.pendingOpenDescendants.set(event.sessionId, state);
      }
    }
    if (!state) return false;
    state.events.push(event);
    return true;
  }

  private pendingOpenDescendantStateFor(root: ProviderRuntimeSession): PendingOpenDescendantState {
    const existing = this.pendingOpenDescendantsByRoot.get(root);
    if (existing) return existing;
    const state: PendingOpenDescendantState = { providerSessionIds: new Set(), events: [] };
    this.pendingOpenDescendantsByRoot.set(root, state);
    return state;
  }

  releasePendingOpenDescendants(root: ProviderRuntimeSession): void {
    const state = this.takePendingOpenDescendants(root);
    if (!state) return;
    for (const event of state.events) this.accept(event);
  }

  discardPendingOpenDescendants(root: ProviderRuntimeSession): void {
    this.takePendingOpenDescendants(root);
  }

  private takePendingOpenDescendants(
    root: ProviderRuntimeSession,
  ): PendingOpenDescendantState | undefined {
    const state = this.pendingOpenDescendantsByRoot.get(root);
    if (!state) return undefined;
    this.pendingOpenDescendantsByRoot.delete(root);
    for (const providerSessionId of state.providerSessionIds) {
      if (this.pendingOpenDescendants.get(providerSessionId) === state) {
        this.pendingOpenDescendants.delete(providerSessionId);
      }
    }
    return state;
  }

  private failSessionRequests(sessionId: string, error: Error): void {
    for (const [requestId, request] of this.requests) {
      if (request.sessionId !== sessionId) continue;
      this.requests.delete(requestId);
      request.reject(error);
    }
    for (const [requestId, pendingSessionId] of this.sessionRequests) {
      if (pendingSessionId === sessionId) this.sessionRequests.delete(requestId);
    }
  }

  private settleClosedSessionRequests(
    sessionId: string,
    error: Error,
    event: Extract<ProviderEvent, { type: "session.closed" }>,
  ): void {
    for (const [requestId, request] of this.requests) {
      if (request.sessionId !== sessionId) continue;
      this.requests.delete(requestId);
      if (request.kind === "session.close") request.resolve(event);
      else request.reject(error);
    }
  }

  private failRequest(event: Extract<ProviderEvent, { type: "request.failed" }>): void {
    const request = this.requests.get(event.requestId);
    if (request) {
      this.requests.delete(event.requestId);
      request.reject(providerError(event.error));
    }
    if (request?.sessionId) this.sessions.get(request.sessionId)?.requestFailed(event);
    const sessionId = this.sessionRequests.get(event.requestId);
    if (!sessionId) return;
    this.sessionRequests.delete(event.requestId);
    this.sessions.get(sessionId)?.requestFailed(event);
  }

  private finishRequest(
    event: Extract<
      ProviderEvent,
      { type: "request.completed" | "catalog" | "sessions" | "session.can_stop_runtime" }
    >,
  ): void {
    const request = this.requests.get(event.requestId);
    if (!request) return;
    if (
      event.type === "session.can_stop_runtime" &&
      this.providerSessions.get(event.sessionId)?.id !== request.sessionId
    ) {
      this.requests.delete(event.requestId);
      request.reject(new Error("Runtime safety response belongs to another session"));
      return;
    }
    this.requests.delete(event.requestId);
    request.resolve(event);
  }
}

class ProviderRuntimeSession {
  readonly history: ProviderEvent[] = [];
  private historyClaimed = false;
  private readyBoundaryIndex: number | null = null;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private capabilities: readonly string[] = [];
  private openRequest: { requestId: string; deferred: Deferred<void> } | null = null;
  private readonly prompts = new Map<
    string,
    Deferred<Extract<ProviderEvent, { type: "session.prompt_result" }>>
  >();
  private readonly activeTurnIds = new Set<string>();
  private terminal = false;
  private runtimeFailure: Error | null = null;
  // The provider ended this session with session.closed, so it has nothing left to close.
  private closedByProvider = false;
  private closePromise: Promise<void> | null = null;
  private closeFailure: Error | null = null;
  config: ProviderConfigState = { models: [], modes: [], thinkingOptions: [] };
  commands: ProviderCommand[] = [];
  persistence: ProviderPersistence | null = null;
  private readonly runtime: ProviderRuntime;
  private readonly connection: ProviderConnection;
  readonly id: string;
  private readonly providerSessionId: string;
  readonly restoration: "core" | "parent";
  readonly parentSessionId: string | null;
  readonly openedAfterReady: boolean;

  constructor(input: {
    runtime: ProviderRuntime;
    connection: ProviderConnection;
    id: string;
    providerSessionId: string;
    restoration: "core" | "parent";
    parentSessionId: string | null;
    openedAfterReady: boolean;
  }) {
    this.runtime = input.runtime;
    this.connection = input.connection;
    this.id = input.id;
    this.providerSessionId = input.providerSessionId;
    this.restoration = input.restoration;
    this.parentSessionId = input.parentSessionId;
    this.openedAfterReady = input.openedAfterReady;
  }

  get providerId(): string {
    return this.providerSessionId;
  }

  get isReady(): boolean {
    return this.readyBoundaryIndex !== null;
  }

  markReadyBoundary(): void {
    if (this.readyBoundaryIndex === null) {
      this.readyBoundaryIndex = this.history.length;
    }
  }

  get negotiatedCapabilities(): readonly string[] {
    return this.capabilities;
  }

  onEvent(listener: (event: ProviderEvent) => void): () => void {
    // This buffer bridges session.open and adapter attachment. Once replayed,
    // the adapter owns history; retaining live cumulative snapshots is quadratic.
    this.historyClaimed = true;
    this.history.length = 0;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Delivers opening events buffered before `session.ready`, leaving post-ready events queued. */
  attachPreReady(listener: (event: ProviderEvent) => void): void {
    const count = this.readyBoundaryIndex ?? this.history.length;
    const preReady = this.history.splice(0, count);
    this.readyBoundaryIndex = 0;
    for (const event of preReady) listener(event);
    if (this.closedByProvider && this.history.length === 0) {
      this.historyClaimed = true;
    }
  }

  /** Delivers remaining buffered events, disposes the buffer, and subscribes while still open. */
  attach(listener: (event: ProviderEvent) => void): () => void {
    const buffered = this.history.splice(0);
    this.historyClaimed = true;
    for (const event of buffered) listener(event);
    if (this.closedByProvider) return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async prompt(
    prompt: ProviderPrompt,
  ): Promise<Extract<ProviderEvent, { type: "session.prompt_result" }>["result"]> {
    requireProviderCapabilities(this.capabilities, {
      type: "session.prompt",
      sessionId: this.providerSessionId,
      prompt,
    });
    this.assertLiveForRequest();
    const pending = deferred<Extract<ProviderEvent, { type: "session.prompt_result" }>>();
    this.prompts.set(prompt.clientMessageId, pending);
    try {
      await this.connection.send({
        type: "session.prompt",
        sessionId: this.providerSessionId,
        prompt,
      });
      return (await pending.promise).result;
    } catch (error) {
      if (this.runtimeFailure) throw this.runtimeFailure;
      if (this.terminal || this.runtime.isClosed) throw new StaleProviderSessionError(this.id);
      throw error;
    } finally {
      this.prompts.delete(prompt.clientMessageId);
    }
  }

  async canStopRuntime(): Promise<boolean> {
    if (
      this.terminal ||
      this.prompts.size ||
      this.activeTurnIds.size ||
      !this.capabilities.includes("session.can_stop_runtime")
    )
      return false;
    const event = await this.runtime.complete(
      {
        type: "session.can_stop_runtime",
        requestId: randomUUID(),
        sessionId: this.providerSessionId,
      },
      AbortSignal.timeout(10_000),
    );
    if (event.type !== "session.can_stop_runtime")
      throw new Error("Invalid runtime safety response");
    return event.canStop;
  }

  async configure(changes: ProviderConfigChanges): Promise<void> {
    this.assertLiveForRequest();
    const input: Extract<ProviderInput, { type: "session.configure" }> = {
      type: "session.configure",
      requestId: randomUUID(),
      sessionId: this.providerSessionId,
      changes,
    };
    requireProviderCapabilities(this.capabilities, input);
    await this.runtime.complete(input);
  }

  async respondToPermission(
    permissionId: string,
    response: Extract<ProviderInput, { type: "session.permission" }>["response"],
  ): Promise<void> {
    const input: Extract<ProviderInput, { type: "session.permission" }> = {
      type: "session.permission",
      sessionId: this.providerSessionId,
      permissionId,
      response,
    };
    requireProviderCapabilities(this.capabilities, input);
    await this.connection.send(input);
  }

  async revert(token: ProviderInput & { type: "session.revert" }): Promise<void> {
    const input = { ...token, sessionId: this.providerSessionId };
    requireProviderCapabilities(this.capabilities, input);
    await this.runtime.complete(input);
  }

  async interrupt(): Promise<void> {
    await this.runtime.complete({
      type: "session.interrupt",
      requestId: randomUUID(),
      sessionId: this.providerSessionId,
    });
  }

  async close(): Promise<void> {
    this.history.length = 0;
    if (this.restoration === "parent" || this.closedByProvider) {
      this.runtime.removeSession(this.id, this.providerSessionId);
      return;
    }
    this.closePromise ??= this.closeNativeSession().catch((error) => {
      this.closePromise = null;
      throw error;
    });
    await this.closePromise;
  }

  /**
   * A session whose close failed may still own a running provider process. Requests fail as stale
   * so the caller reloads, and the reload retries the close before it opens a replacement.
   */
  private assertLiveForRequest(): void {
    if (this.terminal) throw new StaleProviderSessionError(this.id);
    if (this.closeFailure) {
      throw new StaleProviderSessionError(
        this.id,
        `after close failed: ${this.closeFailure.message}`,
      );
    }
  }

  private async closeNativeSession(): Promise<void> {
    try {
      await this.runtime.complete({
        type: "session.close",
        requestId: randomUUID(),
        sessionId: this.providerSessionId,
      });
    } catch (error) {
      if (!this.runtime.isClosed) {
        this.closeFailure = error instanceof Error ? error : new Error(String(error));
        throw error;
      }
    }
    this.closeFailure = null;
    // A failed close still needs its routing for a subsequent session.closed ack.
    this.runtime.removeSession(this.id, this.providerSessionId);
  }

  beginOpen(requestId: string): Promise<void> {
    const pending = deferred<void>();
    this.openRequest = { requestId, deferred: pending };
    return pending.promise;
  }

  requestFailed(event: Extract<ProviderEvent, { type: "request.failed" }>): void {
    if (this.openRequest?.requestId === event.requestId) {
      this.openRequest.deferred.reject(providerError(event.error));
      this.openRequest = null;
      this.runtime.discardPendingOpenDescendants(this);
    }
  }

  accept(event: ProviderEvent): void {
    if (event.type === "session.opened") {
      event = { ...event, capabilities: this.normalizeSessionCapabilities(event.capabilities) };
    }
    if (event.type === "session.opened") {
      this.capabilities = [...event.capabilities];
      this.persistence = this.restoration === "core" ? (event.persistence ?? null) : null;
      return;
    }
    const openRequest = this.openRequest;
    if (
      event.type === "session.ready" &&
      openRequest &&
      openRequest.requestId === event.requestId
    ) {
      this.openRequest = null;
      this.runtime.releasePendingOpenDescendants(this);
      this.runtime.markSessionTreeReady(this.id);
      openRequest.deferred.resolve();
      return;
    }
    if (event.type === "session.prompt_result") {
      if (event.result.type === "turn") this.activeTurnIds.add(event.result.turnId);
      this.prompts.get(event.clientMessageId)?.resolve(event);
      return;
    }
    if (event.type === "session.runtime_failed" || event.type === "session.closed") {
      if (event.type === "session.closed") this.closedByProvider = true;
      if (this.terminal) return;
      this.terminal = true;
      const runtimeError =
        event.type === "session.runtime_failed" ? new Error(event.error.message) : null;
      if (runtimeError) this.runtimeFailure = runtimeError;
      this.publish(event);
      this.rejectPending(
        runtimeError ?? new Error(event.error?.message ?? `Provider session ${this.id} closed`),
      );
      return;
    }
    this.publish(event);
  }

  hasPendingOpen(): boolean {
    return this.openRequest !== null;
  }

  connectionClosed(error = new Error("Provider connection closed")): void {
    // Closing fails only an interrupted turn. An idle session goes stale, and its next prompt
    // reopens it from persistence.
    if (!this.terminal && this.activeTurnIds.size > 0) {
      this.publish({
        type: "session.runtime_failed",
        sessionId: this.id,
        error: { message: error.message },
      });
    }
    this.terminal = true;
    this.rejectPending(error);
  }

  private rejectPending(error: Error): void {
    const openRequest = this.openRequest;
    this.openRequest = null;
    openRequest?.deferred.reject(error);
    this.runtime.discardPendingOpenDescendants(this);
    for (const prompt of this.prompts.values()) prompt.reject(error);
    this.prompts.clear();
  }

  private normalizeSessionCapabilities(capabilities: readonly string[]): ProviderCapability[] {
    const known = PROVIDER_CAPABILITIES.filter((capability) => capabilities.includes(capability));
    for (const capability of known) {
      if (!this.connection.capabilities.includes(capability)) {
        throw new Error(`Provider session selected unoffered capability ${capability}`);
      }
    }
    return known;
  }

  private publish(event: ProviderEvent): void {
    if (event.type === "session.turn") {
      if (event.state === "started") this.activeTurnIds.add(event.turnId);
      else this.activeTurnIds.delete(event.turnId);
    }
    if (event.type === "session.config") this.config = event.config;
    if (event.type === "session.commands") this.commands = [...event.commands];
    if (event.type === "session.persistence" && this.restoration === "core") {
      this.persistence = event.persistence;
    }
    if (!this.historyClaimed) this.history.push(event);
    for (const listener of this.listeners) listener(event);
  }
}

function normalizeConnection(connection: ProviderConnection): ProviderConnection {
  const capabilities = PROVIDER_CAPABILITIES.filter((capability) =>
    connection.capabilities.includes(capability),
  );
  return {
    version: connection.version,
    capabilities,
    send: (input) => connection.send(ProviderInputSchema.parse(input)),
    onEvent: (listener) =>
      connection.onEvent((event) => {
        // An event kind this daemon does not know is dropped; the connection stays open.
        const parsed = parseProviderEvent(event);
        if (parsed) listener(parsed);
      }),
    close: () => connection.close(),
  };
}

/**
 * A plugin's registration as the daemon holds it. Instance hooks that run in the plugin's worker
 * process arrive as the metadata the worker declared and a way to call it, not as functions.
 */
export type HostedProviderRegistration =
  | (ProviderRegistration & { workerInstance?: undefined })
  | (Omit<ProviderRegistration, "command" | "instance"> & {
      command: NonNullable<ProviderRegistration["command"]>;
      /** The hooks run in the worker, so the registration holds no hook functions of its own. */
      instance?: undefined;
      workerInstance: { metadata: WorkerInstanceMetadata; call: WorkerInstanceCall };
    });

interface AdaptedPluginProvider {
  registration: HostedProviderRegistration;
  client: PluginAgentClient;
  definition: RegisteredProviderDefinition;
  clients: Set<PluginAgentClient>;
}

/** Owns the complete plugin-provider adaptation behind the existing core provider boundary. */
export class PluginAgentClientRegistry {
  private readonly providers = new Map<string, AdaptedPluginProvider>();

  constructor(private readonly logger: Logger) {}

  replace(registrations: readonly HostedProviderRegistration[]): void {
    const incoming = new Map<string, HostedProviderRegistration>();
    for (const registration of registrations) {
      if (incoming.has(registration.id)) {
        throw new Error(`Duplicate plugin provider ID: ${registration.id}`);
      }
      incoming.set(registration.id, registration);
    }

    for (const [id, adapted] of this.providers) {
      if (incoming.get(id) === adapted.registration) continue;
      this.providers.delete(id);
      void Promise.all([...adapted.clients].map((client) => client.shutdown())).catch((error) => {
        this.logger.warn({ err: error, provider: id }, "Failed to stop plugin provider");
      });
    }

    for (const [id, registration] of incoming) {
      if (this.providers.has(id)) continue;
      const clients = new Set<PluginAgentClient>();
      const release = (replaced: PluginAgentClient) => {
        clients.delete(replaced);
        replaced.shutdown().catch((error: unknown) => {
          this.logger.warn({ err: error, provider: id }, "Failed to stop a replaced client");
        });
      };
      const createClient = (runtimeSettings?: ProviderRuntimeSettings) => {
        const created = new PluginAgentClient(registration, release, runtimeSettings);
        clients.add(created);
        return created;
      };
      const client = createClient();
      const definition = createPluginProviderDefinition(registration, (_logger, runtimeSettings) =>
        createClient(runtimeSettings),
      );
      this.providers.set(id, { registration, client, definition, clients });
    }
  }

  definitions(): Record<string, RegisteredProviderDefinition> {
    return Object.fromEntries(
      [...this.providers].map(([id, provider]) => [id, provider.definition]),
    );
  }

  clients(): Record<string, AgentClient> {
    return Object.fromEntries([...this.providers].map(([id, provider]) => [id, provider.client]));
  }

  has(provider: string): boolean {
    return this.providers.has(provider);
  }

  async shutdown(): Promise<void> {
    const providers = [...this.providers.values()];
    this.providers.clear();
    await Promise.all(
      providers.flatMap(({ clients }) => [...clients].map((client) => client.shutdown())),
    );
  }
}

function createPluginProviderDefinition(
  registration: HostedProviderRegistration,
  createClient: RegisteredProviderDefinition["createClient"],
): RegisteredProviderDefinition {
  return {
    id: registration.id,
    label: registration.label,
    description: registration.description ?? `Plugin provider ${registration.label}`,
    iconSvg: registration.icon,
    docsUrl: registration.docsUrl,
    requiresConfiguration: registration.requiresConfiguration,
    catalogRefresh: registration.catalogRefresh,
    authentication: registration.authentication,
    defaultModeId: null,
    modes: [],
    supportsLaunchWrap: registration.launchWrap === true,
    ...instancePortFactory(registration),
    createClient,
  };
}

interface PendingChild {
  session: ProviderRuntimeSession;
  opened: Extract<ProviderEvent, { type: "session.opened" }>;
}

function instancePortFactory(
  registration: HostedProviderRegistration,
): Pick<RegisteredProviderDefinition, "createInstancePort"> {
  const { workerInstance, instance } = registration;
  if (workerInstance) {
    return {
      createInstancePort: (input) => createWorkerInstancePort({ ...input, ...workerInstance }),
    };
  }
  if (instance) {
    return {
      createInstancePort: (input) => createInProcessInstancePort({ ...input, hooks: instance }),
    };
  }
  return {};
}

class PluginAgentClient implements AgentClient {
  readonly provider: string;
  private readonly label: string;
  private readonly runtime: ProviderRuntime;
  private readonly rootsBySession = new Map<string, PluginAgentSession>();
  // A session stays live across a rewind, while it has no root between its old and new binding.
  private readonly liveSessions = new Set<PluginAgentSession>();
  private readonly pendingChildren: PendingChild[] = [];
  private openingSessions = 0;
  private retirement: "in service" | "awaiting idle" | "released" = "in service";

  readonly catalogRefresh?: ProviderCatalogRefreshMode;
  readonly getCatalogCacheKey?: AgentClient["getCatalogCacheKey"];
  readonly installation?: AgentClientInstallation;
  readonly supportsLaunchWrap: boolean;

  constructor(
    registration: ProviderRegistration,
    /** Stops this client and forgets it, once it is retired and idle. */
    private readonly release: (client: PluginAgentClient) => void,
    runtimeSettings?: ProviderRuntimeSettings,
  ) {
    this.provider = registration.id;
    this.label = registration.label;
    this.catalogRefresh = registration.catalogRefresh;
    this.supportsLaunchWrap = registration.launchWrap === true;
    this.runtime = new ProviderRuntime(registration, runtimeSettings);
    if (registration.getCatalogCacheKey)
      this.getCatalogCacheKey = (options) => this.runtime.catalogCacheKey(options);
    const installation = registration.installation;
    if (installation)
      this.installation = {
        installUrl: installation.installUrl,
        updateUrl: installation.updateUrl,
        inspect: installation.inspect
          ? ({ signal }) => this.runtime.inspectInstallation(signal)
          : undefined,
        checkForUpdates: installation.checkForUpdates
          ? (context) => this.runtime.checkForUpdates(context)
          : undefined,
        update: installation.update ? (context) => this.runtime.update(context) : undefined,
      };
    this.runtime.onSessionOpened((session, opened) => this.acceptChild(session, opened));
  }

  resolveUsageLaunch() {
    return this.runtime.resolveUsageLaunch();
  }

  get capabilities(): AgentCapabilityFlags {
    const capabilities = agentCapabilities(this.runtime.negotiatedCapabilities);
    if (this.runtime.canProbeSessionListing) capabilities.supportsSessionListing = true;
    return capabilities;
  }

  async requireLaunchWrap(): Promise<void> {
    if (!(await this.runtime.connectedCapabilities()).includes("session.launch_wrap")) {
      throw new LaunchWrapUnsupportedError(
        this.provider,
        `Provider '${this.provider}' declares launch wrap support, but its connection does not offer session.launch_wrap`,
      );
    }
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession> {
    return await this.openSession({
      config,
      launchContext,
      history: "skip",
      persist: options?.persistSession !== false,
    });
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    if (!overrides?.cwd) {
      throw new Error(`Plugin provider '${this.provider}' requires cwd to resume a session`);
    }
    return await this.openSession({
      config: { ...overrides, provider: this.provider, cwd: overrides.cwd },
      launchContext,
      persistence: decodePersistence(handle),
      history: "replay",
      persist: true,
    });
  }

  async fetchCatalog(
    options: FetchCatalogOptions,
    context?: ProviderRefreshContext,
  ): Promise<ProviderCatalog> {
    const catalog = await this.runtime.catalog(
      options.scope === "workspace" ? options.cwd : undefined,
      context?.signal,
    );
    return {
      models: catalog.models.map((model) =>
        mapModel(
          this.provider,
          model,
          catalog.defaultModel,
          catalog.thinkingOptions,
          catalog.defaultThinkingOption,
        ),
      ),
      modes: catalog.modes.map((mode) => ({ ...mode })),
      defaultModeId: catalog.defaultMode,
    };
  }

  async isAvailable(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    return await this.runtime.isAvailable();
  }

  async checkAvailability(signal?: AbortSignal): Promise<AgentClientAvailability> {
    signal?.throwIfAborted();
    return await this.runtime.checkAvailability();
  }

  async getCatalogBinaryFingerprint(): Promise<string | undefined> {
    return await this.runtime.binaryFingerprint();
  }

  async getDiagnostic(context: AgentClientDiagnosticContext): Promise<{ diagnostic: string }> {
    const [rows, status] = await Promise.all([
      this.runtime.launchDiagnosticRows(context),
      this.runtime.status(),
    ]);
    const report = [formatProviderDiagnostic(this.label, rows)];
    if (!status.available) report.push(`  Error: ${status.diagnostic}`);
    // An available provider adds its own rows, one per line.
    else if (status.diagnostic) {
      for (const line of status.diagnostic.split("\n")) {
        if (line.trim()) report.push(`  ${line.trim()}`);
      }
    }
    return { diagnostic: report.join("\n") };
  }

  async listImportableSessions(
    options: ListImportableSessionsOptions = {},
  ): Promise<ImportableProviderSession[]> {
    const sessions = await this.runtime.listSessions({
      query: options.query,
      cwd: options.cwd,
      limit: options.limit,
    });
    return sessions.map((session) => ({
      providerHandleId: encodePersistence(session.persistence),
      cwd: session.cwd,
      title: session.title ?? null,
      firstPromptPreview: null,
      lastPromptPreview: session.description ?? null,
      lastActivityAt: parseProviderDate(session.updatedAt),
    }));
  }

  async importSession(
    input: ImportProviderSessionInput,
    context: ImportProviderSessionContext,
  ): Promise<ImportedProviderSession> {
    const session = await this.openSession({
      config: { ...context.config, provider: this.provider, cwd: input.cwd },
      launchContext: context.launchContext,
      persistence: decodePersistenceId(input.providerHandleId),
      history: "replay",
      persist: true,
    });
    const persistence = session.describePersistence();
    if (!persistence) throw new Error(`Plugin provider '${this.provider}' did not persist import`);
    return {
      session,
      config: { ...context.storedConfig, provider: this.provider, cwd: input.cwd },
      persistence,
      ...session.importedHistory(),
    };
  }

  async archiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    await this.runtime.archive(decodePersistence(handle));
  }

  async unarchiveNativeSession(handle: AgentPersistenceHandle): Promise<void> {
    await this.runtime.unarchive(decodePersistence(handle));
  }

  /** Sessions started on this client keep running; it is released with the last of them. */
  retire(): void {
    if (this.retirement !== "in service") return;
    this.retirement = "awaiting idle";
    this.releaseWhenIdle();
  }

  private releaseWhenIdle(): void {
    if (this.retirement !== "awaiting idle" || this.openingSessions > 0) return;
    if (this.liveSessions.size > 0 || this.pendingChildren.length > 0) return;
    this.retirement = "released";
    this.release(this);
  }

  async shutdown(): Promise<void> {
    await this.runtime.close();
  }

  private async openSession(input: {
    config: AgentSessionConfig;
    launchContext?: AgentLaunchContext;
    persistence?: ProviderPersistence;
    history: "replay" | "skip";
    persist: boolean;
  }): Promise<PluginAgentSession> {
    const sessionId = randomUUID();
    this.openingSessions += 1;
    let bridge: ProviderRuntimeSession;
    try {
      bridge = await this.runtime.openSession({
        sessionId,
        config: mapSessionConfig(input.config, input.launchContext, input.persist),
        persistence: input.persistence,
        history: input.history,
      });
    } catch (error) {
      // No session will close to signal idleness, so a replaced client must be released here.
      this.openingSessions -= 1;
      this.releaseWhenIdle();
      throw error;
    }
    this.openingSessions -= 1;
    const forget = () => {
      for (const [id, owner] of this.rootsBySession) {
        if (owner === session) this.rootsBySession.delete(id);
      }
    };
    const bind = (next: ProviderRuntimeSession) => {
      this.rootsBySession.set(next.id, session);
      this.attachPendingChildren();
    };
    const config = mapSessionConfig(input.config, input.launchContext, input.persist);
    const session = new PluginAgentSession(
      this.provider,
      bridge,
      () => {
        forget();
        this.liveSessions.delete(session);
        this.releaseWhenIdle();
      },
      async (persistence, state, options) => {
        forget();
        return await this.runtime.openSession({
          sessionId: randomUUID(),
          config: {
            ...config,
            model: state.model,
            mode: state.mode,
            thinkingOption: state.thinkingOption,
            settings: options,
            providerOptions: options,
          },
          persistence,
          history: "replay",
        });
      },
      bind,
      (childSessionId) => {
        this.rootsBySession.delete(childSessionId);
      },
      config.settings,
      this.runtime.connectedLaunch
        ? {
            ...this.runtime.connectedLaunch,
            env: stripAgentIdentityEnv({ ...this.runtime.connectedLaunch.env, ...config.env }),
          }
        : undefined,
    );
    this.liveSessions.add(session);
    this.rootsBySession.set(bridge.id, session);
    this.attachPendingChildren({ preReadyOnly: true });
    session.finishInitialOpen();
    this.finishPostReadyChildren(session);
    return session;
  }

  private acceptChild(
    session: ProviderRuntimeSession,
    opened: Extract<ProviderEvent, { type: "session.opened" }>,
  ): void {
    const root = opened.parentSessionId
      ? this.rootsBySession.get(opened.parentSessionId)
      : undefined;
    if (!root) {
      this.pendingChildren.push({ session, opened });
      return;
    }
    const closedDuringAttach: ClosedAttachedChild[] = [];
    this.attachChildToRoot({ root, session, opened, closedDuringAttach, deferLive: false });
    this.drainPendingChildren({ closedDuringAttach, preReadyOnly: false });
    this.pruneClosedAttachedChildren(closedDuringAttach);
  }

  private attachChildToRoot(input: {
    root: PluginAgentSession;
    session: ProviderRuntimeSession;
    opened: Extract<ProviderEvent, { type: "session.opened" }>;
    closedDuringAttach: ClosedAttachedChild[];
    deferLive: boolean;
  }): void {
    const isOpen = input.root.attachChild({
      child: input.session,
      opened: input.opened,
      deferLive: input.deferLive,
    });
    this.rootsBySession.set(input.session.id, input.root);
    if (!isOpen) {
      input.closedDuringAttach.push({ root: input.root, sessionId: input.session.id });
    }
  }

  private attachPendingChildren(input: { preReadyOnly?: boolean } = {}): void {
    const closedDuringAttach: ClosedAttachedChild[] = [];
    this.drainPendingChildren({
      closedDuringAttach,
      preReadyOnly: input.preReadyOnly === true,
    });
    this.pruneClosedAttachedChildren(closedDuringAttach);
  }

  private finishPostReadyChildren(session: PluginAgentSession): void {
    const closedDuringAttach: ClosedAttachedChild[] = [];
    session.activatePostReadyChildren(closedDuringAttach);
    this.drainPendingChildren({ closedDuringAttach, preReadyOnly: false });
    this.pruneClosedAttachedChildren(closedDuringAttach);
  }

  private drainPendingChildren(input: {
    closedDuringAttach: ClosedAttachedChild[];
    preReadyOnly: boolean;
  }): void {
    let attached = true;
    while (attached) {
      attached = false;
      for (let index = 0; index < this.pendingChildren.length; ) {
        const pending = this.pendingChildren[index];
        if (input.preReadyOnly && pending.session.openedAfterReady) {
          index += 1;
          continue;
        }
        const root = pending.opened.parentSessionId
          ? this.rootsBySession.get(pending.opened.parentSessionId)
          : undefined;
        if (!root) {
          index += 1;
          continue;
        }
        this.pendingChildren.splice(index, 1);
        this.attachChildToRoot({
          root,
          session: pending.session,
          opened: pending.opened,
          closedDuringAttach: input.closedDuringAttach,
          deferLive: input.preReadyOnly,
        });
        attached = true;
      }
    }
  }

  private pruneClosedAttachedChildren(closedDuringAttach: readonly ClosedAttachedChild[]): void {
    for (const entry of closedDuringAttach) {
      this.rootsBySession.delete(entry.sessionId);
      entry.root.pruneClosedChildIdentity(entry.sessionId);
    }
  }
}

interface ClosedAttachedChild {
  root: PluginAgentSession;
  sessionId: string;
}

interface PendingPostReadyChild {
  session: ProviderRuntimeSession;
  childId: string;
  snapshots: Map<string, TimelineTextSnapshot>;
}

interface TimelineTextSnapshot {
  type: "assistant_message" | "reasoning" | "user_message";
  text: string;
}

function isTextSnapshotItem(
  item: ProviderTimelineItem,
): item is Extract<ProviderTimelineItem, { type: TimelineTextSnapshot["type"] }> {
  return (
    item.type === "assistant_message" || item.type === "reasoning" || item.type === "user_message"
  );
}

class PluginAgentSession implements AgentSession {
  readonly initialTimeline: ImportedProviderSession["timeline"];
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();
  private readonly history = new PluginSessionHistory();
  private readonly pendingPermissions = new Map<
    string,
    { request: AgentPermissionRequest; turnId: string | undefined }
  >();
  private readonly permissionResponses = new Map<string, AgentPermissionResponse>();
  private readonly revertTokens = new Map<string, ProviderTimelineItem["revertToken"]>();
  private readonly timelineSnapshots = new Map<string, TimelineTextSnapshot>();
  private readonly subagentIdsBySession = new Map<string, string | null>();
  private readonly children = new Map<
    string,
    { session: ProviderRuntimeSession; childId: string; unsubscribe: () => void }
  >();
  private readonly childSnapshots = new Map<string, Map<string, TimelineTextSnapshot>>();
  private readonly childStatuses = new Map<string, ProviderSubsessionStatus>();
  private replayedSubagentEvents: Extract<AgentStreamEvent, { type: "provider_subagent" }>[] = [];
  private readonly pendingPostReadyChildren: PendingPostReadyChild[] = [];
  private readonly pendingLiveSubagentEvents: Extract<
    AgentStreamEvent,
    { type: "provider_subagent" }
  >[] = [];
  private initialOpenComplete = false;
  private unsubscribe: (() => void) | null = null;
  /** How the opened session differs from the options it was given. */
  readonly openOptionsPatch: Record<string, JsonValue>;
  private knownOptions: Record<string, JsonValue> = {};
  // The options a reopened session starts with: what it launched with, then every value the
  // plugin reported or was given, minus every key that was reset.
  private readonly committedOptions: Record<string, JsonValue>;
  /** While `applyOptions` waits on the plugin, its `session.config` answers that call. */
  private applyingOptions = false;
  private currentTurnId: string | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private heldDuringClose: AgentStreamEvent[] | null = null;
  private replay: {
    persistence: ProviderPersistence;
    config: ProviderConfigState;
    messageId: string;
    scope: "conversation" | "both";
    closed: boolean;
  } | null = null;
  private replaying: Promise<void> | null = null;

  constructor(
    readonly provider: string,
    private bridge: ProviderRuntimeSession,
    private readonly onClose: () => void,
    private readonly reopen: (
      persistence: ProviderPersistence,
      state: ProviderConfigState,
      options: Readonly<Record<string, JsonValue>>,
    ) => Promise<ProviderRuntimeSession>,
    private readonly onBind: (bridge: ProviderRuntimeSession) => void,
    private readonly onChildClosed: (childSessionId: string) => void,
    givenOptions: Readonly<Record<string, JsonValue>>,
    private readonly usageLaunch: ProviderLaunch | undefined,
  ) {
    this.subagentIdsBySession.set(bridge.id, null);
    // Every setting the session opened with that was not given, including ones nobody set.
    this.committedOptions = { ...givenOptions };
    this.openOptionsPatch = this.optionDifferences(givenOptions);
    this.commitOptions();
    for (const event of bridge.history) this.accept(event, false);
    // Opening notices arrive before the manager subscribes to the session.
    // Commit them on registration and replay the same timestamps from history.
    this.initialTimeline = this.timelineHistory().filter(
      (entry) => entry.item.type === "notification",
    );
    this.unsubscribe = bridge.onEvent((event) => this.accept(event, true));
  }

  usageSession() {
    if (this.closed || !this.usageLaunch) return null;
    return {
      provider: this.provider,
      model: this.bridge.config.model,
      env: this.usageLaunch.env,
      launch: this.usageLaunch,
      sessionKey: this.bridge.id,
    };
  }

  get id(): string {
    return this.describePersistence()?.sessionId ?? this.bridge.id;
  }

  get capabilities(): AgentCapabilityFlags {
    const capabilities = agentCapabilities(this.bridge.negotiatedCapabilities);
    const resumable = this.canReplayHistory;
    return {
      ...capabilities,
      supportsRewindConversation: capabilities.supportsRewindConversation && resumable,
      supportsRewindBoth: capabilities.supportsRewindBoth && resumable,
    };
  }

  get controls(): AgentOptionControl[] {
    return readPluginOptionState(this.bridge.config).controls;
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    return await runProviderTurn({
      prompt,
      runOptions: options,
      startTurn: (nextPrompt, nextOptions) => this.startTurn(nextPrompt, nextOptions),
      subscribe: (callback) => this.subscribe(callback),
      getSessionId: () => this.id,
    });
  }

  /**
   * A provider that negotiated prompt.output_schema enforces the schema itself. Any other provider
   * still gets the turn: callers put the schema in the prompt text and validate the reply, as they
   * do for every provider that has no native structured output.
   */
  private nativeOutputSchema(outputSchema: AgentRunOptions["outputSchema"]) {
    if (outputSchema === undefined) return {};
    if (!this.bridge.negotiatedCapabilities.includes("prompt.output_schema")) return {};
    return { outputSchema: toJsonValue(outputSchema, "output schema") };
  }

  async startTurn(
    prompt: AgentPromptInput,
    options: AgentRunOptions = {},
  ): Promise<{ turnId: string }> {
    this.assertReplayComplete();
    const clientMessageId = options.clientMessageId ?? randomUUID();
    const result = await this.bridge.prompt({
      clientMessageId,
      delivery: "auto",
      input: mapPromptInput(prompt, this.bridge.commands),
      ...this.nativeOutputSchema(options.outputSchema),
    });
    if (result.type === "failed") throw providerError(result.error);
    if (result.type === "turn" || result.type === "steer") return { turnId: result.turnId };

    const turnId = `command-${clientMessageId}`;
    this.publish({ type: "turn_started", provider: this.provider, turnId });
    this.publish({ type: "turn_completed", provider: this.provider, turnId });
    return { turnId };
  }

  /** Offered only when the provider negotiated prompt.steer, so callers can ask before steering. */
  get steerActiveTurn():
    | ((prompt: AgentPromptInput, options: SteerActiveTurnOptions) => Promise<SteerResult>)
    | undefined {
    if (!this.bridge.negotiatedCapabilities.includes("prompt.steer")) return undefined;
    return (prompt, options) => this.steer(prompt, options);
  }

  private async steer(
    prompt: AgentPromptInput,
    options: SteerActiveTurnOptions,
  ): Promise<SteerResult> {
    this.assertReplayComplete();
    const result = await this.bridge.prompt({
      clientMessageId: options.clientMessageId ?? randomUUID(),
      delivery: "steer",
      input: { type: "message", content: mapPromptContent(prompt) },
      ...this.nativeOutputSchema(options.outputSchema),
      clearPendingPermissions: options.clearPendingPermissions,
    });
    return result.type === "steer" && result.turnId === options.expectedTurnId
      ? { status: "accepted" }
      : { status: "unavailable" };
  }

  finishInitialOpen(): void {
    this.replayedSubagentEvents = this.history
      .read(this.provider)
      .filter(
        (event): event is Extract<AgentStreamEvent, { type: "provider_subagent" }> =>
          event.type === "provider_subagent",
      );
    this.initialOpenComplete = true;
  }

  replayedSubagents(): Extract<AgentStreamEvent, { type: "provider_subagent" }>[] {
    return [...this.replayedSubagentEvents];
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(callback);
    if (this.pendingLiveSubagentEvents.length > 0) {
      const pending = this.pendingLiveSubagentEvents.splice(0);
      for (const event of pending) callback(event);
    }
    return () => this.listeners.delete(callback);
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    await this.ensureReplay();
    for (const event of this.history.read(this.provider)) yield event;
  }

  get canStopRuntime(): (() => Promise<boolean>) | undefined {
    if (!this.bridge.negotiatedCapabilities.includes("session.can_stop_runtime")) return undefined;
    return () => this.bridge.canStopRuntime();
  }

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.bridge.config.model ?? null,
      modeId: this.bridge.config.mode ?? null,
      thinkingOptionId: this.bridge.config.thinkingOption ?? null,
    };
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return this.bridge.config.modes.map((mode) => ({ ...mode }));
  }

  async getCurrentMode(): Promise<string | null> {
    return this.bridge.config.mode ?? null;
  }

  async setMode(modeId: string): Promise<void> {
    this.assertReplayComplete();
    await this.bridge.configure({ mode: modeId });
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return Array.from(this.pendingPermissions.values(), (entry) => entry.request);
  }

  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    this.permissionResponses.set(requestId, response);
    try {
      await this.bridge.respondToPermission(
        requestId,
        toJsonValue(response, "permission response") as Extract<
          ProviderInput,
          { type: "session.permission" }
        >["response"],
      );
    } catch (error) {
      this.permissionResponses.delete(requestId);
      throw error;
    }
  }

  describePersistence(): AgentPersistenceHandle | null {
    return this.bridge.persistence
      ? persistenceHandle(this.provider, this.bridge.persistence)
      : null;
  }

  async interrupt(): Promise<void> {
    await this.bridge.interrupt();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (!this.closePromise) {
      this.heldDuringClose = [];
      this.closePromise = this.closeInternal().catch((error) => {
        this.closePromise = null;
        this.releaseHeldEvents();
        throw error;
      });
    }
    await this.closePromise;
  }

  // The session stays bound until the provider confirms it released the native session, so a
  // failed close can be retried. Events the provider sends while closing are teardown noise when
  // the close succeeds, and are real history when it fails, so they wait for the outcome.
  private async closeInternal(): Promise<void> {
    await this.replaying?.catch(() => undefined);
    await this.bridge.close();
    const held = this.heldDuringClose ?? [];
    this.heldDuringClose = null;
    for (const event of held) {
      if (
        event.type === "permission_resolved" ||
        (event.type === "provider_subagent" && event.event.type === "upsert")
      ) {
        this.emit(event);
      }
    }
    this.settleActiveChildrenOnDisconnect();
    await this.clearBinding();
    this.replay = null;
    this.listeners.clear();
    this.onClose();
    this.closed = true;
  }

  private settleActiveChildrenOnDisconnect(): void {
    for (const [childSessionId, child] of this.children) {
      if (this.childStatuses.get(childSessionId) !== "running") continue;
      this.childStatuses.set(childSessionId, "completed");
      this.publish({
        type: "provider_subagent",
        provider: this.provider,
        event: {
          type: "upsert",
          id: child.childId,
          status: "completed",
          subtitle: "Disconnected",
        },
      });
    }
    for (const [permissionId, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(permissionId);
      this.permissionResponses.delete(permissionId);
      this.emit({
        type: "permission_resolved",
        provider: this.provider,
        requestId: permissionId,
        resolution: { behavior: "deny", message: "Session closed" },
        turnId: pending.turnId,
      });
    }
  }

  private releaseHeldEvents(): void {
    const held = this.heldDuringClose ?? [];
    this.heldDuringClose = null;
    for (const event of held) this.emit(event);
  }

  async listCommands(): Promise<AgentSlashCommand[]> {
    return this.bridge.commands.map((command) => ({
      ...command,
      argumentHint: command.argumentHint ?? "",
      kind: command.kind ?? "command",
    }));
  }

  async setModel(modelId: string | null): Promise<{ model: string | null }> {
    this.assertReplayComplete();
    await this.bridge.configure({ model: modelId });
    return { model: this.bridge.config.model ?? null };
  }

  async setThinkingOption(thinkingOptionId: string | null): Promise<void> {
    this.assertReplayComplete();
    await this.bridge.configure({ thinkingOption: thinkingOptionId });
  }

  /** The agent manager sends one apply at a time per session. */
  async applyOptions(options: ProviderOptions): Promise<Record<string, JsonValue>> {
    this.assertReplayComplete();
    const before = this.currentOptions();
    const { legacySettings } = readPluginOptionState(this.bridge.config);
    // The plugin applies every key it is given or rejects the whole request.
    const settings: Record<string, JsonValue> = {};
    for (const [id, value] of Object.entries(options)) {
      settings[id] = toJsonValue(value, `option '${id}'`);
    }
    if (Object.keys(settings).length === 0) return {};
    this.applyingOptions = true;
    try {
      // COMPAT(plugin-provider-settings): added in v0.15.0, remove after 2027-05-01. A plugin
      // reporting `settings` is sent the same keys under that name.
      await this.bridge.configure({
        providerOptions: settings,
        ...(legacySettings ? { settings } : {}),
      });
    } catch (error) {
      // Nothing is stored for a refused patch, so what the plugin moved is reported once the
      // call has ended.
      this.applyingOptions = false;
      for (const event of this.reportOptionChanges()) this.publish(event);
      throw error;
    } finally {
      this.applyingOptions = false;
    }
    // A requested key is a request, not a report: only a key the plugin reported before can be
    // one it has now dropped.
    const ended = this.optionChanges({ ...before, ...settings }, before);
    this.commitOptions(settings);
    return ended;
  }

  // Completing `session.revert` guarantees the plugin rewound to the supplied revert token. A
  // failed request or replay throws so the manager leaves the rewind open to settle on reload.
  async revertConversation(input: { messageId: string }): Promise<ConversationRewindCut> {
    await this.revert(input.messageId, "conversation");
    return { kind: "at_target" };
  }

  async revertFiles(input: { messageId: string }): Promise<void> {
    await this.revert(input.messageId, "files");
  }

  async revertBoth(input: { messageId: string }): Promise<ConversationRewindCut> {
    await this.revert(input.messageId, "both");
    return { kind: "at_target" };
  }

  timelineHistory(): ImportedProviderSession["timeline"] {
    return this.history
      .read(this.provider)
      .flatMap((event) =>
        event.type === "timeline" ? [{ item: event.item, timestamp: event.timestamp }] : [],
      );
  }

  importedHistory(): ReturnType<ImportedHistory["result"]> {
    const history = new ImportedHistory();
    for (const event of this.history.read(this.provider)) {
      if (event.type === "provider_subagent") continue;
      history.add(event);
    }
    for (const event of this.replayedSubagentEvents) {
      history.add(event);
    }
    return history.result();
  }

  attachChild(input: {
    child: ProviderRuntimeSession;
    opened: Extract<ProviderEvent, { type: "session.opened" }>;
    deferLive: boolean;
  }): boolean {
    const { child, opened, deferLive } = input;
    const parentSubagentId = opened.parentSessionId
      ? this.subagentIdsBySession.get(opened.parentSessionId)
      : undefined;
    if (parentSubagentId === undefined) {
      throw new Error(`Missing plugin child parent ${opened.parentSessionId}`);
    }
    const childId = opened.subagentId ?? child.providerId;
    const initialStatus = opened.status ?? "running";
    this.subagentIdsBySession.set(child.id, childId);
    this.childStatuses.set(child.id, initialStatus);
    this.publish({
      type: "provider_subagent",
      provider: this.provider,
      event: {
        type: "upsert",
        id: childId,
        parentSubagentId,
        ...(opened.toolCallId !== undefined ? { toolCallId: opened.toolCallId } : {}),
        ...(opened.title !== undefined ? { title: opened.title } : {}),
        ...(opened.description !== undefined ? { description: opened.description } : {}),
        status: initialStatus,
        ...(opened.subtitle !== undefined ? { subtitle: opened.subtitle } : {}),
        cwd: opened.cwd,
      },
    });
    const snapshots = new Map<string, TimelineTextSnapshot>();
    this.childSnapshots.set(child.id, snapshots);
    if (deferLive) {
      let childClosed = false;
      child.attachPreReady((event) => {
        if (
          this.acceptChildEvent({
            childSessionId: child.id,
            childId,
            event,
            snapshots,
            deferIdentityCleanup: true,
          })
        ) {
          childClosed = true;
        }
      });
      if (childClosed) return false;
      this.pendingPostReadyChildren.push({ session: child, childId, snapshots });
      return true;
    }
    return this.attachLiveChild({ session: child, childId, snapshots });
  }

  activatePostReadyChildren(closedDuringAttach: ClosedAttachedChild[]): void {
    for (const pending of this.pendingPostReadyChildren.splice(0)) {
      if (!this.attachLiveChild(pending)) {
        closedDuringAttach.push({ root: this, sessionId: pending.session.id });
      }
    }
  }

  private attachLiveChild(input: PendingPostReadyChild): boolean {
    const { session, childId, snapshots } = input;
    let childClosed = false;
    let attaching = true;
    const unsubscribe = session.attach((event) => {
      if (
        this.acceptChildEvent({
          childSessionId: session.id,
          childId,
          event,
          snapshots,
          deferIdentityCleanup: attaching,
        })
      ) {
        childClosed = true;
      }
    });
    attaching = false;
    if (childClosed) {
      unsubscribe();
      return false;
    }
    this.children.set(session.id, {
      session,
      childId,
      unsubscribe,
    });
    return true;
  }

  pruneClosedChildIdentity(childSessionId: string): void {
    if (!this.children.has(childSessionId)) {
      this.subagentIdsBySession.delete(childSessionId);
    }
  }

  private accept(event: ProviderEvent, live: boolean): void {
    if (live && (event.type === "session.runtime_failed" || event.type === "session.closed")) {
      this.settleActiveChildrenOnDisconnect();
    }
    const translated = this.translate(event);
    for (const next of translated) {
      this.history.push(next);
      if (live) this.emit(next);
    }
  }

  private translate(event: ProviderEvent): AgentStreamEvent[] {
    switch (event.type) {
      case "session.turn":
        return [this.translateTurn(event)];
      case "session.usage":
        return [
          {
            type: "usage_updated",
            provider: this.provider,
            usage: { ...event.usage },
            turnId: event.turnId,
          },
        ];
      case "session.metrics":
        return [
          {
            type: "session_metrics_updated",
            provider: this.provider,
            metrics: event.metrics.map((metric) => ({ ...metric })),
          },
        ];
      case "timeline.item":
        return this.translateTimeline(event);
      case "session.permission":
        return [this.translatePermission(event)];
      case "session.permission_resolved":
        return [this.translatePermissionResolution(event)];
      case "session.config":
        return this.translateConfig(event);
      case "session.notice":
        return this.translateNotice(event);
      case "session.runtime_failed":
        return [this.translateFailure(event.error)];
      case "session.closed":
        return event.error ? [this.translateFailure(event.error)] : [];
      default:
        return [];
    }
  }

  private translateTurn(event: Extract<ProviderEvent, { type: "session.turn" }>): AgentStreamEvent {
    if (event.state === "started") {
      this.currentTurnId = event.turnId;
      return { type: "turn_started", provider: this.provider, turnId: event.turnId };
    }
    if (this.currentTurnId === event.turnId) this.currentTurnId = null;
    if (event.state === "completed") {
      return {
        type: "turn_completed",
        provider: this.provider,
        turnId: event.turnId,
        ...(event.metrics ? { metrics: event.metrics.map((metric) => ({ ...metric })) } : {}),
      };
    }
    if (event.state === "canceled") {
      return {
        type: "turn_canceled",
        provider: this.provider,
        turnId: event.turnId,
        reason: event.error?.message ?? "Canceled by provider",
      };
    }
    return {
      type: "turn_failed",
      provider: this.provider,
      turnId: event.turnId,
      error: event.error?.message ?? "Provider turn failed",
      code: event.error?.code,
      diagnostic: event.error?.diagnostic,
    };
  }

  private translateTimeline(
    event: Extract<ProviderEvent, { type: "timeline.item" }>,
  ): AgentStreamEvent[] {
    const item = mapTimelineItem(event.item, this.timelineSnapshots, this.revertTokens);
    return item
      ? [
          {
            type: "timeline",
            provider: this.provider,
            item,
            turnId: this.currentTurnId ?? undefined,
            timestamp: event.timestamp,
          },
        ]
      : [];
  }

  private translatePermission(
    event: Extract<ProviderEvent, { type: "session.permission" }>,
  ): AgentStreamEvent {
    const request: AgentPermissionRequest = { ...event.request, provider: this.provider };
    // Explicit null marks non-turn/child scope; omitted inherits currentTurnId for legacy plugins.
    let turnId: string | undefined;
    if (event.turnId === null) {
      turnId = undefined;
    } else if (event.turnId !== undefined) {
      turnId = event.turnId;
    } else {
      turnId = this.currentTurnId ?? undefined;
    }
    this.pendingPermissions.set(request.id, { request, turnId });
    return {
      type: "permission_requested",
      provider: this.provider,
      request,
      turnId,
    };
  }

  private translatePermissionResolution(
    event: Extract<ProviderEvent, { type: "session.permission_resolved" }>,
  ): AgentStreamEvent {
    const turnId = this.pendingPermissions.get(event.permissionId)?.turnId;
    this.pendingPermissions.delete(event.permissionId);
    const resolution = this.permissionResponses.get(event.permissionId) ?? {
      behavior: "deny" as const,
      message: "Resolved by provider",
    };
    this.permissionResponses.delete(event.permissionId);
    return {
      type: "permission_resolved",
      provider: this.provider,
      requestId: event.permissionId,
      resolution,
      turnId,
    };
  }

  private currentOptions(): Record<string, JsonValue> {
    return readPluginOptionState(this.bridge.config).options;
  }

  /** Options whose value differs from `known`: the plugin's own change or its opening state. */
  private optionDifferences(known: Readonly<Record<string, JsonValue>>): Record<string, JsonValue> {
    const patch: Record<string, JsonValue> = {};
    for (const [id, value] of Object.entries(this.currentOptions())) {
      if (!isDeepStrictEqual(known[id], value)) patch[id] = value;
    }
    return patch;
  }

  /**
   * Settle the options a reopened session starts with: what is committed, then the request the
   * plugin accepted, then what it reported back. A key it reported before and no longer reports
   * was reset.
   */
  private commitOptions(accepted: Readonly<Record<string, JsonValue>> = {}): void {
    for (const [id, value] of Object.entries(accepted)) {
      if (value === null) delete this.committedOptions[id];
      else this.committedOptions[id] = value;
    }
    const current = this.currentOptions();
    for (const id of Object.keys(this.knownOptions)) {
      if (!(id in current)) delete this.committedOptions[id];
    }
    Object.assign(this.committedOptions, current);
    this.knownOptions = current;
  }

  /**
   * What changed against the options `known` to be set: values that differ, and `null` for a key
   * in `reported` that the plugin no longer reports, which went back to its default.
   */
  private optionChanges(
    known: Readonly<Record<string, JsonValue>>,
    reported: Readonly<Record<string, JsonValue>>,
  ): Record<string, JsonValue> {
    const patch = this.optionDifferences(known);
    const current = this.currentOptions();
    for (const id of Object.keys(reported)) {
      if (known[id] !== null && !(id in current)) patch[id] = null;
    }
    return patch;
  }

  private reportOptionChanges(): AgentStreamEvent[] {
    if (this.applyingOptions) return [];
    const patch = this.optionChanges(this.knownOptions, this.knownOptions);
    if (Object.keys(patch).length === 0) return [];
    this.commitOptions();
    return [{ type: "options_changed", provider: this.provider, patch }];
  }

  private translateConfig(
    event: Extract<ProviderEvent, { type: "session.config" }>,
  ): AgentStreamEvent[] {
    return [
      ...this.reportOptionChanges(),
      {
        type: "mode_changed",
        provider: this.provider,
        currentModeId: event.config.mode ?? null,
        availableModes: event.config.modes.map((mode) => ({ ...mode })),
      },
      {
        type: "model_changed",
        provider: this.provider,
        runtimeInfo: {
          provider: this.provider,
          sessionId: this.id,
          model: event.config.model ?? null,
          modeId: event.config.mode ?? null,
          thinkingOptionId: event.config.thinkingOption ?? null,
        },
      },
      {
        type: "thinking_option_changed",
        provider: this.provider,
        thinkingOptionId: event.config.thinkingOption ?? null,
      },
    ];
  }

  private translateNotice(
    event: Extract<ProviderEvent, { type: "session.notice" }>,
  ): AgentStreamEvent[] {
    if (event.notice.dismissed) return [];
    return [
      {
        type: "timeline",
        provider: this.provider,
        timestamp: new Date().toISOString(),
        item: {
          type: "notification",
          level: event.notice.severity,
          message: [event.notice.title, event.notice.description].filter(Boolean).join("\n"),
        },
        turnId: this.currentTurnId ?? undefined,
      },
    ];
  }

  private translateFailure(error: ProviderError): AgentStreamEvent {
    return {
      type: "turn_failed",
      provider: this.provider,
      turnId: this.currentTurnId ?? undefined,
      error: error.message,
      code: error.code,
      diagnostic: error.diagnostic,
    };
  }

  private acceptChildUpdated(input: {
    childSessionId: string;
    childId: string;
    event: Extract<ProviderEvent, { type: "session.updated" }>;
  }): void {
    const { childSessionId, childId, event } = input;
    if (event.status !== undefined) {
      this.childStatuses.set(childSessionId, event.status);
    }
    this.publish({
      type: "provider_subagent",
      provider: this.provider,
      event: {
        type: "upsert",
        id: childId,
        ...(event.title !== undefined ? { title: event.title } : {}),
        ...(event.description !== undefined ? { description: event.description } : {}),
        ...(event.cwd !== undefined ? { cwd: event.cwd } : {}),
        ...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
        ...(event.subtitle !== undefined ? { subtitle: event.subtitle } : {}),
        ...(event.status !== undefined ? { status: event.status } : {}),
      },
    });
  }

  private acceptChildTerminal(input: {
    childSessionId: string;
    childId: string;
    event: Extract<ProviderEvent, { type: "session.runtime_failed" | "session.closed" }>;
    deferIdentityCleanup: boolean;
  }): boolean {
    const { childSessionId, childId, event, deferIdentityCleanup } = input;
    const isRunning = this.childStatuses.get(childSessionId) === "running";
    if (event.type === "session.closed" && event.error) {
      this.childStatuses.set(childSessionId, "failed");
      this.publish({
        type: "provider_subagent",
        provider: this.provider,
        event: { type: "upsert", id: childId, status: "failed" },
      });
    } else if (isRunning) {
      const status = event.type === "session.runtime_failed" ? "failed" : "completed";
      this.childStatuses.set(childSessionId, status);
      this.publish({
        type: "provider_subagent",
        provider: this.provider,
        event: { type: "upsert", id: childId, status },
      });
    }
    if (event.type !== "session.closed") return false;
    if (deferIdentityCleanup) {
      this.childSnapshots.delete(childSessionId);
      this.childStatuses.delete(childSessionId);
    } else {
      this.detachChild(childSessionId);
    }
    return true;
  }

  private acceptChildEvent(input: {
    childSessionId: string;
    childId: string;
    event: ProviderEvent;
    snapshots: Map<string, TimelineTextSnapshot>;
    deferIdentityCleanup: boolean;
  }): boolean {
    const { childSessionId, childId, event, snapshots, deferIdentityCleanup } = input;
    if (event.type === "timeline.item") {
      const item = mapTimelineItem(event.item, snapshots);
      if (item) {
        this.publish({
          type: "provider_subagent",
          provider: this.provider,
          event: { type: "timeline", id: childId, item, timestamp: event.timestamp },
        });
      }
      return false;
    }
    if (event.type === "session.updated") {
      this.acceptChildUpdated({ childSessionId, childId, event });
      return false;
    }
    if (event.type === "session.turn") {
      const status = event.state === "started" ? "running" : event.state;
      this.childStatuses.set(childSessionId, status);
      this.publish({
        type: "provider_subagent",
        provider: this.provider,
        event: { type: "upsert", id: childId, status },
      });
      return false;
    }
    if (event.type === "session.runtime_failed" || event.type === "session.closed") {
      return this.acceptChildTerminal({
        childSessionId,
        childId,
        event,
        deferIdentityCleanup,
      });
    }
    return false;
  }

  private detachChild(childSessionId: string): void {
    const child = this.children.get(childSessionId);
    if (child) {
      child.unsubscribe();
      this.children.delete(childSessionId);
    }
    this.subagentIdsBySession.delete(childSessionId);
    this.childSnapshots.delete(childSessionId);
    this.childStatuses.delete(childSessionId);
    this.onChildClosed(childSessionId);
  }

  private async clearBinding(): Promise<void> {
    // A child leaves only once it closed, so a failed close can retry the remaining children.
    for (const [id, child] of this.children) {
      await child.session.close();
      child.unsubscribe();
      this.children.delete(id);
    }
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.subagentIdsBySession.clear();
    this.history.clear();
    this.timelineSnapshots.clear();
    this.childSnapshots.clear();
    this.childStatuses.clear();
    this.pendingPostReadyChildren.length = 0;
    this.pendingLiveSubagentEvents.length = 0;
    this.revertTokens.clear();
    this.pendingPermissions.clear();
    this.permissionResponses.clear();
    this.currentTurnId = null;
  }

  private assertReplayComplete(): void {
    if (this.replay) {
      throw new Error(
        "Plugin rewind history refresh is incomplete. Retry the rewind or reload the agent before continuing.",
      );
    }
  }

  // A native rewind has already committed. Until replay succeeds, neither history
  // nor a new prompt may use the retired binding. Keep its latest handle for retry.
  private async ensureReplay(): Promise<void> {
    if (!this.replay) return;
    if (this.closed) throw new StaleProviderSessionError(this.id);
    if (!this.replaying) {
      this.replaying = this.replayBinding().finally(() => {
        this.replaying = null;
      });
    }
    await this.replaying;
  }

  private async replayBinding(): Promise<void> {
    const replay = this.replay!;
    if (!replay.closed) {
      for (const { request } of this.pendingPermissions.values()) {
        await this.respondToPermission(request.id, {
          behavior: "deny",
          message: "Session replaced after rewind",
        });
        this.pendingPermissions.delete(request.id);
        this.permissionResponses.delete(request.id);
      }
      await this.clearBinding();
      await this.bridge.close();
      replay.closed = true;
    }
    const bridge = await this.reopen(replay.persistence, replay.config, this.committedOptions);
    this.bridge = bridge;
    this.subagentIdsBySession.set(bridge.id, null);
    for (const event of bridge.history) this.accept(event, false);
    this.unsubscribe = bridge.onEvent((event) => this.accept(event, true));
    this.onBind(bridge);
    this.replay = null;
  }

  private get canReplayHistory(): boolean {
    return (
      this.bridge.restoration === "core" &&
      this.bridge.persistence !== null &&
      this.bridge.negotiatedCapabilities.includes("session.persistence")
    );
  }

  private async revert(messageId: string, scope: "conversation" | "files" | "both") {
    const pending = this.replay;
    await this.ensureReplay();
    if (pending?.messageId === messageId && pending.scope === scope) return;
    if (scope !== "files" && !this.canReplayHistory) {
      throw new Error("Plugin conversation rewind requires session persistence for history replay");
    }
    const token = this.revertTokens.get(messageId);
    if (token === undefined) {
      throw new RewindNotAppliedError(`No provider revert token for message ${messageId}`);
    }
    await this.bridge.revert({
      type: "session.revert",
      requestId: randomUUID(),
      sessionId: this.bridge.providerId,
      token,
      scope,
    });
    if (scope !== "files") {
      const cut: ConversationRewindCut = { kind: "at_target" };
      const persistence = this.bridge.persistence;
      if (!persistence) {
        throw RewindAppliedError.from(cut, new Error("Plugin rewind removed session persistence"));
      }
      this.replay = { persistence, config: this.bridge.config, messageId, scope, closed: false };
      try {
        await this.ensureReplay();
      } catch (error) {
        throw RewindAppliedError.from(cut, error);
      }
    }
  }

  private publish(event: AgentStreamEvent): void {
    this.history.push(event);
    this.emit(event);
  }

  private emit(event: AgentStreamEvent): void {
    if (this.heldDuringClose) {
      this.heldDuringClose.push(event);
      return;
    }
    if (
      this.initialOpenComplete &&
      this.listeners.size === 0 &&
      event.type === "provider_subagent"
    ) {
      this.pendingLiveSubagentEvents.push(event);
      return;
    }
    for (const listener of this.listeners) listener(event);
  }
}

function agentCapabilities(capabilities: readonly string[]): AgentCapabilityFlags {
  const supports = (capability: ProviderCapability) => capabilities.includes(capability);
  return {
    supportsStreaming: true,
    supportsSessionPersistence: supports("session.persistence"),
    supportsSessionListing: supports("session.list"),
    supportsDynamicModes: supports("session.configure"),
    supportsMcpServers: true,
    supportsNativePaseoTools: false,
    supportsAppendSystemPrompt: true,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
    supportsRewindConversation: supports("session.revert.conversation"),
    supportsRewindFiles: supports("session.revert.files"),
    supportsRewindBoth: supports("session.revert.both"),
  };
}

function mapModel(
  provider: string,
  model: Extract<ProviderEvent, { type: "catalog" }>["catalog"]["models"][number],
  defaultModel: string | undefined,
  catalogThinkingOptions: Extract<ProviderEvent, { type: "catalog" }>["catalog"]["thinkingOptions"],
  catalogDefaultThinkingOption: string | undefined,
): AgentModelDefinition {
  // A default belongs to the options it was chosen from, so a model with its own options never
  // takes the catalog's default.
  const thinking = model.thinkingOptions
    ? { options: model.thinkingOptions, defaultId: model.defaultThinkingOptionId }
    : {
        options: catalogThinkingOptions,
        defaultId: model.defaultThinkingOptionId ?? catalogDefaultThinkingOption,
      };
  return {
    ...model,
    provider,
    isDefault: model.isDefault ?? model.id === defaultModel,
    metadata: model.metadata ? { ...model.metadata } : undefined,
    thinkingOptions: thinking.options?.map((option) => Object.assign({}, option)),
    defaultThinkingOptionId: thinking.defaultId,
  };
}

// A hint for providers that can preapprove natively. The plugin contract carries MCP tools only.
function providerToolPolicy(config: AgentSessionConfig): ProviderSessionConfig["toolPolicy"] {
  const preapproved = preapprovedMcpTools(config.toolPolicy);
  return preapproved.length > 0 ? { preapproved } : undefined;
}

/** Drops the hint for a connection that never offered to take it; the daemon still enforces it. */
function configFor(
  capabilities: ProviderConnection["capabilities"],
  config: ProviderSessionConfig,
): ProviderSessionConfig {
  if (capabilities.includes("permission.tool_policy")) return config;
  const { toolPolicy: _hint, ...rest } = config;
  return rest;
}

function mapSessionConfig(
  config: AgentSessionConfig,
  launchContext: AgentLaunchContext | undefined,
  persist: boolean,
): ProviderSessionConfig {
  return {
    cwd: config.cwd,
    env: sanitizeProviderEnvOverlay(launchContext?.env),
    systemPrompt: composeAgentSystemPrompt(config),
    mcpServers: { ...config.mcpServers },
    toolPolicy: providerToolPolicy(config),
    model: config.model,
    mode: config.modeId,
    thinkingOption: config.thinkingOptionId,
    // The plugin SDK reads composer values from `settings`; they are options here.
    settings: toJsonObject(config.providerOptions ?? {}, "provider settings"),
    providerOptions: config.providerOptions,
    title: config.title ?? undefined,
    persist,
    ...(launchContext?.wrap ? { wrap: launchContext.wrap } : {}),
  };
}

function mapPromptInput(
  prompt: AgentPromptInput,
  commands: readonly { name: string }[],
): ProviderPrompt["input"] {
  if (typeof prompt === "string" && prompt.startsWith("/")) {
    const separator = prompt.indexOf(" ");
    const name = prompt.slice(1, separator === -1 ? undefined : separator);
    if (commands.some((command) => command.name === name)) {
      return {
        type: "command",
        name,
        arguments: separator === -1 ? "" : prompt.slice(separator + 1),
      };
    }
  }
  return { type: "message", content: mapPromptContent(prompt) };
}

function mapPromptContent(prompt: AgentPromptInput): ProviderContent[] {
  const content = typeof prompt === "string" ? [{ type: "text" as const, text: prompt }] : prompt;
  return toJsonValue(content, "prompt content") as ProviderContent[];
}

function mapTimelineItem(
  item: ProviderTimelineItem,
  snapshots: Map<string, TimelineTextSnapshot>,
  revertTokens?: Map<string, ProviderTimelineItem["revertToken"]>,
): AgentTimelineItem | null {
  const previous = snapshots.get(item.id);
  if (isTextSnapshotItem(item)) {
    snapshots.set(item.id, { type: item.type, text: item.text });
  }
  const { id, revertToken: _revertToken, ...withoutIdentity } = item;
  rememberRevertToken(item, revertTokens);

  if (item.type === "assistant_message" || item.type === "reasoning") {
    const previousText = previous?.type === item.type ? previous.text : "";
    const suffix = item.text.startsWith(previousText)
      ? item.text.slice(previousText.length)
      : item.text;
    // Match OpenCode's detachedSuffix: a sliced delta otherwise keeps its entire
    // cumulative IPC snapshot alive in the projected timeline. Preserve split surrogates.
    const text = Buffer.from(suffix, "utf16le").toString("utf16le");
    if (text.length === 0) return null;
    return item.type === "assistant_message"
      ? { type: "assistant_message", text, messageId: item.messageId ?? id }
      : { type: "reasoning", text };
  }
  if (item.type === "user_message") {
    if (previous?.type === "user_message" && previous.text === item.text) return null;
    return {
      type: "user_message",
      text: item.text,
      messageId: item.messageId ?? id,
      clientMessageId: item.clientMessageId,
    };
  }
  if (item.type === "plugin") {
    return {
      type: "plugin",
      id,
      pluginId: item.pluginId,
      kind: item.kind,
      version: item.version,
      data: item.data,
    };
  }
  return withoutIdentity as AgentTimelineItem;
}

function rememberRevertToken(
  item: ProviderTimelineItem,
  tokens?: Map<string, ProviderTimelineItem["revertToken"]>,
): void {
  if (item.revertToken === undefined || !tokens) return;
  tokens.set(item.id, item.revertToken);
  if (item.type === "user_message" || item.type === "assistant_message") {
    tokens.set(item.messageId ?? item.id, item.revertToken);
  }
}

function persistenceHandle(
  provider: string,
  persistence: ProviderPersistence,
): AgentPersistenceHandle {
  return {
    provider,
    sessionId: encodePersistence(persistence),
    metadata: { pluginProviderPersistence: persistence },
  };
}

function encodePersistence(persistence: ProviderPersistence): string {
  return `plugin:${JSON.stringify(persistence)}`;
}

function decodePersistence(handle: AgentPersistenceHandle): ProviderPersistence {
  const fromMetadata = handle.metadata?.pluginProviderPersistence;
  if (fromMetadata !== undefined) {
    return ProviderPersistenceSchema.parse(fromMetadata);
  }
  if (FORMER_ACP_PROVIDER_IDS.has(handle.provider) && !handle.sessionId.startsWith("plugin:")) {
    return { version: 1, data: { sessionId: handle.sessionId } };
  }
  return decodePersistenceId(handle.sessionId);
}

const ProviderPersistenceSchema: z.ZodType<ProviderPersistence> = z
  .object({ version: z.number().int().nonnegative(), data: z.json() })
  .strict();

function decodePersistenceId(id: string): ProviderPersistence {
  if (!id.startsWith("plugin:")) throw new Error("Invalid plugin provider persistence handle");
  return ProviderPersistenceSchema.parse(JSON.parse(id.slice("plugin:".length)));
}

function parseProviderDate(value: string | undefined): Date {
  const timestamp = value ? Date.parse(value) : Number.NaN;
  return new Date(Number.isFinite(timestamp) ? timestamp : 0);
}

function toJsonObject(value: unknown, label: string): Record<string, JsonValue> {
  const encoded = toJsonValue(value, label);
  if (typeof encoded !== "object" || encoded === null || Array.isArray(encoded)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return encoded as Record<string, JsonValue>;
}

function toJsonValue(value: unknown, label: string): JsonValue {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error(`${label} must be JSON-serializable`);
  return JSON.parse(encoded) as JsonValue;
}
