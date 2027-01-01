import type { WorkerInstanceRequest } from "../agent/provider-instances/worker.js";
import { validateWorktreePath } from "../../utils/worktree-path.js";
import type { DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type {
  PluginAccount,
  PluginCallOrigin,
  PluginHookPayload,
  PluginServerHost,
} from "@getpaseo/plugin/server";
import type {
  PluginLifecycleBeforeName,
  PluginLifecycleEmitContext,
  PluginWireBeforeRequests,
} from "./lifecycle/index.js";
import type { DaemonCaller } from "../authorization/index.js";
import type { AccessAuthMethod, AccessTransport, ProvenDeviceIdentity } from "../access/index.js";
import { SessionAttachments, type SessionOpenPlugin } from "./session-attachments.js";
import {
  AuthenticationService,
  createAuthenticationPluginBridge,
} from "../authentication/index.js";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import {
  ProviderInspectionSchema,
  ProviderUpdateCheckSchema,
  ProviderUpdateResultSchema,
  ProviderStatusSchema,
  type ProviderInspection,
  type ProviderUpdateCheck,
  type ProviderUpdateContext,
  type ProviderUpdateReport,
  type ProviderUpdateResult,
  type ProviderInstallationContext,
  type ProviderUpdateCheckContext,
  type ProviderStatus,
  type ProviderStatusRequest,
} from "@getpaseo/plugin/server/provider";
import {
  applyAdmissionStateToRequest,
  combineAdmissionDecisions,
  combinePermissionDecisions,
  combinePolicyGateDecisions,
  decisionHookParsers,
  toAdmissionState,
  type CombinedAdmissionDenied,
  type CombinedAdmissionResult,
  type CombinedPermissionDecisionResult,
  type CombinedPolicyGateResult,
  type PluginDecisionHookName,
  parseAccessAuthenticatorResult,
} from "./access-policy.js";
import type {
  PluginAccessAdmitRequest,
  PluginAccessAuthResult,
  PluginAccessConnection,
  PluginAccessInvitationRequest,
  PluginAccessPolicyChangeRequest,
  PluginAgentMessageBeforeRequest,
  PluginHookChecks,
  PluginHookEvents,
  PluginPresence,
  PluginHookAgent,
  PluginHookWorkspace,
  AgentToolResult,
  PluginWorktreeCreateInput,
  PluginWorktreeRemoveRequest,
  PluginWorktreeRestoreRequest,
  TunnelEvent,
  TunnelProviderStatus,
  TunnelTarget,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  validateArchiveCheckResult,
  validateBeforeRequest,
  validateBeforeResult,
} from "./lifecycle/index.js";
import { fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import pLimit, { type LimitFunction } from "p-limit";
import type pino from "pino";
import type {
  PluginForgeSerializedError,
  PluginForgeServerProviderDescriptor,
  PluginForgeServiceMethod,
} from "@getpaseo/plugin/server";
import {
  PROVIDER_CAPABILITIES,
  requireProviderCapabilities,
  type ProviderConnectRequest,
  type ProviderCatalogOptions,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
} from "@getpaseo/plugin/server/provider";
import type { PluginLogEntry } from "@getpaseo/protocol/messages";
import { compileDirectoryPlugin } from "./compiler.js";
import {
  ForgeAuthenticationError,
  ForgeCliMissingError,
  ForgeCommandError,
} from "../../services/forge-cli-command.js";
import { parsePluginForgeProviderDescriptors, parsePluginForgeResult } from "./forge-validation.js";
import { loadBuiltinPlugin, type BuiltinPlugin } from "./builtin/index.js";
import type { PluginRequirements, WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";
import type {
  PluginProcessMessage,
  PluginProcessRequest,
  PluginProviderMetadata,
  PluginTunnelProviderMetadata,
  PluginUsageSourceMetadata,
  PluginWorktreeManagerCapabilities,
} from "./plugin-process-protocol.js";
import {
  buildContractPermissionsMap,
  DEFAULT_PLUGIN_RPC_PERMISSIONS,
  PluginProcessMessageSchema,
  TunnelProviderStatusSchema,
} from "./plugin-process-protocol.js";
import {
  BufferedPluginSubscription,
  type PluginRuntimeSubscription,
} from "./runtime-subscription.js";
import { PluginSessionSocket } from "./session-socket.js";
import { InternalPluginChild } from "./internal-child.js";
import { evaluateBundle } from "./bundle-evaluator.js";
import {
  PluginNotificationDispatcher,
  type PluginNotificationDelivery,
  type ValidatedPluginNotification,
} from "./notifications.js";

const REQUEST_TIMEOUT_MS = 30_000;
const WORKTREE_MANAGER_TIMEOUT_MS = 120_000;
const TOOL_CALL_TIMEOUT_MS = 10 * 60_000;

/** Thrown when a caller lacks the permission required by a plugin RPC or subscription contract. */
export class PluginAccessDeniedError extends Error {
  readonly code = "access_denied" as const;

  constructor(
    readonly pluginId: string,
    readonly method: string,
    readonly requiredPermissions: readonly DaemonPermission[],
  ) {
    super(`Session is not authorized for plugin RPC ${pluginId}.${method}`);
    this.name = "PluginAccessDeniedError";
  }
}

export interface PluginScopedSessionIdentity {
  principalId: string;
  accountId?: string;
  accountLabel?: string;
  credentialId?: string | null;
  provenDevice?: ProvenDeviceIdentity;
  authMethod: AccessAuthMethod;
  permissions: readonly DaemonPermission[];
  permissionCeiling?: readonly DaemonPermission[];
  scope?: import("@getpaseo/protocol/session-scope").SessionScope;
  parentSessionId?: string;
  transport?: AccessTransport;
}

export interface PluginRpcCaller {
  readonly account: PluginAccount;
  readonly origin: PluginCallOrigin;
  readonly scopedSession: Omit<PluginScopedSessionIdentity, "permissions">;
}

/** The sign-in plugins: a host either offers both of these or has none. */
export interface AccessAuthenticators {
  areInstalled(): Promise<boolean>;
  authenticate(connection: PluginAccessConnection): Promise<PluginAccessAuthResult>;
}

interface PluginCallScope {
  readonly id: string;
  readonly caller: PluginScopedSessionIdentity;
  socket: PluginSessionSocket | null;
  attaching: Promise<PluginSessionSocket | null> | null;
  pendingFrames: Array<{ frame: string | Uint8Array; isBinary: boolean }>;
  closed: boolean;
}

const worktreeCreateResultSchema = z
  .object({ type: z.literal("created"), path: z.string().min(1) })
  .strip()
  .nullable();
const worktreeRemoveResultSchema = z
  .object({ type: z.literal("removed") })
  .strip()
  .nullable();
const worktreeRestoreResultSchema = z
  .object({ type: z.literal("restored"), path: z.string().min(1) })
  .strip()
  .nullable();

function callerFields(caller: PluginLifecycleEmitContext | undefined): {
  account?: PluginAccount;
  origin?: PluginCallOrigin;
} {
  return {
    ...(caller?.account ? { account: caller.account } : {}),
    ...(caller?.origin ? { origin: caller.origin } : {}),
  };
}

export interface PluginWorktreeManagerRuntime {
  hasWorktreeManager(options?: {
    operation?: "create" | "remove" | "restore";
    preferredPluginId?: string;
  }): boolean;
  createWorktree(
    request: PluginWorktreeCreateInput,
    options?: { signal?: AbortSignal; caller?: DaemonCaller },
  ): Promise<{ pluginId: string; path: string } | null>;
  removeWorktree(
    request: PluginWorktreeRemoveRequest,
    options?: {
      preferredPluginId?: string;
      signal?: AbortSignal;
      caller?: DaemonCaller;
    },
  ): Promise<{ pluginId: string } | null>;
  restoreWorktree(
    request: PluginWorktreeRestoreRequest,
    options?: {
      preferredPluginId?: string;
      signal?: AbortSignal;
      caller?: DaemonCaller;
    },
  ): Promise<{ pluginId: string; path: string } | null>;
}
const FORGE_REQUEST_TIMEOUT_MS = 180_000;
const FORGE_PROBE_TIMEOUT_MS = 30_000;
const MAX_LOG_ENTRIES = 500;
const MAX_LOG_BYTES = 256 * 1024;
const MAX_LOG_LINE_BYTES = 16 * 1024;
const SOFT_SHUTDOWN_TIMEOUT_MS = 2_000;

interface PluginOutputStream {
  on(event: "data", listener: (chunk: Buffer | string) => void): this;
}

interface PluginChild {
  connected: boolean;
  killed: boolean;
  stdout?: PluginOutputStream | null;
  stderr?: PluginOutputStream | null;
  send(message: PluginProcessRequest, callback?: (error: Error | null) => void): boolean;
  kill(signal?: NodeJS.Signals): boolean;
  disconnect(): void;
  on(event: "message", listener: (message: unknown) => void): this;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

interface PendingInvocation {
  resolve: (output: unknown) => void;
  reject: (error: Error) => void;
  /** Absent for requests without a deadline. */
  timeout?: ReturnType<typeof setTimeout>;
  report?: (report: ProviderUpdateReport) => void;
  parseOutput?: (output: unknown) => unknown;
}

interface PluginRequestOptions {
  signal?: AbortSignal;
  /** Receives `provider.installation.report` messages for the request. */
  report?: (report: ProviderUpdateReport) => void;
  /** Overrides the default per-message timeout (e.g. shared budget across serial worktree managers). */
  timeoutMs?: number;
  timedOutMessage?: string;
  parseOutput?: (output: unknown) => unknown;
}

function resolveInvocationResult(
  pending: PendingInvocation,
  message: Extract<PluginProcessMessage, { type: "result" | "error" | "forge_error" }>,
): void {
  if (message.type === "result") {
    try {
      pending.resolve(pending.parseOutput ? pending.parseOutput(message.output) : message.output);
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    }
  } else if (message.type === "forge_error") {
    pending.reject(deserializeForgeError(message.error));
  } else {
    pending.reject(new Error(message.error));
  }
}

interface LoadedPlugin {
  id: string;
  /** The manifest name, or the id when the manifest has none. */
  name: string;
  instanceId: string;
  requirements: PluginRequirements | undefined;
  clientBundle: string;
  /** Lets a client that already holds this bundle skip downloading it again. */
  clientBundleHash: string;
  methodPermissions: ReadonlyMap<string, readonly DaemonPermission[]>;
  subscriptionPermissions: ReadonlyMap<string, readonly DaemonPermission[]>;
  callScopes: Map<string, PluginCallScope>;
  subscriptions: Map<string, BufferedPluginSubscription>;
  hooks: string[];
  worktreeManager: PluginWorktreeManagerCapabilities | null;
  accessAuthenticators: string[];
  providers: readonly PluginProviderMetadata[];
  usageSources: readonly PluginUsageSourceMetadata[];
  tunnelProviders: readonly PluginTunnelProviderMetadata[];
  forgeProviders: readonly PluginForgeServerProviderDescriptor[];
  authenticationSources: NonNullable<
    Extract<PluginProcessMessage, { type: "ready" }>["authenticationSources"]
  >;
  authenticationBridge: ReturnType<typeof createAuthenticationPluginBridge> | null;
  child: PluginChild | null;
  outputCapture: PluginOutputCapture | null;
  pending: Map<string, PendingInvocation>;
  providerConnections: Map<string, RemoteProviderConnection>;
  providerConnectionTombstones: Set<string>;
  tunnelExposures: Map<string, RemoteTunnelExposure>;
  sessionSocket: PluginSessionSocket | null;
  sessionClosed: Promise<void> | null;
  processExited: boolean;
}

/** The session socket a loaded plugin currently speaks through. */
interface PluginSessionBinding {
  socket: PluginSessionSocket;
  reattaching: boolean;
  plugin: LoadedPlugin | null;
}

interface PluginFrameInput {
  session: PluginSessionBinding;
  pluginId: string;
  child: PluginChild;
  sessionHost: PluginPaseoSessionHost;
  frame: string | Uint8Array;
  isBinary: boolean;
  callScopeId?: string;
}

interface PendingProviderSend {
  input: ProviderInput;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface RemoteProviderConnection {
  request: ProviderConnectRequest;
  capabilities: readonly string[];
  listeners: Set<(event: ProviderEvent) => void>;
  pendingSends: Map<string, PendingProviderSend>;
  sessions: Map<string, readonly string[]>;
  connected: boolean;
  closed: boolean;
  closedPromise: Promise<void>;
  resolveConnected(connection: ProviderConnection): void;
  rejectConnected(error: Error): void;
  resolveClosed(): void;
  rejectClosed(error: Error): void;
}

interface RemoteTunnelExposure {
  onEvent(event: TunnelEvent): void;
  onClosed(error?: string): void;
  closed: boolean;
  closedPromise: Promise<void>;
  resolveClosed(): void;
}

interface PluginRuntimeDependencies {
  authenticationOptions?: ConstructorParameters<typeof AuthenticationService>[0];
  settingsDirectory?: string;
  /** Holds one writable directory per plugin, which Paseo never deletes. */
  dataDirectory: string;
  onSettingsChanged?: (pluginId: string, settingsId: string) => void;
  onTunnelProvidersChanged?: (pluginId: string) => void;
  onUnexpectedExit?: (pluginId: string, reason: string) => void;
  isPluginRequired?: (pluginId: string) => boolean;
  spawnChild?: () => PluginChild;
  sessionHost?: PluginPaseoSessionHost;
  /** How many plugin processes may be initializing at once. */
  launchSlots?: LimitFunction;
  /** Compiles a built-in that ships without prebuilt bundles. */
  compileBuiltinSource?: typeof compileDirectoryPlugin;
}

// Plugin processes use the most memory while initializing, and daemons run under a memory cap.
const DEFAULT_LAUNCH_CONCURRENCY = 4;

interface PluginLogTail {
  entries: PluginLogEntry[];
  bytes: number;
  nextSequence: number;
}

class PluginOutputCapture {
  private readonly pending = new Map<PluginLogEntry["stream"], Buffer>([
    ["stdout", Buffer.alloc(0)],
    ["stderr", Buffer.alloc(0)],
  ]);
  private readonly overflowed = new Set<PluginLogEntry["stream"]>();
  private readonly lastActivity = new Map<PluginLogEntry["stream"], number>();
  private activitySequence = 0;
  private flushed = false;

  constructor(
    child: PluginChild,
    private readonly emit: (stream: PluginLogEntry["stream"], message: string) => void,
  ) {
    child.stdout?.on("data", (chunk) => this.write("stdout", chunk));
    child.stderr?.on("data", (chunk) => this.write("stderr", chunk));
    child.on("close", () => this.flush());
  }

  private write(stream: PluginLogEntry["stream"], chunk: Buffer | string): void {
    if (this.flushed) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < data.length) {
      const newline = data.indexOf(0x0a, offset);
      const end = newline === -1 ? data.length : newline;
      this.append(stream, data.subarray(offset, end));
      if (newline === -1) return;
      this.emitLine(stream);
      offset = newline + 1;
    }
  }

  private append(stream: PluginLogEntry["stream"], chunk: Buffer): void {
    if (chunk.length > 0) this.lastActivity.set(stream, ++this.activitySequence);
    const current = this.pending.get(stream) ?? Buffer.alloc(0);
    const remaining = MAX_LOG_LINE_BYTES - current.length;
    if (chunk.length > remaining) this.overflowed.add(stream);
    if (remaining <= 0) return;
    this.pending.set(stream, Buffer.concat([current, chunk.subarray(0, remaining)]));
  }

  private emitLine(stream: PluginLogEntry["stream"]): void {
    let line = this.pending.get(stream) ?? Buffer.alloc(0);
    if (!this.overflowed.has(stream) && line.at(-1) === 0x0d) line = line.subarray(0, -1);
    this.emit(stream, line.toString("utf8"));
    this.pending.set(stream, Buffer.alloc(0));
    this.overflowed.delete(stream);
    this.lastActivity.delete(stream);
  }

  private flush(): void {
    if (this.flushed) return;
    this.flushed = true;
    const pendingStreams = (["stdout", "stderr"] as const)
      .filter(
        (stream) => (this.pending.get(stream)?.length ?? 0) > 0 || this.overflowed.has(stream),
      )
      .sort(
        (left, right) => (this.lastActivity.get(left) ?? 0) - (this.lastActivity.get(right) ?? 0),
      );
    for (const stream of pendingStreams) {
      this.emitLine(stream);
    }
  }
}

export interface PluginPaseoSessionHost {
  describeHost(): PluginServerHost;
  attachPluginSocket(
    pluginId: string,
    socket: PluginSessionSocket,
  ): Promise<{ closed: Promise<void> }>;
  attachPluginScopedSocket?(
    pluginId: string,
    caller: PluginScopedSessionIdentity,
    socket: PluginSessionSocket,
  ): Promise<{ closed: Promise<void> }>;
  sendPluginNotification(
    notification: ValidatedPluginNotification,
  ): Promise<PluginNotificationDelivery>;
  getClientPresence(): PluginPresence;
}

function resolveWorkerUrl(): URL {
  return new URL(
    import.meta.url.endsWith(".ts") ? "./plugin-process.ts" : "./plugin-process.js",
    import.meta.url,
  );
}

function resolveWorkerExecArgv(): string[] {
  if (!import.meta.url.endsWith(".ts")) return [];
  const loaderUrl = new URL("../../terminal/terminal-ts-loader.mjs", import.meta.url).href;
  const importSource = [
    'import { register } from "node:module";',
    'import { pathToFileURL } from "node:url";',
    `register(${JSON.stringify(loaderUrl)}, pathToFileURL("./"));`,
  ].join(" ");
  return [
    "--experimental-strip-types",
    "--import",
    `data:text/javascript,${encodeURIComponent(importSource)}`,
  ];
}

export function spawnPluginChild(forkChild: typeof fork = fork): PluginChild {
  return forkChild(fileURLToPath(resolveWorkerUrl()), [], {
    execArgv: resolveWorkerExecArgv(),
    serialization: "advanced",
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  }) as PluginChild;
}

// Kill only. Node never emits "close" for a child whose IPC channel the parent disconnected, and
// "close" is how the runtime learns that a plugin exited; the channel closes with the process.
function terminatePluginChild(child: PluginChild): void {
  if (!child.killed) child.kill();
}

function hashClientBundle(clientBundle: string): string {
  return createHash("sha256").update(clientBundle).digest("hex");
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jsonTransportValue<Value>(value: Value): Value {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Provider value is not JSON-serializable");
  return JSON.parse(encoded) as Value;
}

function isInstallationRequest(message: PluginProcessRequest): boolean {
  return (
    message.type === "provider.installation.inspect" ||
    message.type === "provider.installation.check_updates" ||
    message.type === "provider.installation.update"
  );
}

function isWorktreeManagerRequest(message: PluginProcessRequest): boolean {
  return (
    message.type === "worktree.create" ||
    message.type === "worktree.remove" ||
    message.type === "worktree.restore"
  );
}

function requestTimeoutMs(message: PluginProcessRequest): number | null {
  if (message.type === "tool.call") return TOOL_CALL_TIMEOUT_MS;
  if (isWorktreeManagerRequest(message)) return WORKTREE_MANAGER_TIMEOUT_MS;
  // An updater runs as long as it needs; daemon shutdown aborts it.
  if (message.type === "provider.installation.update") return null;
  return REQUEST_TIMEOUT_MS;
}

function deserializeForgeError(serialized: PluginForgeSerializedError): Error {
  let error: Error;
  if (serialized.kind === "missing-cli") {
    error = new ForgeCliMissingError(serialized.message);
  } else if (serialized.kind === "auth-failure") {
    error = new ForgeAuthenticationError(serialized.message, { stderr: serialized.stderr ?? "" });
  } else if (serialized.kind === "command-error") {
    error = new ForgeCommandError(
      { brand: serialized.brand ?? "Forge", binary: serialized.binary ?? "forge" },
      {
        args: serialized.args ?? [],
        cwd: serialized.cwd ?? "",
        exitCode: serialized.exitCode ?? null,
        stderr: serialized.stderr ?? serialized.message,
      },
    );
    // The host class always words its message as a CLI failure. A REST-backed
    // adapter said something else, so restore what it actually reported rather
    // than telling the user a command failed that was never run. The class stays
    // the host's: `instanceof ForgeCommandError` gates cached-failure fallback.
    error.message = serialized.message;
  } else {
    error = new Error(serialized.message);
  }
  if (serialized.name) error.name = serialized.name;
  return error;
}

function send(child: PluginChild, message: PluginProcessRequest): Promise<void> {
  return new Promise((resolve, reject) => {
    child.send(message, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

export class PluginRuntime {
  readonly authentication: AuthenticationService;
  private readonly plugins = new Map<string, LoadedPlugin>();
  /** Launched plugins waiting for their publish turn. They can be stopped like published ones. */
  private readonly awaitingPublication = new Set<LoadedPlugin>();
  private readonly launchSlots: LimitFunction;
  private readonly pendingEvents = new Set<Promise<void>>();
  private readonly logTails = new Map<string, PluginLogTail>();
  private readonly logger: pino.Logger;
  private readonly spawnChild: () => PluginChild;
  private sessionHost: PluginPaseoSessionHost | null;
  private readonly listeners = new Set<(pluginId: string, error?: string) => void>();
  private readonly unexpectedExitListeners = new Set<(pluginId: string, reason: string) => void>();
  private readonly notifications: PluginNotificationDispatcher;
  /** What `agent.open.before` plugins attached to each live session. */
  readonly sessionAttachments: SessionAttachments;

  constructor(
    logger: pino.Logger,
    private readonly daemonVersion: string,
    private readonly dependencies: PluginRuntimeDependencies,
  ) {
    this.logger = logger.child({ module: "plugins" });
    this.authentication = new AuthenticationService({
      ...dependencies.authenticationOptions,
      logger: this.logger,
    });
    this.spawnChild = dependencies.spawnChild ?? (() => spawnPluginChild());
    this.launchSlots = dependencies.launchSlots ?? pLimit(DEFAULT_LAUNCH_CONCURRENCY);
    this.sessionHost = dependencies.sessionHost ?? null;
    this.notifications = new PluginNotificationDispatcher({
      deliver: async (notification) =>
        this.requireSessionHost().sendPluginNotification(notification),
    });
    this.sessionAttachments = new SessionAttachments(
      {
        sessionOpenPlugins: () => this.sessionOpenPlugins(),
        detachEverywhere: (agentId) => this.detachTools(agentId),
      },
      this.logger,
    );
  }

  private requireSessionHost(): PluginPaseoSessionHost {
    if (!this.sessionHost) throw new Error("Plugin Paseo session host is not attached");
    return this.sessionHost;
  }

  bindPaseoSessionHost(sessionHost: PluginPaseoSessionHost): void {
    if (this.plugins.size > 0)
      throw new Error("Cannot replace the plugin session host while running");
    this.sessionHost = sessionHost;
  }

  subscribe(listener: (pluginId: string, error?: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeUnexpectedExit(listener: (pluginId: string, reason: string) => void): () => void {
    this.unexpectedExitListeners.add(listener);
    return () => this.unexpectedExitListeners.delete(listener);
  }

  async startPlugin(
    pluginId: string,
    configuredPath: string,
    canPublish: () => boolean = () => true,
    publishTurn: Promise<unknown> = Promise.resolve(),
  ): Promise<void> {
    if (this.plugins.has(pluginId)) throw new Error(`Plugin is already running: ${pluginId}`);
    this.appendLog(pluginId, "stdout", "[paseo] Loading plugin");
    const loaded = await this.loadDirectoryPlugin(pluginId, configuredPath, canPublish).catch(
      (error) => {
        this.appendLog(
          pluginId,
          "stderr",
          `[paseo] Plugin failed to load: ${describeError(error)}`,
        );
        throw error;
      },
    );
    await this.publishPlugin({ loaded, publishTurn, canPublish });
  }

  async startBuiltinPlugin(
    input: BuiltinPlugin,
    publishTurn: Promise<unknown> = Promise.resolve(),
  ): Promise<void> {
    if (this.plugins.has(input.id)) throw new Error(`Plugin is already running: ${input.id}`);
    this.appendLog(input.id, "stdout", "[paseo] Loading plugin");
    const directory = path.resolve(input.directory);
    const bundles = await loadBuiltinPlugin({
      plugin: { id: input.id, directory },
      version: this.daemonVersion,
      compileSource: this.dependencies.compileBuiltinSource ?? compileDirectoryPlugin,
    });
    const { manifest } = bundles;
    const loaded = await this.launchPlugin({
      pluginId: input.id,
      name: manifest.name ?? input.id,
      pluginDirectory: directory,
      requirements: manifest.requirements,
      child: new InternalPluginChild(evaluateBundle(bundles.serverBundle)),
      bundle: "",
      clientBundle: bundles.clientBundle ?? "",
    });
    await this.publishPlugin({ loaded, publishTurn, canPublish: () => true });
  }

  private async publishPlugin(input: {
    loaded: LoadedPlugin;
    publishTurn: Promise<unknown>;
    canPublish: () => boolean;
  }): Promise<void> {
    const { loaded, publishTurn, canPublish } = input;
    this.awaitingPublication.add(loaded);
    await Promise.allSettled([publishTurn]);
    // Whoever stopped the plugin while it waited has already removed it.
    if (!this.awaitingPublication.delete(loaded)) {
      throw new Error(`Plugin start cancelled: ${loaded.id}`);
    }
    try {
      // Another start of this ID can publish while this one waits.
      if (this.plugins.has(loaded.id)) throw new Error(`Plugin is already running: ${loaded.id}`);
      if (loaded.processExited) throw new Error(`Plugin process exited: ${loaded.id}`);
      if (!canPublish()) throw new Error(`Plugin start cancelled: ${loaded.id}`);
      loaded.authenticationBridge?.publish(loaded.authenticationSources);
    } catch (error) {
      await this.stopPlugin(loaded);
      throw error;
    }
    this.plugins.set(loaded.id, loaded);
    this.appendLog(loaded.id, "stdout", "[paseo] Plugin ready");
  }

  async validatePlugin(configuredPath: string): Promise<void> {
    await compileDirectoryPlugin(path.resolve(configuredPath), this.daemonVersion);
  }

  async stopPluginById(pluginId: string, tunnelCleanup?: Promise<void>): Promise<boolean> {
    const loaded =
      this.plugins.get(pluginId) ??
      [...this.awaitingPublication].find((waiting) => waiting.id === pluginId);
    if (loaded) {
      this.plugins.delete(pluginId);
      this.awaitingPublication.delete(loaded);
      this.notifications.clearPlugin(pluginId);
      this.rejectPending(loaded, `Plugin stopped: ${pluginId}`);
    }
    try {
      // Open tunnel handles still use this child to complete teardown after it leaves the catalog.
      if (tunnelCleanup) await tunnelCleanup;
    } finally {
      if (loaded) await this.stopPlugin(loaded);
    }
    return Boolean(loaded);
  }

  catalog(): Array<{
    id: string;
    clientBundle: string;
    clientBundleHash: string;
    requirements?: PluginRequirements;
  }> {
    return [...this.plugins.values()]
      .map(({ id, clientBundle, clientBundleHash, requirements }) => ({
        id,
        clientBundle,
        clientBundleHash,
        requirements,
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
  }

  getProviderRegistrations(pluginId: string): readonly PluginProviderMetadata[] {
    return this.plugins.get(pluginId)?.providers ?? [];
  }

  getUsageSourceRegistrations(pluginId: string): readonly PluginUsageSourceMetadata[] {
    return this.plugins.get(pluginId)?.usageSources ?? [];
  }

  getTunnelProviderRegistrations(pluginId: string): readonly PluginTunnelProviderMetadata[] {
    return this.plugins.get(pluginId)?.tunnelProviders ?? [];
  }

  async getTunnelProviderStatus(
    pluginId: string,
    providerId: string,
    options?: { signal?: AbortSignal },
  ): Promise<TunnelProviderStatus> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    if (!loaded.tunnelProviders.some((provider) => provider.id === providerId)) {
      throw new Error(`Plugin ${pluginId} does not contribute tunnel provider ${providerId}`);
    }
    return TunnelProviderStatusSchema.parse(
      await this.request(
        loaded,
        { type: "tunnel.status", requestId: randomUUID(), providerId },
        { signal: options?.signal },
      ),
    );
  }

  openTunnel(
    pluginId: string,
    providerId: string,
    exposureId: string,
    target: TunnelTarget,
    callbacks: {
      onEvent(event: TunnelEvent): void;
      onClosed(error?: string): void;
    },
  ): { close(): Promise<void> } {
    const loaded = this.plugins.get(pluginId);
    if (!loaded?.child) throw new Error(`Plugin is not available: ${pluginId}`);
    if (!loaded.tunnelProviders.some((provider) => provider.id === providerId)) {
      throw new Error(`Plugin ${pluginId} does not contribute tunnel provider ${providerId}`);
    }
    if (loaded.tunnelExposures.has(exposureId)) {
      throw new Error(`Duplicate tunnel exposure: ${exposureId}`);
    }
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const state: RemoteTunnelExposure = {
      onEvent: callbacks.onEvent,
      onClosed: callbacks.onClosed,
      closed: false,
      closedPromise,
      resolveClosed,
    };
    const finish = (error?: string) => {
      if (state.closed) return;
      state.closed = true;
      loaded.tunnelExposures.delete(exposureId);
      state.resolveClosed();
      state.onClosed(error);
    };
    loaded.tunnelExposures.set(exposureId, state);
    void send(loaded.child, {
      type: "tunnel.open",
      exposureId,
      providerId,
      target,
    }).catch((error) => {
      finish(describeError(error));
    });
    return {
      close: async () => {
        if (state.closed) return;
        if (loaded.child?.connected) {
          await send(loaded.child, { type: "tunnel.close", exposureId }).catch(() => undefined);
        } else {
          finish();
          return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            state.closedPromise,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                finish();
                resolve();
              }, 5_000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      },
    };
  }

  fetchUsage(pluginId: string, sourceId: string, input: unknown): Promise<unknown> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return this.request(loaded, { type: "usage.fetch", requestId: randomUUID(), sourceId, input });
  }

  discoverUsage(pluginId: string, sourceId: string, scope: UsageScope): Promise<unknown> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return this.request(loaded, {
      type: "usage.discover",
      requestId: randomUUID(),
      sourceId,
      scope,
    });
  }

  /** Run one of a provider's instance hooks in its plugin's worker. */
  async callProviderInstance(
    pluginId: string,
    providerId: string,
    request: WorkerInstanceRequest,
  ): Promise<unknown> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return await this.request(loaded, {
      type: "provider.instance",
      requestId: randomUUID(),
      providerId,
      request,
    });
  }

  async getProviderStatus(
    pluginId: string,
    providerId: string,
    request: ProviderStatusRequest,
  ): Promise<ProviderStatus> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return ProviderStatusSchema.parse(
      await this.request(loaded, {
        type: "provider.status",
        requestId: randomUUID(),
        providerId,
        request,
      }),
    );
  }

  async inspectProviderInstallation(
    pluginId: string,
    providerId: string,
    context: ProviderInstallationContext,
  ): Promise<ProviderInspection> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return ProviderInspectionSchema.parse(
      await this.request(
        loaded,
        {
          type: "provider.installation.inspect",
          requestId: randomUUID(),
          providerId,
          request: { launch: context.launch },
        },
        { signal: context.signal },
      ),
    );
  }

  async checkProviderUpdates(
    pluginId: string,
    providerId: string,
    context: ProviderUpdateCheckContext,
  ): Promise<ProviderUpdateCheck> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return ProviderUpdateCheckSchema.parse(
      await this.request(
        loaded,
        {
          type: "provider.installation.check_updates",
          requestId: randomUUID(),
          providerId,
          request: { launch: context.launch, installedVersion: context.installedVersion },
        },
        { signal: context.signal },
      ),
    );
  }

  async updateProvider(
    pluginId: string,
    providerId: string,
    context: ProviderUpdateContext,
  ): Promise<ProviderUpdateResult> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    return ProviderUpdateResultSchema.parse(
      await this.request(
        loaded,
        {
          type: "provider.installation.update",
          requestId: randomUUID(),
          providerId,
          request: { launch: context.launch },
        },
        { signal: context.signal, report: (report) => context.report(report) },
      ),
    );
  }

  async connectProvider(
    pluginId: string,
    providerId: string,
    request: ProviderConnectRequest,
  ): Promise<ProviderConnection> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded?.child) throw new Error(`Plugin is not available: ${pluginId}`);
    if (!loaded.providers.some((provider) => provider.id === providerId)) {
      throw new Error(`Plugin ${pluginId} does not contribute provider ${providerId}`);
    }
    const connectionId = randomUUID();
    let resolveConnected!: (connection: ProviderConnection) => void;
    let rejectConnected!: (error: Error) => void;
    let resolveClosed!: () => void;
    let rejectClosed!: (error: Error) => void;
    const connected = new Promise<ProviderConnection>((resolve, reject) => {
      resolveConnected = resolve;
      rejectConnected = reject;
    });
    const closed = new Promise<void>((resolve, reject) => {
      resolveClosed = resolve;
      rejectClosed = reject;
    });
    void closed.catch(() => undefined);
    const state: RemoteProviderConnection = {
      request,
      capabilities: [],
      listeners: new Set(),
      pendingSends: new Map(),
      sessions: new Map(),
      connected: false,
      closed: false,
      closedPromise: closed,
      resolveConnected,
      rejectConnected,
      resolveClosed,
      rejectClosed,
    };
    loaded.providerConnections.set(connectionId, state);
    const timeout = setTimeout(() => {
      if (state.connected) return;
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin provider connection timed out: ${pluginId}.${providerId}`),
      );
    }, REQUEST_TIMEOUT_MS);
    void send(loaded.child, {
      type: "provider.connect",
      providerId,
      connectionId,
      request,
    }).catch((error) => {
      clearTimeout(timeout);
      this.abandonProviderConnect(loaded, connectionId, state, error);
    });
    return connected.finally(() => clearTimeout(timeout));
  }

  forgeProviders(pluginId: string): readonly PluginForgeServerProviderDescriptor[] {
    const loaded = this.plugins.get(pluginId);
    return loaded ? structuredClone(loaded.forgeProviders) : [];
  }

  getLogs(pluginId: string): PluginLogEntry[] {
    return (
      this.logTails.get(pluginId)?.entries.map((entry) => ({
        sequence: entry.sequence,
        timestamp: entry.timestamp,
        stream: entry.stream,
        message: entry.message,
      })) ?? []
    );
  }

  clearLogs(pluginId: string): void {
    this.logTails.delete(pluginId);
  }

  private resolveContract(
    pluginId: string,
    kind: "rpc" | "subscription",
    method: string,
    caller?: PluginRpcCaller,
  ): { loaded: LoadedPlugin; requiredPermissions: readonly DaemonPermission[] } {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    const permissions =
      kind === "rpc"
        ? loaded.methodPermissions.get(method)
        : loaded.subscriptionPermissions.get(method);
    if (!permissions) {
      if (
        caller &&
        !DEFAULT_PLUGIN_RPC_PERMISSIONS.some((p) => caller.account.permissions.includes(p))
      ) {
        throw new PluginAccessDeniedError(pluginId, method, DEFAULT_PLUGIN_RPC_PERMISSIONS);
      }
      const label = kind === "rpc" ? "RPC" : "subscription";
      throw new Error(`Plugin ${pluginId} does not contribute ${label} ${method}`);
    }
    if (
      caller &&
      !permissions.some((permission) => caller.account.permissions.includes(permission))
    ) {
      throw new PluginAccessDeniedError(pluginId, method, permissions);
    }
    return { loaded, requiredPermissions: permissions };
  }

  private openCallScope(loaded: LoadedPlugin, caller: PluginRpcCaller): string {
    const id = randomUUID();
    loaded.callScopes.set(id, {
      id,
      caller: { ...caller.scopedSession, permissions: caller.account.permissions },
      socket: null,
      attaching: null,
      pendingFrames: [],
      closed: false,
    });
    return id;
  }

  private closeCallScope(loaded: LoadedPlugin, callScopeId: string): void {
    const scope = loaded.callScopes.get(callScopeId);
    if (!scope) return;
    scope.closed = true;
    scope.pendingFrames.length = 0;
    loaded.callScopes.delete(callScopeId);
    scope.socket?.close();
    scope.socket = null;
  }

  async invoke(
    pluginId: string,
    method: string,
    input: unknown,
    caller?: PluginRpcCaller,
  ): Promise<unknown> {
    const { output } = await this.invokeWithPermissions(pluginId, method, input, caller);
    return output;
  }

  async invokeWithPermissions(
    pluginId: string,
    method: string,
    input: unknown,
    caller?: PluginRpcCaller,
  ): Promise<{ output: unknown; requiredPermissions: readonly DaemonPermission[] }> {
    const { loaded, requiredPermissions } = this.resolveContract(pluginId, "rpc", method, caller);
    const callScopeId = caller ? this.openCallScope(loaded, caller) : undefined;
    try {
      const output = await this.request(loaded, {
        type: "invoke",
        requestId: randomUUID(),
        method,
        input,
        ...(callScopeId !== undefined ? { callScopeId } : {}),
        ...(caller ? { account: caller.account, origin: caller.origin } : {}),
      });
      return { output, requiredPermissions };
    } finally {
      if (callScopeId !== undefined) {
        this.closeCallScope(loaded, callScopeId);
      }
    }
  }

  private removeSubscription(
    loaded: LoadedPlugin,
    subscriptionId: string,
  ): BufferedPluginSubscription | undefined {
    const subscription = loaded.subscriptions.get(subscriptionId);
    if (!subscription) return undefined;
    loaded.subscriptions.delete(subscriptionId);
    if (subscription.callScopeId !== undefined) {
      this.closeCallScope(loaded, subscription.callScopeId);
    }
    return subscription;
  }

  /** Starts one subscriber's handler in the plugin process. */
  startSubscription(
    pluginId: string,
    method: string,
    input: unknown,
    caller?: PluginRpcCaller,
  ): PluginRuntimeSubscription {
    const { loaded, requiredPermissions } = this.resolveContract(
      pluginId,
      "subscription",
      method,
      caller,
    );
    const subscriptionId = randomUUID();
    const callScopeId = caller ? this.openCallScope(loaded, caller) : undefined;
    const subscription = new BufferedPluginSubscription(callScopeId);
    loaded.subscriptions.set(subscriptionId, subscription);
    const ready = this.request(loaded, {
      type: "subscribe",
      requestId: randomUUID(),
      subscriptionId,
      method,
      input,
      ...(callScopeId !== undefined ? { callScopeId } : {}),
      ...(caller ? { account: caller.account, origin: caller.origin } : {}),
    }).then(
      () => undefined,
      (error: unknown) => {
        this.removeSubscription(loaded, subscriptionId);
        throw error;
      },
    );
    return {
      ready,
      requiredPermissions,
      attach: (sink) => subscription.attach(sink),
      release: () => {
        subscription.released();
        if (!this.removeSubscription(loaded, subscriptionId)) return;
        if (loaded.child?.connected)
          void send(loaded.child, { type: "unsubscribe", subscriptionId }).catch(() => undefined);
      },
    };
  }

  hasHook(name: string): boolean {
    for (const loaded of this.plugins.values()) if (loaded.hooks.includes(name)) return true;
    return false;
  }

  readonly accessAuthenticators: AccessAuthenticators = {
    areInstalled: async () =>
      [...this.plugins.values()].some((loaded) => loaded.accessAuthenticators.length > 0),
    authenticate: (connection) => this.authenticateAccess(connection),
  };

  /**
   * Invokes registered access authenticators in deterministic `(pluginId, authenticatorId)` order.
   * Returns the first non-`abstain` result. Required plugin errors fail closed; optional plugins
   * log and abstain.
   */
  private async authenticateAccess(
    connection: PluginAccessConnection,
  ): Promise<PluginAccessAuthResult> {
    const plugins = [...this.plugins.values()]
      .filter((loaded) => loaded.accessAuthenticators.length > 0)
      .sort((left, right) => left.id.localeCompare(right.id));
    for (const loaded of plugins) {
      const ids = [...loaded.accessAuthenticators].sort();
      for (const authenticatorId of ids) {
        try {
          const output = await this.request(loaded, {
            type: "access.authenticate",
            requestId: randomUUID(),
            authenticatorId,
            connection,
          });
          const result = parseAccessAuthenticatorResult(output);
          if (result.type !== "abstain") {
            return result;
          }
        } catch (error) {
          const detail = describeError(error);
          this.appendLog(
            loaded.id,
            "stderr",
            `Access authenticator ${authenticatorId} failed: ${detail}`,
          );
          if (this.dependencies.isPluginRequired?.(loaded.id)) {
            return {
              type: "rejected",
              reason: "plugin_auth_required",
              message: "Required access authenticator failed",
            };
          }
        }
      }
    }
    return { type: "abstain" };
  }

  private async requestPluginDecisions<Name extends PluginDecisionHookName>(
    loaded: LoadedPlugin,
    name: Name,
    input: PluginHookChecks[Name]["payload"],
    context: PluginLifecycleEmitContext | undefined,
  ): Promise<Array<Exclude<PluginHookChecks[Name]["result"], void>>> {
    const parse = decisionHookParsers[name] as (raw: unknown) => PluginHookChecks[Name]["result"];
    const output = await this.request(loaded, {
      type: "hook",
      requestId: randomUUID(),
      name,
      input,
      ...callerFields(context),
    });
    if (!Array.isArray(output)) {
      throw new Error(`Expected array of decisions from lifecycle hook ${name}`);
    }
    const parsedList: Array<Exclude<PluginHookChecks[Name]["result"], void>> = [];
    for (const item of output) {
      const parsed = parse(item);
      if (parsed !== undefined) {
        parsedList.push(parsed as Exclude<PluginHookChecks[Name]["result"], void>);
      }
    }
    return parsedList;
  }

  private async collectDecisionHook<Name extends PluginDecisionHookName>(
    name: Name,
    input: PluginHookChecks[Name]["payload"],
    context: PluginLifecycleEmitContext | undefined,
    onRequiredError: () => Exclude<PluginHookChecks[Name]["result"], void>,
  ): Promise<Array<Exclude<PluginHookChecks[Name]["result"], void>>> {
    const plugins = [...this.plugins.values()]
      .filter((loaded) => loaded.hooks.includes(name))
      .sort((left, right) => left.id.localeCompare(right.id));
    const decisions: Array<Exclude<PluginHookChecks[Name]["result"], void>> = [];
    for (const loaded of plugins) {
      try {
        decisions.push(...(await this.requestPluginDecisions(loaded, name, input, context)));
      } catch (error) {
        const detail = describeError(error);
        this.appendLog(loaded.id, "stderr", `Lifecycle hook ${name} failed: ${detail}`);
        if (this.dependencies.isPluginRequired?.(loaded.id)) {
          decisions.push(onRequiredError());
        }
      }
    }
    return decisions;
  }

  async checkAccessAdmitBefore(
    request: PluginAccessAdmitRequest,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedAdmissionResult | CombinedAdmissionDenied> {
    const plugins = [...this.plugins.values()]
      .filter((loaded) => loaded.hooks.includes("access.admit.before"))
      .sort((left, right) => left.id.localeCompare(right.id));
    let state = toAdmissionState(request);
    for (const loaded of plugins) {
      const currentRequest = applyAdmissionStateToRequest(request, state);
      try {
        const pluginDecisions = await this.requestPluginDecisions(
          loaded,
          "access.admit.before",
          { request: currentRequest },
          context,
        );
        const combined = combineAdmissionDecisions(state, pluginDecisions);
        if (combined.kind === "deny") return combined;
        state = combined;
      } catch (error) {
        const detail = describeError(error);
        this.appendLog(loaded.id, "stderr", `Lifecycle hook access.admit.before failed: ${detail}`);
        if (this.dependencies.isPluginRequired?.(loaded.id)) {
          return {
            kind: "deny",
            reason: "plugin_auth_required",
            message: "Required access admission hook failed",
          };
        }
      }
    }
    if (state.expiresAt !== undefined && state.expiresAt <= Date.now()) {
      return { kind: "deny", reason: "plugin_auth_required", message: "Session expired" };
    }
    return state;
  }

  async checkAccessPolicyBefore(
    request: PluginAccessPolicyChangeRequest,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedPolicyGateResult> {
    const decisions = await this.collectDecisionHook(
      "access.policy.before",
      { request },
      context,
      () => ({ type: "deny", message: "Required access policy hook failed" }),
    );
    return combinePolicyGateDecisions(decisions, "Access policy change blocked by policy");
  }

  async checkAccessInvitationBefore(
    request: PluginAccessInvitationRequest,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedPolicyGateResult> {
    const decisions = await this.collectDecisionHook(
      "access.invitation.before",
      { request },
      context,
      () => ({ type: "deny", message: "Required invitation policy hook failed" }),
    );
    return combinePolicyGateDecisions(decisions, "Invitation operation blocked by policy");
  }

  async evaluatePermissionBefore(
    payload: PluginHookPayload<"agent.permission.before">,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedPermissionDecisionResult> {
    const decisions = await this.collectDecisionHook(
      "agent.permission.before",
      payload,
      context,
      () => ({ type: "deny", message: "Required permission policy hook failed" }),
    );
    return combinePermissionDecisions(decisions);
  }

  async checkAgentMessageBefore(
    request: PluginAgentMessageBeforeRequest,
    context?: PluginLifecycleEmitContext,
  ): Promise<CombinedPolicyGateResult> {
    const decisions = await this.collectDecisionHook(
      "agent.message.before",
      { request },
      context,
      () => ({ type: "deny", message: "Required message policy hook failed" }),
    );
    return combinePolicyGateDecisions(decisions, "Message blocked by policy");
  }

  emit<Name extends keyof PluginHookEvents>(
    name: Name,
    event: PluginHookEvents[Name],
    context?: PluginLifecycleEmitContext,
  ): void {
    for (const loaded of this.plugins.values()) {
      if (!loaded.hooks.includes(name)) {
        continue;
      }
      const request = this.request(loaded, {
        type: "hook",
        requestId: randomUUID(),
        name,
        input: wireEvent(name, event),
        ...callerFields(context),
      })
        .then(() => undefined)
        .catch((error) => {
          this.appendLog(
            loaded.id,
            "stderr",
            `Lifecycle hook ${name} failed: ${describeError(error)}`,
          );
        });
      this.pendingEvents.add(request);
      void request.finally(() => this.pendingEvents.delete(request));
    }
  }

  async drainEvents(): Promise<void> {
    await Promise.all(this.pendingEvents);
  }

  async wait(
    name: "worktree.create.after",
    payload: PluginHookPayload<"worktree.create.after">,
    context?: PluginLifecycleEmitContext,
  ): Promise<void> {
    const plugins = [...this.plugins.values()].sort((left, right) =>
      left.id.localeCompare(right.id),
    );
    for (const loaded of plugins) {
      if (!loaded.hooks.includes(name)) continue;
      try {
        await this.request(loaded, {
          type: "hook",
          requestId: randomUUID(),
          name,
          input: payload,
          ...callerFields(context),
        });
      } catch (error) {
        throw new Error(`Plugin ${loaded.id} ${name} failed: ${describeError(error)}`, {
          cause: error,
        });
      }
    }
  }

  async before<Name extends PluginLifecycleBeforeName>(
    name: Name,
    input: PluginWireBeforeRequests[Name],
    context?: PluginLifecycleEmitContext,
  ): Promise<PluginWireBeforeRequests[Name]> {
    let request = validateBeforeRequest(name, input);
    const plugins = [...this.plugins.values()].sort((left, right) => {
      return left.id.localeCompare(right.id);
    });
    for (const loaded of plugins) {
      if (!loaded.hooks.includes(name)) {
        continue;
      }
      try {
        const output = await this.request(loaded, {
          type: "hook",
          requestId: randomUUID(),
          name,
          input: request,
          ...callerFields(context),
        });
        request = await validateBeforeResult(name, request, output);
        if (name === "worktree.create.before") {
          const worktree = request as PluginWireBeforeRequests["worktree.create.before"];
          worktree.path = await validateWorktreePath({
            candidate: worktree.path,
            repoPath: worktree.repoRoot,
          });
        }
      } catch (error) {
        throw new Error(`Plugin ${loaded.id} ${name} failed: ${describeError(error)}`, {
          cause: error,
        });
      }
    }
    return request;
  }

  /**
   * Asks every plugin with a `workspace.archive.before` hook, in parallel, what archiving this
   * workspace would destroy. A check that throws, returns an invalid result or times out becomes a
   * `check_failed` warning, so a broken plugin cannot make a workspace impossible to archive.
   * Rejects only when `signal` aborts.
   */
  async checkWorkspaceArchive(
    workspace: PluginHookWorkspace,
    options: { signal: AbortSignal; caller?: PluginLifecycleEmitContext },
  ): Promise<WorkspaceArchiveWarning[]> {
    const plugins = [...this.plugins.values()]
      .filter((loaded) => loaded.hooks.includes("workspace.archive.before"))
      .sort((left, right) => left.id.localeCompare(right.id));
    const results = await Promise.all(
      plugins.map((loaded) =>
        this.checkPluginWorkspaceArchive(loaded, workspace, options.signal, options.caller),
      ),
    );
    return results.flat();
  }

  private async checkPluginWorkspaceArchive(
    loaded: LoadedPlugin,
    workspace: PluginHookWorkspace,
    signal: AbortSignal,
    caller?: PluginLifecycleEmitContext,
  ): Promise<WorkspaceArchiveWarning[]> {
    const plugin = { id: loaded.id, name: loaded.name };
    try {
      const output = await this.request(
        loaded,
        {
          type: "hook",
          requestId: randomUUID(),
          name: "workspace.archive.before",
          input: { workspace },
          ...callerFields(caller),
        },
        { signal },
      );
      const { warnings } = validateArchiveCheckResult(output);
      return warnings.map(({ message, code }) =>
        code === undefined ? { message, plugin } : { message, code, plugin },
      );
    } catch (error) {
      signal.throwIfAborted();
      this.appendLog(
        loaded.id,
        "stderr",
        `Lifecycle hook workspace.archive.before failed: ${describeError(error)}`,
      );
      return [
        {
          code: "check_failed",
          message: `Couldn't check this workspace: ${describeError(error)}`,
          plugin,
        },
      ];
    }
  }

  hasWorktreeManager(options?: {
    operation?: "create" | "remove" | "restore";
    preferredPluginId?: string;
  }): boolean {
    const operation = options?.operation ?? "create";
    const supports = (manager: PluginWorktreeManagerCapabilities | null): boolean => {
      if (!manager) return false;
      if (operation === "remove") return manager.hasRemove;
      if (operation === "restore") return manager.hasRestore;
      return true;
    };
    if (options?.preferredPluginId) {
      return supports(this.plugins.get(options.preferredPluginId)?.worktreeManager ?? null);
    }
    for (const loaded of this.plugins.values()) {
      if (supports(loaded.worktreeManager)) return true;
    }
    return false;
  }

  async createWorktree(
    request: PluginWorktreeCreateInput,
    options?: { signal?: AbortSignal; caller?: DaemonCaller },
  ): Promise<{ pluginId: string; path: string } | null> {
    const plugins = [...this.plugins.values()]
      .filter((plugin) => plugin.worktreeManager !== null)
      .sort((left, right) => left.id.localeCompare(right.id));
    // All create callbacks share one timeout budget.
    const deadline = Date.now() + WORKTREE_MANAGER_TIMEOUT_MS;
    for (const loaded of plugins) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new Error("Worktree creation manager budget expired");
      }
      try {
        const raw = await this.request(
          loaded,
          {
            type: "worktree.create",
            requestId: randomUUID(),
            request,
            ...callerFields(options?.caller),
          },
          { signal: options?.signal, timeoutMs: remainingMs },
        );
        const parsed = worktreeCreateResultSchema.parse(raw ?? null);
        if (parsed !== null) {
          return { pluginId: loaded.id, path: parsed.path };
        }
      } catch (error) {
        throw new Error(`Plugin ${loaded.id} worktree.create failed: ${describeError(error)}`, {
          cause: error,
        });
      }
    }
    return null;
  }

  async removeWorktree(
    request: PluginWorktreeRemoveRequest,
    options?: {
      preferredPluginId?: string;
      signal?: AbortSignal;
      caller?: DaemonCaller;
    },
  ): Promise<{ pluginId: string } | null> {
    if (!options?.preferredPluginId) return null;
    const loaded = this.plugins.get(options.preferredPluginId);
    if (!loaded?.worktreeManager?.hasRemove) return null;
    try {
      const raw = await this.request(
        loaded,
        {
          type: "worktree.remove",
          requestId: randomUUID(),
          request,
          ...callerFields(options.caller),
        },
        { signal: options.signal },
      );
      const parsed = worktreeRemoveResultSchema.parse(raw ?? null);
      if (parsed !== null) {
        return { pluginId: loaded.id };
      }
      return null;
    } catch (error) {
      throw new Error(`Plugin ${loaded.id} worktree.remove failed: ${describeError(error)}`, {
        cause: error,
      });
    }
  }

  async restoreWorktree(
    request: PluginWorktreeRestoreRequest,
    options?: {
      preferredPluginId?: string;
      signal?: AbortSignal;
      caller?: DaemonCaller;
    },
  ): Promise<{ pluginId: string; path: string } | null> {
    if (!options?.preferredPluginId) return null;
    const loaded = this.plugins.get(options.preferredPluginId);
    if (!loaded?.worktreeManager?.hasRestore) return null;
    try {
      const raw = await this.request(
        loaded,
        {
          type: "worktree.restore",
          requestId: randomUUID(),
          request,
          ...callerFields(options.caller),
        },
        { signal: options.signal },
      );
      const parsed = worktreeRestoreResultSchema.parse(raw ?? null);
      if (parsed !== null) {
        return { pluginId: loaded.id, path: parsed.path };
      }
      return null;
    } catch (error) {
      throw new Error(`Plugin ${loaded.id} worktree.restore failed: ${describeError(error)}`, {
        cause: error,
      });
    }
  }

  async getProviderCatalogCacheKey(
    pluginId: string,
    providerId: string,
    options: ProviderCatalogOptions,
  ): Promise<string | undefined> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded) throw new Error(`Plugin is not available: ${pluginId}`);
    const output = await this.request(loaded, {
      type: "provider.catalog_key",
      requestId: randomUUID(),
      providerId,
      options,
    });
    if (output !== undefined && typeof output !== "string")
      throw new Error("Invalid catalogue key from plugin");
    return output;
  }

  isToolPluginAvailable(pluginId: string, pluginInstanceId: string): boolean {
    return this.plugins.get(pluginId)?.instanceId === pluginInstanceId;
  }

  private sessionOpenPlugins(): SessionOpenPlugin[] {
    return [...this.plugins.values()]
      .filter((loaded) => loaded.child && loaded.hooks.includes("agent.open.before"))
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((loaded) => ({
        id: loaded.id,
        instanceId: loaded.instanceId,
        open: async (input, caller) => {
          const output = await this.request(loaded, {
            type: "hook",
            requestId: randomUUID(),
            name: "agent.open.before",
            input,
            ...callerFields(caller),
          });
          return validateBeforeResult("agent.open.before", input, output);
        },
        detach: (agentId) => {
          if (loaded.child)
            void send(loaded.child, { type: "tools.detach", agentId }).catch(() => {});
        },
      }));
  }

  private detachTools(agentId: string): void {
    for (const loaded of this.plugins.values()) {
      if (loaded.child) void send(loaded.child, { type: "tools.detach", agentId }).catch(() => {});
    }
  }

  async callTool(
    pluginId: string,
    pluginInstanceId: string,
    agent: PluginHookAgent,
    name: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<AgentToolResult> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded || loaded.instanceId !== pluginInstanceId)
      return { isError: true, text: `Plugin is not available: ${pluginId}` };
    const requestId = randomUUID();
    try {
      return (await this.request(
        loaded,
        { type: "tool.call", requestId, agent, name, input },
        { signal },
      )) as AgentToolResult;
    } catch (error) {
      if (signal?.aborted) throw error;
      return { isError: true, text: describeError(error) };
    }
  }

  private request(
    loaded: LoadedPlugin,
    message: Extract<PluginProcessRequest, { requestId: string }>,
    options: PluginRequestOptions = {},
  ): Promise<unknown> {
    const { signal, report } = options;
    const child = loaded.child;
    const pluginId = loaded.id;
    if (!child) throw new Error(`Plugin ${pluginId} has no server entry`);
    const requestId = message.requestId;
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const sendCancel = () => {
        if (message.type === "tool.call")
          void send(child, { type: "tool.cancel", requestId }).catch(() => {});
        if (message.type === "hook")
          void send(child, { type: "hook.cancel", requestId }).catch(() => {});
        if (isWorktreeManagerRequest(message))
          void send(child, { type: "worktree.cancel", requestId }).catch(() => {});
        if (isInstallationRequest(message))
          void send(child, { type: "provider.installation.cancel", requestId }).catch(() => {});
        if (message.type === "tunnel.status")
          void send(child, { type: "tunnel.status.cancel", requestId }).catch(() => {});
        if (message.type === "access.authenticate")
          void send(child, { type: "access.authenticate.cancel", requestId }).catch(() => {});
      };
      const cancel = () => {
        clearTimeout(timeout);
        loaded.pending.delete(requestId);
        sendCancel();
        signal?.removeEventListener("abort", cancel);
        reject(signal?.reason ?? new Error("Plugin request canceled"));
      };
      const timeoutMs = options.timeoutMs ?? requestTimeoutMs(message);
      const timeout =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              loaded.pending.delete(requestId);
              signal?.removeEventListener("abort", cancel);
              sendCancel();
              // The handler may still start after the daemon gave up on it.
              if (message.type === "subscribe") {
                const { subscriptionId } = message;
                void send(child, { type: "unsubscribe", subscriptionId }).catch(() => {});
              }
              const operation =
                message.type === "invoke" || message.type === "subscribe"
                  ? message.method
                  : message.type;
              reject(
                new Error(
                  options.timedOutMessage ?? `Plugin RPC timed out: ${pluginId}.${operation}`,
                ),
              );
            }, timeoutMs);
      signal?.addEventListener("abort", cancel, { once: true });
      loaded.pending.set(requestId, {
        resolve: (value) => {
          signal?.removeEventListener("abort", cancel);
          resolve(value);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", cancel);
          reject(error);
        },
        timeout,
        report,
        ...(options?.parseOutput ? { parseOutput: options.parseOutput } : {}),
      });
      void send(child, message).catch((error) => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", cancel);
        loaded.pending.delete(requestId);
        reject(error);
      });
    });
  }

  async invokeForge(
    pluginId: string,
    providerId: string,
    method: PluginForgeServiceMethod | "probeHost",
    input: unknown,
  ): Promise<unknown> {
    const loaded = this.plugins.get(pluginId);
    if (!loaded?.child) throw new Error(`Plugin is not available: ${pluginId}`);
    const provider = loaded.forgeProviders.find(
      (descriptor) => descriptor.definition.id === providerId,
    );
    if (!provider) {
      throw new Error(`Plugin ${pluginId} does not contribute forge provider ${providerId}`);
    }
    if (method === "probeHost" ? !provider.hasProbeHost : !provider.methods.includes(method)) {
      throw new Error(`Forge provider ${providerId} does not contribute ${method}`);
    }
    return this.request(
      loaded,
      { type: "invoke_forge", requestId: randomUUID(), providerId, method, input },
      {
        timeoutMs: method === "probeHost" ? FORGE_PROBE_TIMEOUT_MS : FORGE_REQUEST_TIMEOUT_MS,
        timedOutMessage: `Plugin forge request timed out: ${pluginId}.${providerId}.${method}`,
        parseOutput: (output) => parsePluginForgeResult(method, output),
      },
    );
  }

  async stopAll(): Promise<void> {
    const loaded = [...this.plugins.values(), ...this.awaitingPublication];
    this.plugins.clear();
    this.awaitingPublication.clear();
    this.notifications.clearAll();
    for (const plugin of loaded) {
      this.rejectPending(plugin, `Plugin stopped: ${plugin.id}`);
    }
    await Promise.all(loaded.map((plugin) => this.stopPlugin(plugin)));
    this.authentication.close();
  }

  private async loadDirectoryPlugin(
    pluginId: string,
    configuredPath: string,
    canPublish: () => boolean,
  ): Promise<LoadedPlugin> {
    const directory = path.resolve(configuredPath);
    const bundles = await compileDirectoryPlugin(directory, this.daemonVersion);
    const { manifest } = bundles;
    if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
    const serverBundle = bundles.serverBundle;
    if (!serverBundle) {
      const clientBundle = bundles.clientBundle ?? "";
      return {
        id: pluginId,
        name: manifest.name ?? pluginId,
        instanceId: randomUUID(),
        clientBundle,
        clientBundleHash: hashClientBundle(clientBundle),
        requirements: manifest.requirements,
        methodPermissions: new Map(),
        subscriptionPermissions: new Map(),
        callScopes: new Map(),
        subscriptions: new Map(),
        hooks: [],
        worktreeManager: null,
        accessAuthenticators: [],
        providers: [],
        usageSources: [],
        tunnelProviders: [],
        forgeProviders: [],
        authenticationSources: [],
        authenticationBridge: null,
        child: null,
        outputCapture: null,
        pending: new Map(),
        providerConnections: new Map(),
        providerConnectionTombstones: new Set(),
        tunnelExposures: new Map(),
        sessionSocket: null,
        sessionClosed: null,
        processExited: false,
      };
    }
    return this.launchSlots(async () => {
      if (!canPublish()) throw new Error(`Plugin start cancelled: ${pluginId}`);
      return this.launchPlugin({
        pluginId,
        name: manifest.name ?? pluginId,
        pluginDirectory: directory,
        requirements: manifest.requirements,
        child: this.spawnChild(),
        bundle: serverBundle,
        clientBundle: bundles.clientBundle ?? "",
      });
    });
  }

  private async launchPlugin(input: {
    pluginId: string;
    name: string;
    pluginDirectory: string;
    requirements: PluginRequirements | undefined;
    child: PluginChild;
    bundle: string;
    clientBundle: string;
  }): Promise<LoadedPlugin> {
    const { pluginId, requirements, child, bundle, clientBundle } = input;
    const sessionHost = this.requireSessionHost();
    const outputCapture = new PluginOutputCapture(child, (stream, message) => {
      this.appendLog(pluginId, stream, message);
    });
    const session: PluginSessionBinding = {
      socket: new PluginSessionSocket(child),
      reattaching: false,
      plugin: null,
    };
    const pending = new Map<string, PendingInvocation>();
    const sessionAttachment = await sessionHost
      .attachPluginSocket(pluginId, session.socket)
      .catch((error) => {
        terminatePluginChild(child);
        throw error;
      });
    const authenticationBridge = createAuthenticationPluginBridge(this.authentication, {
      pluginId,
      send: (message) => send(child, message),
    });
    let loaded: LoadedPlugin | null = null;
    let ready: Extract<PluginProcessMessage, { type: "ready" }>;
    let childClosed = false;
    try {
      ready = await new Promise<Extract<PluginProcessMessage, { type: "ready" }>>(
        (resolve, reject) => {
          let settled = false;
          const timeout = setTimeout(
            () => fail(new Error(`Plugin ${pluginId} did not initialize`)),
            REQUEST_TIMEOUT_MS,
          );
          const fail = (error: Error): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            reject(error);
          };
          child.on("message", (rawMessage) => {
            const parsed = PluginProcessMessageSchema.safeParse(rawMessage);
            if (!parsed.success) {
              const error = new Error(
                `Plugin ${pluginId} sent an invalid message: ${parsed.error.message}`,
              );
              if (loaded) this.handleMalformedChildMessage(loaded, rawMessage, error);
              else fail(error);
              return;
            }
            const message = parsed.data;
            if (authenticationBridge.receive(message)) return;
            if (message.type === "paseo_frame") {
              this.routePluginFrame({
                session,
                pluginId,
                child,
                sessionHost,
                frame: message.data,
                isBinary: message.isBinary,
                callScopeId: message.callScopeId,
              });
            } else if (message.type === "paseo_close") {
              if (message.callScopeId !== undefined) {
                if (loaded) this.closeCallScope(loaded, message.callScopeId);
              } else {
                session.socket.peerClosed();
              }
            } else if (message.type === "presence.request") {
              // Answered before `ready` too, so a contribution can read presence while it starts.
              void send(child, {
                type: "presence.result",
                requestId: message.requestId,
                presence: sessionHost.getClientPresence(),
              }).catch(() => undefined);
            } else if (message.type === "ready") {
              if (settled) return;
              try {
                const forgeProviders = parsePluginForgeProviderDescriptors(
                  message.forgeProviders ?? [],
                );
                settled = true;
                clearTimeout(timeout);
                resolve({ ...message, forgeProviders });
              } catch (error) {
                fail(error instanceof Error ? error : new Error(String(error)));
              }
            } else if (message.type === "fatal") {
              fail(new Error(message.error));
            } else if (message.type === "notification.send") {
              // A server entry may await a send, so this cannot wait for the plugin to be ready.
              void this.handleNotificationSend(pluginId, child, message);
            } else if (loaded) {
              this.handleChildMessage(loaded, message);
            }
          });
          child.on("close", () => {
            childClosed = true;
            session.socket.peerClosed();
            if (!loaded) {
              fail(new Error(`Plugin ${pluginId} exited during initialization`));
              return;
            }
            void this.handleChildClose(loaded);
          });
          void send(child, {
            type: "initialize",
            pluginId,
            pluginDirectory: input.pluginDirectory,
            appVersion: this.daemonVersion,
            bundle,
            settingsDirectory: this.dependencies.settingsDirectory
              ? path.join(this.dependencies.settingsDirectory, pluginId)
              : undefined,
            dataDir: path.join(this.dependencies.dataDirectory, pluginId),
            host: sessionHost.describeHost(),
          }).catch(fail);
        },
      );
      // "close" can follow "ready" before this resumes, too late to reject the wait above.
      if (childClosed) throw new Error(`Plugin ${pluginId} exited during initialization`);
    } catch (error) {
      authenticationBridge.close();
      session.socket.close();
      await sessionAttachment.closed;
      terminatePluginChild(child);
      throw error;
    }
    loaded = {
      id: pluginId,
      name: input.name,
      instanceId: randomUUID(),
      clientBundle,
      clientBundleHash: hashClientBundle(clientBundle),
      requirements,
      methodPermissions: buildContractPermissionsMap(ready.methods, ready.methodPermissions),
      subscriptionPermissions: buildContractPermissionsMap(
        ready.subscriptions ?? [],
        ready.subscriptionPermissions,
      ),
      callScopes: new Map(),
      subscriptions: new Map(),
      hooks: ready.hooks ?? [],
      worktreeManager: ready.worktreeManager ?? null,
      accessAuthenticators: ready.accessAuthenticators ?? [],
      providers: ready.providers ?? [],
      usageSources: ready.usageSources ?? [],
      tunnelProviders: ready.tunnelProviders ?? [],
      forgeProviders: ready.forgeProviders ?? [],
      authenticationSources: ready.authenticationSources ?? [],
      authenticationBridge,
      child,
      outputCapture,
      pending,
      providerConnections: new Map(),
      providerConnectionTombstones: new Set(),
      tunnelExposures: new Map(),
      sessionSocket: session.socket,
      sessionClosed: sessionAttachment.closed,
      processExited: false,
    };
    session.plugin = loaded;
    this.logger.info(
      {
        pluginId,
        methods: ready.methods,
        providers: ready.providers,
        forgeProviders: (ready.forgeProviders ?? []).map((provider) => provider.definition.id),
      },
      "Loaded plugin",
    );
    return loaded;
  }

  /**
   * Frames still in flight belong to the closed session; only a fresh hello
   * means the child redialled and wants a new one. Attaching on the close
   * instead would leave a socket nobody speaks to until the host's hello
   * timeout closed it, and that close would attach another.
   */
  private routePluginFrame(input: PluginFrameInput): void {
    const { session, frame, isBinary, callScopeId } = input;
    if (callScopeId !== undefined) {
      this.routeScopedPluginFrame(input, callScopeId);
      return;
    }
    if (session.socket.readyState === 1) {
      session.socket.receive(frame, isBinary);
      return;
    }
    if (session.reattaching || !isSessionHelloFrame({ frame, isBinary })) return;
    if (!this.canReattachPluginSession(input)) return;
    session.reattaching = true;
    void this.reattachPluginSession(input).finally(() => {
      session.reattaching = false;
    });
  }

  private routeScopedPluginFrame(input: PluginFrameInput, callScopeId: string): void {
    const { session, pluginId, child, sessionHost, frame, isBinary } = input;
    const loaded = session.plugin;
    const scope = loaded?.callScopes.get(callScopeId);
    if (!loaded || !scope || scope.closed || !sessionHost.attachPluginScopedSocket) {
      void send(child, { type: "paseo_close", callScopeId }).catch(() => undefined);
      return;
    }
    if (scope.socket && scope.socket.readyState === 1) {
      scope.socket.receive(frame, isBinary);
      return;
    }
    scope.pendingFrames.push({ frame, isBinary });
    if (scope.attaching) {
      return;
    }
    const socket = new PluginSessionSocket(child, callScopeId);
    scope.attaching = sessionHost
      .attachPluginScopedSocket(pluginId, scope.caller, socket)
      .then(
        () => {
          if (scope.closed) {
            socket.close();
            return null;
          }
          scope.socket = socket;
          const queued = scope.pendingFrames.splice(0);
          for (const entry of queued) {
            if (socket.readyState === 1) {
              socket.receive(entry.frame, entry.isBinary);
            }
          }
          return socket;
        },
        (error) => {
          this.logger.warn(
            { pluginId, callScopeId, err: error },
            "Failed to attach caller-scoped plugin session",
          );
          scope.pendingFrames.length = 0;
          scope.closed = true;
          loaded.callScopes.delete(callScopeId);
          socket.close();
          return null;
        },
      )
      .finally(() => {
        scope.attaching = null;
      });
  }

  private async reattachPluginSession(input: PluginFrameInput): Promise<void> {
    const { session, pluginId, sessionHost, child, frame, isBinary } = input;
    const replacement = new PluginSessionSocket(child);
    try {
      const attachment = await sessionHost.attachPluginSocket(pluginId, replacement);
      if (!this.canReattachPluginSession(input)) {
        replacement.close();
        return;
      }
      session.socket = replacement;
      if (session.plugin) {
        session.plugin.sessionSocket = replacement;
        session.plugin.sessionClosed = attachment.closed;
      }
      replacement.receive(frame, isBinary);
      this.appendLog(pluginId, "stdout", "[paseo] Re-attached plugin session");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.appendLog(pluginId, "stderr", `[paseo] Failed to re-attach plugin session: ${reason}`);
      this.logger.warn({ pluginId, err: error }, "Failed to re-attach a plugin session");
      this.notify(pluginId, `Plugin session could not be re-attached: ${pluginId}`);
    }
  }

  /**
   * A published plugin, or one in `awaitingPublication`, whose process is still
   * up. Anything else is either still loading or being torn down, and must not
   * get a new session.
   */
  private canReattachPluginSession(input: {
    session: PluginSessionBinding;
    pluginId: string;
    child: PluginChild;
  }): boolean {
    const { session, pluginId, child } = input;
    const { plugin } = session;
    return (
      plugin !== null &&
      (this.plugins.get(pluginId) === plugin || this.awaitingPublication.has(plugin)) &&
      child.connected
    );
  }

  private handleChildMessage(loaded: LoadedPlugin, message: PluginProcessMessage): void {
    if (message.type === "hooks.changed") {
      loaded.hooks = message.hooks;
      return;
    }
    if (message.type === "worktree_manager.changed") {
      loaded.worktreeManager = message.worktreeManager;
      return;
    }
    if (message.type === "access_authenticators.changed") {
      loaded.accessAuthenticators = message.ids;
      return;
    }
    if (this.handleTunnelMessage(loaded, message)) return;
    if (message.type === "settings.changed") {
      this.dependencies.onSettingsChanged?.(loaded.id, message.settingsId);
      return;
    }
    if (message.type === "provider.installation.report") {
      loaded.pending.get(message.requestId)?.report?.(message.report);
      return;
    }
    if (message.type.startsWith("provider.")) {
      this.handleProviderMessage(loaded, message);
      return;
    }
    if (message.type === "subscription.event") {
      loaded.subscriptions.get(message.subscriptionId)?.event(message.event);
      return;
    }
    if (message.type === "subscription.closed") {
      this.removeSubscription(loaded, message.subscriptionId)?.closed(message.error);
      return;
    }
    if (message.type !== "result" && message.type !== "error" && message.type !== "forge_error") {
      return;
    }
    const pending = loaded.pending.get(message.requestId);
    if (!pending) return;
    loaded.pending.delete(message.requestId);
    clearTimeout(pending.timeout);
    resolveInvocationResult(pending, message);
  }

  private handleTunnelMessage(loaded: LoadedPlugin, message: PluginProcessMessage): boolean {
    if (message.type === "tunnel_providers.changed") {
      loaded.tunnelProviders = message.tunnelProviders;
      this.dependencies.onTunnelProvidersChanged?.(loaded.id);
      return true;
    }
    if (message.type === "tunnel.event") {
      const exposure = loaded.tunnelExposures.get(message.exposureId);
      if (exposure && !exposure.closed) exposure.onEvent(message.event);
      return true;
    }
    if (message.type === "tunnel.closed") {
      const exposure = loaded.tunnelExposures.get(message.exposureId);
      if (exposure && !exposure.closed) {
        exposure.closed = true;
        loaded.tunnelExposures.delete(message.exposureId);
        exposure.resolveClosed();
        exposure.onClosed(message.error);
      }
      return true;
    }
    return false;
  }

  private async handleNotificationSend(
    pluginId: string,
    child: PluginChild,
    message: Extract<PluginProcessMessage, { type: "notification.send" }>,
  ): Promise<void> {
    try {
      const result = await this.notifications.dispatch(pluginId, message.input);
      if (child.connected) {
        await send(child, {
          type: "notification.result",
          requestId: message.requestId,
          result,
        }).catch(() => undefined);
      }
    } catch (error) {
      if (child.connected) {
        await send(child, {
          type: "notification.error",
          requestId: message.requestId,
          error: describeError(error),
        }).catch(() => undefined);
      }
    }
  }

  private handleProviderMessage(loaded: LoadedPlugin, message: PluginProcessMessage): void {
    if (!("connectionId" in message)) return;
    const state = loaded.providerConnections.get(message.connectionId);
    if (!state) {
      if (!loaded.providerConnectionTombstones.has(message.connectionId)) return;
      if (message.type === "provider.connected" && loaded.child?.connected) {
        void send(loaded.child, {
          type: "provider.close",
          connectionId: message.connectionId,
        }).catch(() => undefined);
      }
      if (message.type === "provider.closed" || message.type === "provider.connect_failed") {
        loaded.providerConnectionTombstones.delete(message.connectionId);
      }
      return;
    }
    if (message.type === "provider.connected") {
      this.finishProviderConnect(loaded, message.connectionId, state, message);
      return;
    }
    if (message.type === "provider.connect_failed") {
      this.abandonProviderConnect(loaded, message.connectionId, state, new Error(message.error));
      return;
    }
    if (message.type === "provider.accepted" || message.type === "provider.rejected") {
      const pending = state.pendingSends.get(message.acceptanceId);
      if (!pending) return;
      state.pendingSends.delete(message.acceptanceId);
      if (message.type === "provider.accepted") {
        this.trackAcceptedProviderInput(state, pending.input);
        pending.resolve();
      } else pending.reject(new Error(message.error));
      return;
    }
    if (message.type === "provider.event") {
      this.publishProviderEvent(loaded, message.connectionId, state, message.event);
      return;
    }
    if (message.type === "provider.closed") {
      loaded.providerConnections.delete(message.connectionId);
      if (message.error) {
        this.failRemoteProviderConnection(state, new Error(message.error));
        return;
      }
      state.closed = true;
      this.rejectProviderSends(state, "Provider connection closed");
      state.resolveClosed();
    }
  }

  private finishProviderConnect(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    message: Extract<PluginProcessMessage, { type: "provider.connected" }>,
  ): void {
    if (!Number.isInteger(message.version) || message.version < 1) {
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin provider selected invalid version: ${message.version}`),
      );
      return;
    }
    if (!state.request.versions.includes(message.version)) {
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin provider selected an unoffered version: ${message.version}`),
      );
      return;
    }
    const knownCapabilities = new Set<string>(PROVIDER_CAPABILITIES);
    const invalidCapability = message.capabilities.find(
      (capability) =>
        knownCapabilities.has(capability) && !state.request.capabilities.includes(capability),
    );
    if (invalidCapability) {
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin provider selected an unoffered capability: ${invalidCapability}`),
      );
      return;
    }
    const capabilities = PROVIDER_CAPABILITIES.filter((capability) =>
      message.capabilities.includes(capability),
    );
    const connection: ProviderConnection = {
      version: message.version,
      capabilities,
      send: (input) => this.sendProviderInput(loaded, connectionId, state, input),
      onEvent(listener) {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      close: () => this.closeProviderConnection(loaded, connectionId, state),
    };
    state.capabilities = capabilities;
    state.connected = true;
    state.resolveConnected(connection);
  }

  private abandonProviderConnect(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    error: Error,
  ): void {
    if (state.connected || state.closed) return;
    loaded.providerConnections.delete(connectionId);
    loaded.providerConnectionTombstones.add(connectionId);
    state.closed = true;
    state.rejectConnected(error);
    state.rejectClosed(error);
    if (loaded.child?.connected) {
      void send(loaded.child, { type: "provider.close", connectionId }).catch(() => undefined);
    }
  }

  private sendProviderInput(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    input: ProviderInput,
  ): Promise<void> {
    if (state.closed) return Promise.reject(new Error("Provider connection is closed"));
    try {
      if (input.type === "session.open" || !("sessionId" in input)) {
        requireProviderCapabilities(state.capabilities, input);
      } else {
        const capabilities = state.sessions.get(input.sessionId);
        if (!capabilities) throw new Error(`Unknown provider session: ${input.sessionId}`);
        requireProviderCapabilities(capabilities, input);
      }
    } catch (error) {
      return Promise.reject(error);
    }
    const child = loaded.child;
    if (!child) return Promise.reject(new Error(`Plugin has no server entry: ${loaded.id}`));
    const acceptanceId = randomUUID();
    return new Promise((resolve, reject) => {
      state.pendingSends.set(acceptanceId, { input, resolve, reject });
      void send(child, {
        type: "provider.send",
        connectionId,
        acceptanceId,
        input: jsonTransportValue(input),
      }).catch((error) => {
        state.pendingSends.delete(acceptanceId);
        reject(error);
      });
    });
  }

  private async closeProviderConnection(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
  ): Promise<void> {
    if (state.closed) return;
    const child = loaded.child;
    if (!child) throw new Error(`Plugin has no server entry: ${loaded.id}`);
    await send(child, { type: "provider.close", connectionId });
    await state.closedPromise;
  }

  private publishProviderEvent(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    event: ProviderEvent,
  ): void {
    if (
      event.type === "timeline.item" &&
      event.item.type === "plugin" &&
      event.item.pluginId !== loaded.id
    ) {
      this.failProviderConnection(
        loaded,
        connectionId,
        state,
        new Error(
          `Provider plugin ${loaded.id} cannot emit timeline items for ${event.item.pluginId}`,
        ),
      );
      return;
    }
    if (event.type === "session.opened") {
      const knownCapabilities = new Set<string>(PROVIDER_CAPABILITIES);
      const invalidCapability = event.capabilities.find(
        (capability) =>
          knownCapabilities.has(capability) && !state.capabilities.includes(capability),
      );
      if (invalidCapability) {
        this.failProviderConnection(
          loaded,
          connectionId,
          state,
          new Error(`Provider session selected an unoffered capability: ${invalidCapability}`),
        );
        return;
      }
      const selectedCapabilities = event.capabilities;
      event = {
        ...event,
        capabilities: PROVIDER_CAPABILITIES.filter((capability) =>
          selectedCapabilities.includes(capability),
        ),
      };
      if (
        event.parentSessionId &&
        !state.sessions.get(event.parentSessionId)?.includes("session.subsession")
      ) {
        this.failProviderConnection(
          loaded,
          connectionId,
          state,
          new Error(`Provider parent session did not negotiate session.subsession`),
        );
        return;
      }
    }
    if (event.type === "session.opened") {
      state.sessions.set(event.sessionId, event.capabilities);
    }
    for (const listener of state.listeners) listener(event);
    if (event.type === "session.closed") state.sessions.delete(event.sessionId);
  }

  private failProviderConnection(
    loaded: LoadedPlugin,
    connectionId: string,
    state: RemoteProviderConnection,
    error: Error,
  ): void {
    loaded.providerConnections.delete(connectionId);
    this.failRemoteProviderConnection(state, error);
    if (loaded.child?.connected) {
      void send(loaded.child, { type: "provider.close", connectionId }).catch(() => undefined);
    }
  }

  private trackAcceptedProviderInput(state: RemoteProviderConnection, input: ProviderInput): void {
    if (input.type === "session.open" && !state.sessions.has(input.sessionId)) {
      state.sessions.set(input.sessionId, []);
    }
  }

  private handleMalformedChildMessage(
    loaded: LoadedPlugin,
    rawMessage: unknown,
    error: Error,
  ): void {
    const connectionId = readConnectionId(rawMessage);
    const state = connectionId ? loaded.providerConnections.get(connectionId) : undefined;
    if (!connectionId || !state) {
      this.appendLog(loaded.id, "stderr", `[paseo] ${error.message}`);
      terminatePluginChild(loaded.child!);
      return;
    }
    this.failProviderConnection(loaded, connectionId, state, error);
  }

  private failRemoteProviderConnection(state: RemoteProviderConnection, error: Error): void {
    if (state.closed) return;
    for (const sessionId of state.sessions.keys()) {
      const event: ProviderEvent = {
        type: "session.runtime_failed",
        sessionId,
        error: { message: error.message },
      };
      for (const listener of state.listeners) listener(event);
    }
    state.closed = true;
    state.rejectConnected(error);
    this.rejectProviderSends(state, error.message);
    state.rejectClosed(error);
  }

  private rejectProviderSends(state: RemoteProviderConnection, message: string): void {
    for (const pending of state.pendingSends.values()) pending.reject(new Error(message));
    state.pendingSends.clear();
  }

  private async handleChildClose(loaded: LoadedPlugin): Promise<void> {
    loaded.processExited = true;
    loaded.sessionSocket?.peerClosed();
    const wasPublished = this.plugins.get(loaded.id) === loaded;
    loaded.authenticationBridge?.close();
    if (wasPublished) this.plugins.delete(loaded.id);
    this.notifications.clearPlugin(loaded.id);
    this.rejectPending(loaded, `Plugin process exited: ${loaded.id}`);
    for (const state of loaded.providerConnections.values()) {
      this.failRemoteProviderConnection(state, new Error(`Plugin process exited: ${loaded.id}`));
    }
    loaded.providerConnections.clear();
    const exposures = [...loaded.tunnelExposures.values()];
    loaded.tunnelExposures.clear();
    for (const exposure of exposures) {
      if (exposure.closed) continue;
      exposure.closed = true;
      exposure.resolveClosed();
      exposure.onClosed(`Plugin process exited: ${loaded.id}`);
    }
    const reason = `Plugin process exited: ${loaded.id}`;
    if (wasPublished) this.notify(loaded.id, reason);
    await loaded.sessionClosed;
    if (wasPublished) {
      this.dependencies.onUnexpectedExit?.(loaded.id, reason);
      for (const listener of this.unexpectedExitListeners) listener(loaded.id, reason);
    }
  }

  private async stopPlugin(loaded: LoadedPlugin): Promise<void> {
    loaded.authenticationBridge?.withdraw();
    this.appendLog(loaded.id, "stdout", "[paseo] Stopping plugin");
    for (const [connectionId, state] of loaded.providerConnections) {
      if (state.connected) continue;
      this.abandonProviderConnect(
        loaded,
        connectionId,
        state,
        new Error(`Plugin stopped: ${loaded.id}`),
      );
    }
    const { child, sessionSocket, sessionClosed } = loaded;
    if (!child || !sessionSocket || !sessionClosed) {
      this.appendLog(loaded.id, "stdout", "[paseo] Plugin stopped");
      return;
    }
    // A child that is already gone emits no further "close" to wait for.
    if (child.killed || loaded.processExited) {
      sessionSocket.peerClosed();
      await sessionClosed;
      this.appendLog(loaded.id, "stdout", "[paseo] Plugin stopped");
      return;
    }
    const closed = new Promise<void>((resolve) =>
      child.on("close", () => {
        resolve();
      }),
    );
    if (child.connected) {
      await send(child, { type: "shutdown" }).catch(() => undefined);
    }
    let forceTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      if (!child.killed) child.kill("SIGTERM");
      forceTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, SOFT_SHUTDOWN_TIMEOUT_MS);
    }, SOFT_SHUTDOWN_TIMEOUT_MS);
    await closed.finally(() => {
      if (forceTimer) clearTimeout(forceTimer);
    });
    sessionSocket.peerClosed();
    await sessionClosed;
    this.appendLog(loaded.id, "stdout", "[paseo] Plugin stopped");
  }

  /** Rejects in-flight requests and closes open subscriptions with the reason. */
  private rejectPending(loaded: LoadedPlugin, message: string): void {
    loaded.authenticationBridge?.withdraw();
    for (const invocation of loaded.pending.values()) {
      clearTimeout(invocation.timeout);
      invocation.reject(new Error(message));
    }
    loaded.pending.clear();
    const subscriptions = [...loaded.subscriptions.values()];
    loaded.subscriptions.clear();
    for (const subscription of subscriptions) subscription.closed(message);
    for (const scopeId of loaded.callScopes.keys()) {
      this.closeCallScope(loaded, scopeId);
    }
  }

  private appendLog(pluginId: string, stream: PluginLogEntry["stream"], message: string): void {
    const boundedMessage = Buffer.from(message).subarray(0, MAX_LOG_LINE_BYTES).toString("utf8");
    let tail = this.logTails.get(pluginId);
    if (!tail) {
      tail = { entries: [], bytes: 0, nextSequence: 1 };
      this.logTails.set(pluginId, tail);
    }
    const entry: PluginLogEntry = {
      sequence: tail.nextSequence++,
      timestamp: new Date().toISOString(),
      stream,
      message: boundedMessage,
    };
    tail.entries.push(entry);
    tail.bytes += Buffer.byteLength(boundedMessage);
    while (tail.entries.length > MAX_LOG_ENTRIES || tail.bytes > MAX_LOG_BYTES) {
      const removed = tail.entries.shift();
      if (!removed) break;
      tail.bytes -= Buffer.byteLength(removed.message);
    }
    this.logger.info({ pluginId, ...entry }, "Plugin output");
  }

  private notify(pluginId: string, error?: string): void {
    for (const listener of this.listeners) listener(pluginId, error);
  }
}

function isSessionHelloFrame(input: { frame: string | Uint8Array; isBinary: boolean }): boolean {
  const { frame, isBinary } = input;
  if (isBinary || typeof frame !== "string") return false;
  try {
    return (JSON.parse(frame) as { type?: unknown }).type === "hello";
  } catch {
    return false;
  }
}

function readConnectionId(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const connectionId = Reflect.get(value, "connectionId");
  return typeof connectionId === "string" ? connectionId : null;
}

// COMPAT(pluginTurnTimeline): added in v0.16.0-beta.3; plugins built before the field left the SDK type read `timeline`; remove after 2027-05-31
function wireEvent<Name extends keyof PluginHookEvents>(
  name: Name,
  event: PluginHookEvents[Name],
): PluginHookEvents[Name] {
  return name === "agent.turn.after" ? { ...event, timeline: [] } : event;
}
