import { execFile } from "node:child_process";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, realpathSync, rmSync, statSync, watch } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, platform, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { Writable } from "node:stream";
import pino from "pino";
import { WebSocket } from "ws";
import { Client as McpSdkClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  AgentSnapshotPayload,
  HubExecutionAgentCreateResponse,
  HubExecutionControlAction,
  HubExecutionControlResponse,
  HubExecutionAgentStream,
  HubExecutionAgentUpdate,
  RpcErrorMessage,
  CreateAgentWorktreeTarget,
  SessionOutboundMessage,
} from "../../messages.js";
import { createPaseoDaemon, type PaseoDaemon, type PaseoDaemonConfig } from "../../bootstrap.js";
import { BuiltinPluginLoader } from "../../plugins/builtin/index.js";
import type { WebSocketLike } from "../../websocket-server.js";
import type {
  AgentClient,
  AgentCreateSessionOptions,
  AgentLaunchContext,
  AgentPromptInput,
  AgentPersistenceHandle,
  AgentSession,
  AgentSessionConfig,
  FetchCatalogOptions,
  ProviderCatalog,
} from "../../agent/agent-sdk-types.js";
import { createTestAgentClients } from "../../test-utils/fake-agent-client.js";
import { DaemonClient } from "../../test-utils/daemon-client.js";
import type { AgentStorage } from "../../agent/agent-storage.js";
import { AgentManager } from "../../agent/agent-manager.js";
import { AgentProjector } from "../../agent/agent-projections.js";
import { DaemonExecutions } from "../daemon-executions.js";
import {
  createAgentCommand,
  type CreateAgentCommandDependencies,
} from "../../agent/create-agent/create.js";
import type {
  HubRelationshipClock,
  HubRelationshipRetryPolicy,
  ScheduledRelationshipTask,
} from "../relationship-controller.js";
import type {
  HubEnrollment,
  HubEnrollmentResult,
  HubPermissionUpdate,
  HubRelationshipRemote,
  HubRevocation,
  HubSocketConnection,
  HubSocketCredentials,
  HubSocketEvents,
} from "../relationship-remote.js";
import type { DaemonPermission } from "../../authorization/index.js";
import { HubEnrollmentRejectedError } from "../relationship-remote.js";
import { readStoredWorkspaces } from "../../test-utils/workspace-registry.js";
import { withHomeAgentStorage } from "../../test-utils/agent-storage.js";

const execFileAsync = promisify(execFile);
const HUB_ORIGIN = "https://hub.test";
const SOCKET_URL = "wss://hub.test/daemon";
const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "../../../../../..");
const REMOVAL_RETRY_CODES = new Set(["EBUSY", "ENOTEMPTY", "EPERM"]);

let hubGitTemplatePromise: Promise<string> | null = null;
let hubGitTemplateDir: string | null = null;

function getHubGitTemplate(): Promise<string> {
  if (!hubGitTemplatePromise) {
    hubGitTemplatePromise = (async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "paseo-hub-git-template-"));
      execFileSync("git", ["init", "-b", "main", dir], { stdio: "ignore" });
      execFileSync("git", ["-C", dir, "config", "user.email", "hub@test.invalid"]);
      execFileSync("git", ["-C", dir, "config", "user.name", "Hub Test"]);
      execFileSync("git", ["-C", dir, "commit", "--allow-empty", "-m", "initial"], {
        stdio: "ignore",
      });
      hubGitTemplateDir = dir;
      process.once("exit", () => {
        if (hubGitTemplateDir) {
          try {
            rmSync(hubGitTemplateDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup on process exit.
          }
        }
      });
      return dir;
    })();
  }
  return hubGitTemplatePromise;
}

async function removeDirectoryAfterWritesSettle(directory: string): Promise<void> {
  for (let retry = 0; retry < 10; retry += 1) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !REMOVAL_RETRY_CODES.has(code) || retry === 9) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * (retry + 1)));
    }
  }
}

interface PersistedRelationship {
  version: number;
  state: string;
  reason?: string;
  relationship: {
    daemonId: string;
    idempotencyKey?: string;
    hubOrigin: string;
    permissions: string[];
  };
  credential?: { secret: string };
  enrollment?: { token: string };
  identity?: { serverId: string; daemonKeyFingerprint: string };
}

export interface RelationshipInvocationSnapshot {
  mode: number;
  record: PersistedRelationship;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

class TestRelationshipClock implements HubRelationshipClock, HubRelationshipRetryPolicy {
  private current = new Date("2026-07-13T00:00:00.000Z");
  private tasks: Array<{ cancelled: boolean; task: () => void }> = [];

  now(): Date {
    return this.current;
  }

  delay(attempt: number): number {
    return Math.min(8_000, 1_000 * 2 ** attempt);
  }

  schedule(_delayMs: number, task: () => void): ScheduledRelationshipTask {
    const scheduled = { cancelled: false, task };
    this.tasks.push(scheduled);
    return { cancel: () => (scheduled.cancelled = true) };
  }

  async runNext(): Promise<void> {
    while (true) {
      const scheduled = this.tasks.shift();
      if (!scheduled) throw new Error("No relationship retry is scheduled");
      if (!scheduled.cancelled) {
        scheduled.task();
        await Promise.resolve();
        return;
      }
    }
  }

  pendingTasks(): number {
    return this.tasks.filter((task) => !task.cancelled).length;
  }
}

class MemoryHubSocket extends EventEmitter implements WebSocketLike, HubSocketConnection {
  readyState = 1;
  bufferedAmount = 0;
  sent: SessionOutboundMessage[] = [];
  closed = false;
  closeCode: number | null = null;
  private messageObserved = deferred<void>();

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data !== "string") return;
    const frame = JSON.parse(data) as { type: "session"; message: SessionOutboundMessage };
    this.sent.push(frame.message);
    const observed = this.messageObserved;
    this.messageObserved = deferred<void>();
    observed.resolve();
  }

  close(code = 1000): void {
    this.closed = true;
    this.readyState = 3;
    this.closeCode = code;
    this.emit("close", code);
  }

  receive(message: unknown): void {
    this.emit("message", JSON.stringify({ type: "session", message }), false);
  }

  receiveEnvelope(message: unknown): void {
    this.emit("message", JSON.stringify(message), false);
  }

  receiveBinary(): void {
    this.emit("message", new Uint8Array([1, 2, 3]), true);
  }

  async messageFor(requestId: string): Promise<SessionOutboundMessage> {
    while (true) {
      const message = this.sent.find(
        (candidate) =>
          "payload" in candidate &&
          "requestId" in candidate.payload &&
          candidate.payload.requestId === requestId,
      );
      if (message) return message;
      await this.messageObserved.promise;
    }
  }

  async messageMatching<TMessage extends SessionOutboundMessage>(
    predicate: (message: SessionOutboundMessage) => message is TMessage,
  ): Promise<TMessage> {
    while (true) {
      const message = this.sent.find(predicate);
      if (message) return message;
      await this.messageObserved.promise;
    }
  }
}

class ControlledAgentClient implements AgentClient {
  readonly provider;
  readonly capabilities;
  private gate: Deferred<void> | null = null;
  private creationObserved = deferred<void>();
  creations = 0;
  resumes = 0;
  createdConfigs: AgentSessionConfig[] = [];

  constructor(
    private readonly client: AgentClient,
    private readonly internalClient: AgentClient,
  ) {
    this.provider = client.provider;
    this.capabilities = client.capabilities;
  }

  holdCreation(): void {
    this.gate = deferred<void>();
  }

  async creationAt(count: number): Promise<void> {
    while (this.creations < count) {
      await this.creationObserved.promise;
      this.creationObserved = deferred<void>();
    }
  }

  finishCreation(): void {
    if (!this.gate) throw new Error("Agent creation is not held");
    this.gate.resolve();
    this.gate = null;
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
    options?: AgentCreateSessionOptions,
  ): Promise<AgentSession> {
    if (config.internal) {
      return this.internalClient.createSession(config, launchContext, options);
    }
    this.creations++;
    this.createdConfigs.push({ ...config });
    this.creationObserved.resolve();
    await this.gate?.promise;
    return this.client.createSession(config, launchContext, options);
  }

  resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    if (overrides?.internal) {
      return this.internalClient.resumeSession(handle, overrides, launchContext);
    }
    this.resumes++;
    return this.client.resumeSession(handle, overrides, launchContext);
  }

  fetchCatalog(options: FetchCatalogOptions): Promise<ProviderCatalog> {
    return this.client.fetchCatalog(options);
  }

  isAvailable(): Promise<boolean> {
    return this.client.isAvailable();
  }
}

interface SocketAttempt {
  input: HubSocketCredentials;
  events: HubSocketEvents;
  socket: MemoryHubSocket;
}

class InMemoryHubRelationships implements HubRelationshipRemote {
  enrollments: HubEnrollment[] = [];
  permissionUpdates: HubPermissionUpdate[] = [];
  revocations: HubRevocation[] = [];
  sockets: SocketAttempt[] = [];
  private readonly enrollmentGates: Array<Deferred<HubEnrollmentResult>> = [];
  private readonly heldEnrollments: Array<{
    input: HubEnrollment;
    gate: Deferred<HubEnrollmentResult>;
  }> = [];
  private readonly permissionUpdateGates: Array<Deferred<{ permissions: string[] }>> = [];
  private readonly heldPermissionUpdates: Array<{
    input: HubPermissionUpdate;
    gate: Deferred<{ permissions: string[] }>;
  }> = [];
  private enrollmentObserved = deferred<void>();
  private permissionUpdateObserved = deferred<void>();
  private socketObserved = deferred<void>();
  private enrollmentRejection: 401 | 403 | null = null;
  private enrollmentPermissions: string[] | null = null;
  private updatePermissionsResponse: string[] | null = null;
  private revokeFailures = 0;
  private revocationGate: Deferred<void> | null = null;
  private readonly relationships = new Set<string>();
  readonly enrollmentSnapshots: RelationshipInvocationSnapshot[] = [];
  readonly socketSnapshots: RelationshipInvocationSnapshot[] = [];

  constructor(private readonly captureRelationship: () => RelationshipInvocationSnapshot) {}

  holdEnrollment(): void {
    this.enrollmentGates.push(deferred<HubEnrollmentResult>());
  }

  rejectNextEnrollment(statusCode: 401 | 403): void {
    this.enrollmentRejection = statusCode;
  }

  returnEnrollmentPermissions(permissions: string[]): void {
    this.enrollmentPermissions = permissions.slice();
  }

  async enroll(input: HubEnrollment): Promise<HubEnrollmentResult> {
    this.enrollmentSnapshots.push(this.captureRelationship());
    this.enrollments.push({ ...input, permissions: input.permissions.slice() });
    this.relationships.add(input.idempotencyKey);
    this.enrollmentObserved.resolve();
    if (this.enrollmentRejection) {
      const statusCode = this.enrollmentRejection;
      this.enrollmentRejection = null;
      throw new HubEnrollmentRejectedError(statusCode);
    }
    const gate = this.enrollmentGates.shift();
    if (gate) {
      this.heldEnrollments.push({ input, gate });
      return gate.promise;
    }
    return this.enrollmentResult(input);
  }

  completeEnrollment(): void {
    const held = this.heldEnrollments.at(-1);
    if (!held) throw new Error("No enrollment is waiting");
    held.gate.resolve(this.enrollmentResult(held.input));
    this.heldEnrollments.splice(this.heldEnrollments.indexOf(held), 1);
  }

  loseEnrollmentResponse(): void {
    const held = this.heldEnrollments.at(-1);
    if (!held) throw new Error("No enrollment is waiting");
    held.gate.reject(new Error("Enrollment response was lost"));
    this.heldEnrollments.splice(this.heldEnrollments.indexOf(held), 1);
  }

  rejectEnrollment(index: number, statusCode: 401 | 403): void {
    const held = this.heldEnrollments[index];
    if (!held) throw new Error(`Enrollment ${index} is not waiting`);
    held.gate.reject(new HubEnrollmentRejectedError(statusCode));
    this.heldEnrollments.splice(index, 1);
  }

  async enrollmentAt(index: number): Promise<HubEnrollment> {
    while (!this.enrollments[index]) {
      await this.enrollmentObserved.promise;
      this.enrollmentObserved = deferred<void>();
    }
    return this.enrollments[index];
  }

  failRevocations(count: number): void {
    this.revokeFailures = count;
  }

  holdRevocation(): void {
    this.revocationGate = deferred<void>();
  }

  completeRevocation(): void {
    if (!this.revocationGate) throw new Error("No revocation is waiting");
    this.revocationGate.resolve();
    this.revocationGate = null;
  }

  async revoke(input: HubRevocation): Promise<void> {
    this.revocations.push({ ...input });
    await this.revocationGate?.promise;
    if (this.revokeFailures > 0) {
      this.revokeFailures--;
      throw new Error("Hub is offline");
    }
  }

  holdPermissionUpdate(): void {
    this.permissionUpdateGates.push(deferred<{ permissions: string[] }>());
  }

  completePermissionUpdate(): void {
    const held = this.heldPermissionUpdates.shift();
    if (!held) throw new Error("No permission update is waiting");
    held.gate.resolve({
      permissions: this.updatePermissionsResponse?.slice() ?? held.input.permissions.slice(),
    });
  }

  returnUpdatePermissions(permissions: string[] | null): void {
    this.updatePermissionsResponse = permissions ? permissions.slice() : null;
  }

  async permissionUpdateAt(index: number): Promise<HubPermissionUpdate> {
    while (!this.permissionUpdates[index]) {
      await this.permissionUpdateObserved.promise;
      this.permissionUpdateObserved = deferred<void>();
    }
    return this.permissionUpdates[index];
  }

  async updatePermissions(input: HubPermissionUpdate): Promise<{ permissions: string[] }> {
    this.permissionUpdates.push({ ...input, permissions: input.permissions.slice() });
    this.permissionUpdateObserved.resolve();
    const gate = this.permissionUpdateGates.shift();
    if (gate) {
      this.heldPermissionUpdates.push({ input, gate });
      return gate.promise;
    }
    return {
      permissions: this.updatePermissionsResponse?.slice() ?? input.permissions.slice(),
    };
  }

  openSocket(input: HubSocketCredentials, events: HubSocketEvents): HubSocketConnection {
    this.socketSnapshots.push(this.captureRelationship());
    const attempt = { input: { ...input }, events, socket: new MemoryHubSocket() };
    this.sockets.push(attempt);
    this.socketObserved.resolve();
    return attempt.socket;
  }

  async socketAt(index: number): Promise<SocketAttempt> {
    while (!this.sockets[index]) {
      await this.socketObserved.promise;
      this.socketObserved = deferred<void>();
    }
    return this.sockets[index];
  }

  relationshipCount(): number {
    return this.relationships.size;
  }

  private enrollmentResult(input: HubEnrollment): HubEnrollmentResult {
    return {
      daemonId: input.daemonId,
      permissions: this.enrollmentPermissions?.slice() ?? input.permissions.slice(),
      webSocketUrl: SOCKET_URL,
    };
  }
}

interface RelationshipOperation {
  result: Promise<Record<string, unknown>>;
}

type AcceptedCreate = Omit<
  HubExecutionAgentCreateResponse["payload"],
  "agentId" | "agent" | "success"
> & {
  agentId: string;
  agent: AgentSnapshotPayload;
  success: true;
};

const providerCatalog = {
  async resolveCreateConfig(input) {
    return { modeId: input.requestedMode, providerOptions: input.providerOptions };
  },
} satisfies CreateAgentCommandDependencies["providerSnapshotManager"];

export class HubRelationshipHarness {
  private readonly clock = new TestRelationshipClock();
  private readonly remote = new InMemoryHubRelationships(() => this.captureRelationship());
  private daemon: PaseoDaemon | null = null;
  private config!: PaseoDaemonConfig;
  private root = "";
  private paseoHome = "";
  private host = "";
  private readonly logs: string[] = [];
  private readonly providerPrompts: AgentPromptInput[] = [];
  private readonly operations = new Set<Promise<unknown>>();
  private readonly claimedCliSockets = new Set<WebSocket>();
  private readonly promptsToFail = new Set<string>();
  private failNextSessionClose = false;
  private failNextModeChange = false;
  private observedEnrollments = 0;
  private observedPermissionUpdates = 0;
  private observedSockets = 0;
  private readonly codex: ControlledAgentClient;

  private constructor(
    private readonly mcpEnabled: boolean,
    private readonly agentClients?: Partial<Record<AgentProvider, AgentClient>>,
  ) {
    this.codex = new ControlledAgentClient(
      createTestAgentClients({
        supportsMcpServers: mcpEnabled,
        closeSession: async () => {
          if (!this.failNextSessionClose) return;
          this.failNextSessionClose = false;
          throw new Error("Requested provider session close failure");
        },
        beforeSetMode: async () => {
          if (!this.failNextModeChange) return;
          this.failNextModeChange = false;
          throw new Error("Requested provider mode change failure");
        },
        onStartTurn: (prompt) => {
          const promptText = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
          if (this.promptsToFail.delete(promptText)) {
            throw new Error("Requested provider prompt startup failure");
          }
          this.providerPrompts.push(prompt);
        },
      }).codex,
      createTestAgentClients({ supportsMcpServers: mcpEnabled }).codex,
    );
  }

  static async start(): Promise<HubRelationshipHarness> {
    return this.launch(false);
  }

  static async startWithAgentMcp(): Promise<HubRelationshipHarness> {
    return this.launch(true);
  }

  static async startWithRealAgentClients(
    agentClients: Partial<Record<AgentProvider, AgentClient>>,
  ): Promise<HubRelationshipHarness> {
    return this.launch(true, agentClients);
  }

  private static async launch(
    mcpEnabled: boolean,
    agentClients?: Partial<Record<AgentProvider, AgentClient>>,
  ): Promise<HubRelationshipHarness> {
    const harness = new HubRelationshipHarness(mcpEnabled, agentClients);
    await harness.createHome();
    await harness.startDaemon();
    return harness;
  }

  holdEnrollment(): void {
    this.remote.holdEnrollment();
  }

  beginConnect(
    token = "ceremony-token",
    hubUrl = HUB_ORIGIN,
    execute = true,
  ): RelationshipOperation {
    return {
      result: this.withClient(
        async (client) =>
          (await client.connectHub(hubUrl, token, execute ? ["hub.execute"] : [])).status,
      ),
    };
  }

  async status(): Promise<Record<string, unknown>> {
    return this.withClient(async (client) => (await client.getHubStatus()).status);
  }

  async disconnect(force = false): Promise<Record<string, unknown>> {
    return this.withClient(async (client) => {
      const { status, warning } = await client.disconnectHub(force);
      return { ...status, ...(warning ? { warning } : {}) };
    });
  }

  async grantPermission(permission: string): Promise<Record<string, unknown>> {
    return this.withClient(
      async (client) => (await client.updateHubPermissions({ grant: [permission] })).status,
    );
  }

  async revokePermission(permission: string): Promise<Record<string, unknown>> {
    return this.withClient(
      async (client) => (await client.updateHubPermissions({ revoke: [permission] })).status,
    );
  }

  beginDisconnect(force = false): RelationshipOperation {
    return { result: this.disconnect(force) };
  }

  async relationshipStateBecomes(expected: string | null): Promise<void> {
    const observed = deferred<void>();
    const watcher = watch(this.paseoHome, () => {
      if ((this.relationshipFile()?.state ?? null) === expected) observed.resolve();
    });
    if ((this.relationshipFile()?.state ?? null) === expected) observed.resolve();
    try {
      await observed.promise;
    } finally {
      watcher.close();
    }
  }

  async connectionStateBecomes(expected: string): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await this.status()).state === expected) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Hub connection state did not become ${expected}`);
  }

  async manageRelationshipFromExternalSocket(): Promise<SessionOutboundMessage[]> {
    const address = Object.values(networkInterfaces())
      .flat()
      .find((candidate) => candidate?.family === "IPv4" && !candidate.internal)?.address;
    if (!address)
      throw new Error("No non-loopback IPv4 address is available for the external test");
    const target = this.daemon?.getListenTarget();
    if (!target || target.type !== "tcp") throw new Error("Daemon did not bind TCP");
    const socket = await this.openClaimedCliSocket(`ws://${address}:${target.port}/ws`);
    const messages = [
      {
        type: "hub.management.daemon.connect.request",
        requestId: "external-hub-connect",
        hubUrl: HUB_ORIGIN,
        token: "external-token",
      },
      { type: "hub.management.daemon.get_status.request", requestId: "external-hub-status" },
      {
        type: "hub.management.daemon.disconnect.request",
        requestId: "external-hub-disconnect",
        force: false,
      },
    ];
    const responses: SessionOutboundMessage[] = [];
    for (const message of messages) {
      socket.send(JSON.stringify({ type: "session", message }));
      responses.push((await this.nextSocketEnvelope(socket)).message);
    }
    await this.closeClaimedCliSocket(socket);
    return responses;
  }

  async connectFromBrowserSocket(): Promise<SessionOutboundMessage> {
    const target = this.daemon?.getListenTarget();
    if (!target || target.type !== "tcp") throw new Error("Daemon did not bind TCP");
    const socket = await this.openClaimedCliSocket(`ws://127.0.0.1:${target.port}/ws`, {
      origin: `http://127.0.0.1:${target.port}`,
    });
    socket.send(
      JSON.stringify({
        type: "session",
        message: {
          type: "hub.management.daemon.connect.request",
          requestId: "browser-hub-connect",
          hubUrl: HUB_ORIGIN,
          token: "browser-token",
          permissions: [],
        },
      }),
    );
    const response = (await this.nextSocketEnvelope(socket)).message;
    await this.closeClaimedCliSocket(socket);
    return response;
  }

  async enrollmentBegins(): Promise<HubEnrollment> {
    return this.remote.enrollmentAt(this.observedEnrollments++);
  }

  completeEnrollment(): void {
    this.remote.completeEnrollment();
  }

  returnEnrollmentPermissions(permissions: string[]): void {
    this.remote.returnEnrollmentPermissions(permissions);
  }

  holdPermissionUpdate(): void {
    this.remote.holdPermissionUpdate();
  }

  completePermissionUpdate(): void {
    this.remote.completePermissionUpdate();
  }

  returnUpdatePermissions(permissions: string[] | null): void {
    this.remote.returnUpdatePermissions(permissions);
  }

  async permissionUpdateBegins(): Promise<HubPermissionUpdate> {
    return this.remote.permissionUpdateAt(this.observedPermissionUpdates++);
  }

  permissionUpdateAttempts(): HubPermissionUpdate[] {
    return this.remote.permissionUpdates.map((input) => ({
      ...input,
      permissions: input.permissions.slice(),
    }));
  }

  loseEnrollmentResponse(): void {
    this.remote.loseEnrollmentResponse();
  }

  rejectEnrollment(index: number, statusCode: 401 | 403): void {
    this.remote.rejectEnrollment(index, statusCode);
  }

  pendingRelationshipRetries(): number {
    return this.clock.pendingTasks();
  }

  rejectNextEnrollment(statusCode: 401 | 403): void {
    this.remote.rejectNextEnrollment(statusCode);
  }

  failRevocations(count: number): void {
    this.remote.failRevocations(count);
  }

  holdRevocation(): void {
    this.remote.holdRevocation();
  }

  completeRevocation(): void {
    this.remote.completeRevocation();
  }

  failProviderPromptStart(prompt = "Create through the Hub"): void {
    this.promptsToFail.add(prompt);
  }

  failNextProviderModeChange(): void {
    this.failNextModeChange = true;
  }

  failNextProviderSessionClose(): void {
    this.failNextSessionClose = true;
  }

  async socketDialed(): Promise<void> {
    await this.remote.socketAt(this.observedSockets++);
  }

  connectLatestSocket(): void {
    const socket = this.latestSocket();
    socket.events.connected(socket.socket, "session-v1");
    socket.socket.receiveEnvelope({
      type: "hello",
      clientId: `hub:${socket.input.daemonId}`,
      clientType: "hub",
      protocolVersion: 1,
    });
  }

  connectLatestLegacySocket(): void {
    const socket = this.latestSocket();
    socket.events.connected(socket.socket, "legacy");
  }

  rejectLatestSocket(statusCode: 401 | 403): void {
    this.latestSocket().events.rejected(statusCode);
  }

  rejectRelationship(code: 4403 | 401 | 403): void {
    if (code === 4403) {
      this.closeLatestSocket(code);
      return;
    }
    this.rejectLatestSocket(code);
  }

  closeLatestSocket(code: number, reason?: string): void {
    const socket = this.latestSocket();
    socket.events.closed(code, reason);
    socket.socket.close(code);
  }

  connectSocket(index: number): void {
    const socket = this.remote.sockets[index];
    if (!socket) throw new Error(`Socket ${index} does not exist`);
    socket.events.connected(socket.socket, "session-v1");
    socket.socket.receiveEnvelope({
      type: "hello",
      clientId: `hub:${socket.input.daemonId}`,
      clientType: "hub",
      protocolVersion: 1,
    });
  }

  closeSocket(index: number, code: number): void {
    const socket = this.remote.sockets[index];
    if (!socket) throw new Error(`Socket ${index} does not exist`);
    socket.events.closed(code);
    socket.socket.close(code);
  }

  async requestOrdinary(message: {
    type: string;
    requestId: string;
    [key: string]: unknown;
  }): Promise<SessionOutboundMessage> {
    const socket = this.latestSocket().socket;
    socket.receive(message);
    return socket.messageFor(message.requestId);
  }

  sendHubRequestOnLatest(message: unknown): SessionOutboundMessage[] {
    const socket = this.latestSocket().socket;
    socket.receive(message);
    return socket.sent.slice();
  }

  holdAgentCreation(): void {
    this.codex.holdCreation();
  }

  beginOwnedCreate(
    requestId: string,
    executionId = "execution-race",
    options: {
      provider?: AgentProvider;
      model?: string;
      workspaceId?: string;
      worktree?: CreateAgentWorktreeTarget;
      prompt?: string;
      modeId?: string;
      thinkingOptionId?: string;
      featureValues?: Record<string, unknown>;
      mcpServers?: AgentSessionConfig["mcpServers"];
      providerOptions?: AgentSessionConfig["providerOptions"];
      toolPolicy?: AgentSessionConfig["toolPolicy"];
    } = {},
  ): void {
    const { prompt = "Create through the Hub", provider = "codex", ...requestOptions } = options;
    this.latestSocket().socket.receive({
      type: "hub.execution.agent.create.request",
      requestId,
      executionId,
      provider,
      cwd: this.root,
      prompt,
      ...requestOptions,
    });
  }

  async agentCreationAttempts(count: number): Promise<void> {
    await this.codex.creationAt(count);
  }

  finishAgentCreation(): void {
    this.codex.finishCreation();
  }

  async ownedCreateResult(requestId: string): Promise<SessionOutboundMessage> {
    return this.latestSocket().socket.messageFor(requestId);
  }

  async controlExecution(
    executionId: string,
    action: HubExecutionControlAction,
    requestId = `${action}-${executionId}`,
  ): Promise<HubExecutionControlResponse["payload"]> {
    this.beginExecutionControl(requestId, executionId, action);
    return this.executionControlResult(requestId);
  }

  beginExecutionControl(
    requestId: string,
    executionId: string,
    action: HubExecutionControlAction,
  ): void {
    this.latestSocket().socket.receive({
      type: "hub.execution.control.request",
      requestId,
      executionId,
      action,
    });
  }

  async executionControlResult(requestId: string): Promise<HubExecutionControlResponse["payload"]> {
    const response = (await this.latestSocket().socket.messageFor(
      requestId,
    )) as HubExecutionControlResponse;
    return response.payload;
  }

  interruptExecution(
    executionId: string,
    requestId?: string,
  ): Promise<HubExecutionControlResponse["payload"]> {
    return this.controlExecution(executionId, "interrupt", requestId);
  }

  archiveExecution(
    executionId: string,
    requestId?: string,
  ): Promise<HubExecutionControlResponse["payload"]> {
    return this.controlExecution(executionId, "archive", requestId);
  }

  async durableOwnedAgentIds(): Promise<string[]> {
    return (await this.daemon!.agentStorage.listAll())
      .filter((record) => record.owner?.kind === "daemon")
      .map((record) => record.id);
  }

  async durableOwnedAgentIdsOnDisk(): Promise<string[]> {
    const records = await withHomeAgentStorage(this.paseoHome, (storage) => storage.listAll());
    return records.filter((record) => record.owner?.kind === "daemon").map((record) => record.id);
  }

  activeOwnedAgentIds(): string[] {
    return this.daemon!.agentManager.listAgents()
      .filter((agent) => agent.owner?.kind === "daemon")
      .map((agent) => agent.id);
  }

  ownedAgentIsRunning(agentId: string): boolean {
    return this.daemon!.agentManager.hasInFlightRun(agentId);
  }

  async ownedAgentArchivedAt(agentId: string): Promise<string | null> {
    return (await this.daemon!.agentStorage.get(agentId))?.archivedAt ?? null;
  }

  async ownedWorkspaceArchivedAt(agentId: string): Promise<string | null> {
    const agent = await this.daemon!.agentStorage.get(agentId);
    if (!agent) throw new Error(`Owned agent ${agentId} does not exist`);
    if (!agent.workspaceId) throw new Error(`Owned agent ${agentId} has no workspace`);
    return this.workspaceArchivedAt(agent.workspaceId);
  }

  async archivedWorkspaceAt(workspaceId: string): Promise<string | null> {
    return this.workspaceArchivedAt(workspaceId);
  }

  async createWorkspaceTerminal(workspaceId: string, cwd = this.root): Promise<string> {
    const terminal = await this.daemon!.terminalManager.createTerminal({
      cwd,
      workspaceId,
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
    });
    return terminal.id;
  }

  terminalExists(terminalId: string): boolean {
    return this.daemon!.terminalManager.getTerminal(terminalId) !== undefined;
  }

  async createForeignExecution(executionId: string): Promise<string> {
    const agent = await this.daemon!.agentManager.createAgent(
      { provider: "codex", cwd: this.root },
      undefined,
      {
        workspaceId: "foreign-workspace",
        owner: { kind: "daemon", daemonId: "another-daemon", executionId },
      },
    );
    return agent.id;
  }

  async agentRemainsAvailable(agentId: string): Promise<boolean> {
    const record = await this.daemon!.agentStorage.get(agentId);
    return this.daemon!.agentManager.getAgent(agentId) !== null && !record?.archivedAt;
  }

  agentSubscriptionCount(): number {
    return this.daemon!.agentManager.subscriptionCount();
  }

  async hubExecutionIntentFiles(): Promise<string[]> {
    const directory = path.join(this.paseoHome, "hub-executions");
    return existsSync(directory) ? readdir(directory) : [];
  }

  socketDeliveredResponse(socketIndex: number, requestId: string): boolean {
    const socket = this.remote.sockets[socketIndex];
    if (!socket) throw new Error(`Socket ${socketIndex} does not exist`);
    return socket.socket.sent.some(
      (message) =>
        "payload" in message &&
        "requestId" in message.payload &&
        message.payload.requestId === requestId,
    );
  }

  providerCreations(): number {
    return this.codex.creations;
  }

  executionProviderCreations(): number {
    return this.codex.createdConfigs.filter((config) => config.internal !== true).length;
  }

  providerResumes(): number {
    return this.codex.resumes;
  }

  providerPromptTexts(): string[] {
    return this.providerPrompts.map((prompt) =>
      typeof prompt === "string" ? prompt : JSON.stringify(prompt),
    );
  }

  latestProviderCreateConfig(): AgentSessionConfig | null {
    return this.codex.createdConfigs.at(-1) ?? null;
  }

  hubMessages(): SessionOutboundMessage[] {
    return this.remote.sockets.flatMap(({ socket }) => socket.sent);
  }

  latestCreatedCwd(): string | null {
    return this.codex.createdConfigs.at(-1)?.cwd ?? null;
  }

  repoRoot(): string {
    return this.root;
  }

  repoExists(): boolean {
    return existsSync(this.root);
  }

  private workspaceArchivedAt(workspaceId: string): string | null {
    const records = readStoredWorkspaces(this.paseoHome);
    return records.find((workspace) => workspace.workspaceId === workspaceId)?.archivedAt ?? null;
  }

  async worktreeState(worktreePath: string): Promise<{ exists: boolean; listed: boolean }> {
    const { stdout } = await execFileAsync("git", [
      "-C",
      this.root,
      "worktree",
      "list",
      "--porcelain",
    ]);
    const listedPaths = stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => this.comparablePath(line.slice("worktree ".length)));
    return {
      exists: existsSync(worktreePath),
      listed: listedPaths.includes(this.comparablePath(worktreePath)),
    };
  }

  pathsReferToSameLocation(left: string, right: string): boolean {
    return this.comparablePath(left) === this.comparablePath(right);
  }

  async createBranch(branch: string): Promise<void> {
    await execFileAsync("git", ["-C", this.root, "branch", branch]);
  }

  async currentBranch(cwd: string): Promise<string> {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "branch", "--show-current"]);
    return stdout.trim();
  }

  async ownedPermissionRequest(agentId: string) {
    const message = await this.latestSocket().socket.messageMatching(
      (candidate): candidate is HubExecutionAgentStream =>
        candidate.type === "hub.execution.agent.stream" &&
        candidate.payload.agentId === agentId &&
        candidate.payload.event.type === "permission_requested",
    );
    if (message.payload.event.type !== "permission_requested") {
      throw new Error(`Owned agent ${agentId} did not request permission`);
    }
    return message.payload.event.request;
  }

  async allowOwnedPermission(agentId: string, requestId: string): Promise<void> {
    await this.daemon!.agentManager.respondToPermission(agentId, requestId, { behavior: "allow" });
  }

  async denyOwnedPermission(agentId: string, requestId: string): Promise<void> {
    await this.daemon!.agentManager.respondToPermission(agentId, requestId, { behavior: "deny" });
  }

  ownedStreamEvents(agentId: string): HubExecutionAgentStream["payload"]["event"][] {
    return this.latestSocket().socket.sent.flatMap((message) =>
      message.type === "hub.execution.agent.stream" && message.payload.agentId === agentId
        ? [message.payload.event]
        : [],
    );
  }

  async ownedAgentDiagnostic(agentId: string): Promise<{
    lifecycle: string;
    lastError?: string;
    assistantText?: string;
    timelineTypes: string[];
  }> {
    const agent = this.daemon!.agentManager.getAgent(agentId);
    if (!agent) throw new Error(`Owned agent ${agentId} does not exist`);
    const timeline = await this.daemon!.agentManager.getTimeline(agentId);
    const assistantText = timeline
      .flatMap((item) => (item.type === "assistant_message" ? [item.text] : []))
      .join("");
    return {
      lifecycle: agent.lifecycle,
      ...(agent.lastError ? { lastError: agent.lastError } : {}),
      ...(assistantText ? { assistantText } : {}),
      timelineTypes: timeline.map((item) => item.type),
    };
  }

  async listedWorktrees(): Promise<string[]> {
    const { stdout } = await execFileAsync("git", [
      "-C",
      this.root,
      "worktree",
      "list",
      "--porcelain",
    ]);
    return stdout
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length));
  }

  async createSiblingWorkspace(cwd: string): Promise<string> {
    const client = await this.trustedClient();
    try {
      const result = await client.createWorkspace({
        source: { kind: "directory", path: cwd },
        title: "sibling",
      });
      if (!result.workspace) throw new Error(result.error ?? "Failed to create sibling workspace");
      return result.workspace.id;
    } finally {
      await client.close();
    }
  }

  async createOwnedConcurrently(executionId = "execution-1"): Promise<{
    first: AcceptedCreate;
    duplicate: AcceptedCreate;
  }> {
    this.beginOwnedCreate("create-1", executionId);
    this.beginOwnedCreate("create-2", executionId);
    const first = await this.acceptedCreate("create-1");
    const duplicate = await this.acceptedCreate("create-2");
    return { first, duplicate };
  }

  async ownedUpdate(agentId: string): Promise<HubExecutionAgentUpdate["payload"]> {
    const message = await this.latestSocket().socket.messageMatching(
      (candidate): candidate is HubExecutionAgentUpdate =>
        candidate.type === "hub.execution.agent.update" && candidate.payload.agentId === agentId,
    );
    return message.payload;
  }

  async ownedRunningUpdate(agentId: string): Promise<HubExecutionAgentUpdate["payload"]> {
    const message = await this.latestSocket().socket.messageMatching(
      (candidate): candidate is HubExecutionAgentUpdate =>
        candidate.type === "hub.execution.agent.update" &&
        candidate.payload.agentId === agentId &&
        candidate.payload.agent.status === "running",
    );
    return message.payload;
  }

  async ownedTurnCompletion(agentId: string): Promise<HubExecutionAgentStream["payload"]> {
    const socket = this.latestSocket().socket;
    const completed = await socket.messageMatching(
      (candidate): candidate is HubExecutionAgentStream =>
        candidate.type === "hub.execution.agent.stream" &&
        candidate.payload.agentId === agentId &&
        candidate.payload.event.type === "turn_completed",
    );
    return completed.payload;
  }

  async ownedTurnFailure(agentId: string): Promise<HubExecutionAgentStream["payload"]> {
    const failed = await this.latestSocket().socket.messageMatching(
      (candidate): candidate is HubExecutionAgentStream =>
        candidate.type === "hub.execution.agent.stream" &&
        candidate.payload.agentId === agentId &&
        candidate.payload.event.type === "turn_failed",
    );
    return failed.payload;
  }

  latestOwnedTurnCompletions(agentId: string): number {
    return this.latestSocket().socket.sent.filter(
      (message) =>
        message.type === "hub.execution.agent.stream" &&
        message.payload.agentId === agentId &&
        message.payload.event.type === "turn_completed",
    ).length;
  }

  async ownedStream(agentId: string): Promise<HubExecutionAgentStream["payload"]> {
    const message = await this.latestSocket().socket.messageMatching(
      (candidate): candidate is HubExecutionAgentStream =>
        candidate.type === "hub.execution.agent.stream" && candidate.payload.agentId === agentId,
    );
    return message.payload;
  }

  async createUnrelatedLocalAgent(): Promise<string> {
    const agent = await this.daemon!.agentManager.createAgent(
      { provider: "codex", cwd: this.root },
      undefined,
      { workspaceId: "local-workspace" },
    );
    return agent.id;
  }

  async deniedSteering(agentId: string): Promise<RpcErrorMessage["payload"]> {
    const requestId = "denied-steer";
    this.latestSocket().socket.receive({
      type: "send_agent_message_request",
      requestId,
      agentId,
      text: "This must not run",
    });
    return ((await this.latestSocket().socket.messageFor(requestId)) as RpcErrorMessage).payload;
  }

  async deniedBrowserDispatch(): Promise<RpcErrorMessage["payload"]> {
    const requestId = "browser-1";
    this.latestSocket().socket.receive({
      type: "browser.automation.execute.response",
      payload: {
        requestId,
        ok: false,
        error: { code: "browser_denied", message: "denied", retryable: false },
      },
    });
    return ((await this.latestSocket().socket.messageFor(requestId)) as RpcErrorMessage).payload;
  }

  observedAgentIds(): string[] {
    return this.remote.sockets.flatMap(({ socket }) =>
      socket.sent.flatMap((message) => {
        if (message.type === "hub.execution.agent.update") return [message.payload.agentId];
        if (message.type === "hub.execution.agent.stream") return [message.payload.agentId];
        return [];
      }),
    );
  }

  observedTrustedLifecycleMessages(): string[] {
    return this.remote.sockets.flatMap(({ socket }) =>
      socket.sent
        .filter((message) => message.type === "status")
        .map((message) => message.payload.status),
    );
  }

  serverInfoPermissions(): string[][] {
    return this.remote.sockets.flatMap(({ socket }) =>
      socket.sent.flatMap((message) =>
        message.type === "status" && message.payload.status === "server_info"
          ? [message.payload.permissions ?? []]
          : [],
      ),
    );
  }

  probeTrustedHello(): number | null {
    const socket = this.latestSocket().socket;
    socket.receiveEnvelope({
      type: "hello",
      clientId: "hub-must-not-resume",
      clientType: "browser",
      protocolVersion: 1,
      capabilities: { voice: true, pushNotifications: true },
    });
    return socket.closeCode;
  }

  probeBinaryFrame(): number | null {
    const socket = this.latestSocket().socket;
    socket.receiveBinary();
    return socket.closeCode;
  }

  async trustedBroadcastCount(): Promise<number> {
    const before = this.daemonConfigBroadcasts();
    const client = await this.trustedClient();
    try {
      await client.patchDaemonConfig({ appendSystemPrompt: "hub-broadcast-isolation" });
      this.beginOwnedCreate("broadcast-barrier", "broadcast-barrier");
      await this.acceptedCreate("broadcast-barrier");
      return this.daemonConfigBroadcasts() - before;
    } finally {
      await client.close();
    }
  }

  async trustedSetRelayRequirement(relayRequiresAuth: boolean) {
    return this.withClient((client) => client.setAccessPolicy({ relayRequiresAuth }));
  }

  async trustedAccessStatus() {
    return this.withClient((client) => client.getAccessStatus());
  }

  async trustedDaemonStatus() {
    const client = await this.trustedClient();
    try {
      return await client.getDaemonStatus();
    } finally {
      await client.close();
    }
  }

  async reconnectAndRetry(executionId = "execution-1") {
    this.closeLatestSocket(1006);
    await this.retry();
    this.connectLatestSocket();
    this.beginOwnedCreate("reconnect-retry", executionId);
    return this.acceptedCreate("reconnect-retry");
  }

  async reconstructAndReplay(executionId = "execution-1") {
    return await withHomeAgentStorage(this.paseoHome, async (storage) => {
      const manager = new AgentManager({
        clients: createTestAgentClients(),
        registry: storage,
        logger: pino({ level: "silent" }),
      });
      const executions = this.executionsForReconstruction(manager, storage);
      const replay = await executions.create(this.ownedCreateInput(executionId));
      const durableAgentCount = (await storage.listAll()).filter(
        (record) => record.owner?.kind === "daemon",
      ).length;
      return { replay, durableAgentCount };
    });
  }

  async removeOwnedAgent(agentId: string) {
    await this.daemon!.agentStorage.remove(agentId);
    const records = await withHomeAgentStorage(this.paseoHome, (storage) => storage.listAll());
    return {
      durableAgentCount: records.filter((record) => record.owner?.kind === "daemon").length,
    };
  }

  socketAttempts(): number {
    return this.remote.sockets.length;
  }

  revocationAttempts(): number {
    return this.remote.revocations.length;
  }

  latestRevocation(): HubRevocation | null {
    return this.remote.revocations.at(-1) ?? null;
  }

  enrollmentAttempts(): HubEnrollment[] {
    return this.remote.enrollments.map((input) => ({
      ...input,
      permissions: input.permissions.slice(),
    }));
  }

  enrollmentInvocation(index = 0): RelationshipInvocationSnapshot {
    const snapshot = this.remote.enrollmentSnapshots[index];
    if (!snapshot) throw new Error(`Enrollment invocation ${index} does not exist`);
    return snapshot;
  }

  socketInvocation(index = 0): RelationshipInvocationSnapshot {
    const snapshot = this.remote.socketSnapshots[index];
    if (!snapshot) throw new Error(`Socket invocation ${index} does not exist`);
    return snapshot;
  }

  enrolledRelationships(): number {
    return this.remote.relationshipCount();
  }

  loggableValues(status: Record<string, unknown>): string {
    return JSON.stringify({ status, logs: this.logs });
  }

  homePath(): string {
    return this.paseoHome;
  }

  daemonPublicKeyB64(): string {
    const file = path.join(this.paseoHome, "daemon-keypair.json");
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { publicKeyB64: string };
    return parsed.publicKeyB64;
  }

  relationshipFile(): PersistedRelationship | null {
    const file = path.join(this.paseoHome, "hub-relationship.json");
    if (!existsSync(file)) return null;
    return JSON.parse(readFileSync(file, "utf8")) as PersistedRelationship;
  }

  relationshipFileMode(): number {
    return statSync(path.join(this.paseoHome, "hub-relationship.json")).mode & 0o777;
  }

  async corruptRelationshipFile(contents = "{not-json"): Promise<void> {
    await this.stopDaemon();
    await writeFile(path.join(this.paseoHome, "hub-relationship.json"), contents, "utf8");
  }

  async quarantinedRelationshipFiles(): Promise<string[]> {
    return (await readdir(this.paseoHome)).filter((file) =>
      file.startsWith("hub-relationship.invalid-"),
    );
  }

  async startStoppedDaemon(): Promise<void> {
    await this.startDaemon();
  }

  async storedOwnedStatus(agentId: string): Promise<string | null> {
    return (await this.daemon!.agentStorage.get(agentId))?.lastStatus ?? null;
  }

  private captureRelationship(): RelationshipInvocationSnapshot {
    const record = this.relationshipFile();
    if (!record) throw new Error("Relationship authority was not persisted before invocation");
    return { mode: this.relationshipFileMode(), record };
  }

  async retry(): Promise<void> {
    await this.clock.runNext();
  }

  async restartDaemon(): Promise<void> {
    await this.stopDaemon();
    await this.startDaemon();
  }

  async shutdownDaemon(): Promise<void> {
    await this.stopDaemon();
  }

  async close(): Promise<void> {
    await this.stopDaemon();
    await Promise.allSettled(this.operations);
    await Promise.all(
      [...this.claimedCliSockets].map((socket) => this.closeClaimedCliSocket(socket)),
    );
    await this.removeRoot();
  }

  private async createHome(): Promise<void> {
    this.root = await mkdtemp(path.join(tmpdir(), "paseo-hub-relationship-"));
    await cp(await getHubGitTemplate(), this.root, { recursive: true });
    this.paseoHome = path.join(this.root, ".paseo");
    await mkdir(this.paseoHome, { recursive: true });
    this.config = {
      listen: "0.0.0.0:0",
      paseoHome: this.paseoHome,
      corsAllowedOrigins: [],
      hostnames: true,
      mcpEnabled: this.mcpEnabled,
      mcpDebug: false,
      agentClients: this.agentClients ?? {
        ...createTestAgentClients(),
        codex: this.codex,
      },
      agentStoragePath: path.join(this.paseoHome, "agents"),
      relayEnabled: false,
      relayEndpoint: "relay.paseo.sh:443",
      appBaseUrl: "https://app.paseo.sh",
    };
  }

  private async startDaemon(): Promise<void> {
    const destination = new Writable({
      write: (chunk, _encoding, done) => {
        this.logs.push(String(chunk));
        done();
      },
    });
    this.daemon = await createPaseoDaemon(this.config, pino({ level: "trace" }, destination), {
      builtinPlugins: new BuiltinPluginLoader(undefined, []),
      lazyTerminalWorker: true,
      hubRelationshipRemote: this.remote,
      hubRelationshipClock: this.clock,
      hubRelationshipRetryPolicy: this.clock,
      createHubDaemonId: () => "daemon-test",
    });
    await this.daemon.start();
    const target = this.daemon.getListenTarget();
    if (!target || target.type !== "tcp") throw new Error("Daemon did not bind TCP");
    this.host = `127.0.0.1:${target.port}`;
  }

  private async stopDaemon(): Promise<void> {
    await this.daemon?.stop();
    this.daemon = null;
  }

  withTrustedClient<T>(action: (client: DaemonClient) => Promise<T>): Promise<T> {
    return this.withClient(action);
  }

  withClientPermissions<T>(
    permissions: readonly DaemonPermission[],
    action: (client: DaemonClient) => Promise<T>,
  ): Promise<T> {
    return this.withClient(action, permissions);
  }

  async spawnSubagentViaLatestMcp(input: {
    provider: string;
    title: string;
    initialPrompt: string;
    modeId?: string;
    subscribe?: boolean;
  }): Promise<{ agentId: string }> {
    const paseoMcp = this.latestProviderCreateConfig()?.mcpServers?.paseo;
    if (!paseoMcp || paseoMcp.type !== "http") {
      throw new Error("Latest created agent did not receive an HTTP Paseo MCP configuration");
    }
    const client = new McpSdkClient({ name: "hub-test-mcp-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(paseoMcp.url), {
      requestInit: paseoMcp.headers ? { headers: paseoMcp.headers } : undefined,
    });
    await client.connect(transport);
    try {
      const result = await client.callTool({
        name: "create_agent",
        arguments: {
          provider: input.provider,
          title: input.title,
          initialPrompt: input.initialPrompt,
          ...(input.subscribe !== undefined ? { subscribe: input.subscribe } : {}),
          ...(input.modeId ? { settings: { modeId: input.modeId } } : {}),
        },
      });
      if (result.isError) {
        throw new Error(`MCP create_agent failed: ${JSON.stringify(result)}`);
      }
      const structured = result.structuredContent as { agentId?: unknown } | undefined;
      if (typeof structured?.agentId !== "string") {
        throw new Error(`MCP create_agent returned no agentId: ${JSON.stringify(result)}`);
      }
      return { agentId: structured.agentId };
    } finally {
      await client.close();
    }
  }

  private withClient<T>(
    action: (client: DaemonClient) => Promise<T>,
    sessionPermissions?: readonly DaemonPermission[],
  ): Promise<T> {
    return this.trackOperation(
      (async () => {
        const client = await this.trustedClient(sessionPermissions);
        try {
          return await action(client);
        } finally {
          await client.close();
        }
      })(),
    );
  }

  runCli(args: string[]): Promise<Record<string, unknown>> {
    return this.trackOperation(this.executeCli(args));
  }

  private async executeCli(args: string[]): Promise<Record<string, unknown>> {
    const entrypoint = path.join(import.meta.dirname, "hub-cli-entry.ts");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--conditions=source",
        "--import",
        "tsx",
        entrypoint,
        ...args,
        "--host",
        this.host,
        "--json",
      ],
      { cwd: REPOSITORY_ROOT, env: { ...process.env, NO_COLOR: "1" } },
    );
    const parsed = JSON.parse(stdout) as unknown;
    if (Array.isArray(parsed)) return parsed[0] as Record<string, unknown>;
    return parsed as Record<string, unknown>;
  }

  private trackOperation<T>(process: Promise<T>): Promise<T> {
    this.operations.add(process);
    void process.then(
      () => this.operations.delete(process),
      () => this.operations.delete(process),
    );
    return process;
  }

  private nextSocketEnvelope(socket: WebSocket): Promise<{ message: SessionOutboundMessage }> {
    return new Promise((resolve, reject) => {
      socket.once("message", (data) => {
        try {
          resolve(JSON.parse(data.toString()) as { message: SessionOutboundMessage });
        } catch (error) {
          reject(error);
        }
      });
      socket.once("error", reject);
    });
  }

  private async openClaimedCliSocket(
    url: string,
    options: { origin?: string } = {},
  ): Promise<WebSocket> {
    const socket = new WebSocket(url, options);
    this.claimedCliSockets.add(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(
      JSON.stringify({
        type: "hello",
        clientId: "external-claimed-cli",
        clientType: "cli",
        protocolVersion: 1,
      }),
    );
    await this.nextSocketEnvelope(socket);
    return socket;
  }

  private async closeClaimedCliSocket(socket: WebSocket): Promise<void> {
    this.claimedCliSockets.delete(socket);
    if (socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.terminate();
    await closed;
  }

  private comparablePath(value: string): string {
    const resolved = path.resolve(value);
    let canonical = resolved;
    try {
      canonical = realpathSync.native(resolved);
    } catch {
      // An archived worktree no longer exists, so compare its normalized target path.
    }
    const normalized = path.normalize(canonical);
    return platform() === "win32" ? normalized.toLowerCase() : normalized;
  }

  private async removeRoot(): Promise<void> {
    await removeDirectoryAfterWritesSettle(this.root);
  }

  private latestSocket(): SocketAttempt {
    const socket = this.remote.sockets.at(-1);
    if (!socket) throw new Error("No Hub socket has been opened");
    return socket;
  }

  private async acceptedCreate(requestId: string): Promise<AcceptedCreate> {
    const message = (await this.latestSocket().socket.messageFor(
      requestId,
    )) as HubExecutionAgentCreateResponse;
    if (!message.payload.success || !message.payload.agentId || !message.payload.agent) {
      throw new Error(message.payload.error ?? "Hub agent creation failed");
    }
    return {
      ...message.payload,
      success: true,
      agentId: message.payload.agentId,
      agent: message.payload.agent,
    };
  }

  private ownedCreateInput(executionId: string) {
    return {
      executionId,
      provider: "codex",
      cwd: this.root,
      prompt: "Create through the Hub",
    };
  }

  private executionsForReconstruction(manager: AgentManager, storage: AgentStorage) {
    return new DaemonExecutions({
      daemonId: this.relationshipFile()!.relationship.daemonId,
      agentManager: manager,
      agentStorage: storage,
      agentProjector: new AgentProjector({
        agentManager: manager,
        providerSnapshotManager: {
          listRegisteredProviderIds: () => manager.getRegisteredProviderIds(),
          peek: () => ({ modes: [] }),
        },
      }),
      createAgent: (input) =>
        createAgentCommand(
          {
            agentManager: manager,
            agentStorage: storage,
            logger: pino({ level: "silent" }),
            providerSnapshotManager: providerCatalog,
          },
          input,
        ),
      interruptAgent: (agentId) => manager.cancelAgentRun(agentId),
      archiveWorkspace: async () => undefined,
    });
  }

  private async trustedClient(
    sessionPermissions?: readonly DaemonPermission[],
  ): Promise<DaemonClient> {
    const client = new DaemonClient({
      url: `ws://${this.host}/ws`,
      appVersion: "0.1.106",
      ...(sessionPermissions ? { sessionPermissions: [...sessionPermissions] } : {}),
    });
    await client.connect();
    return client;
  }

  private daemonConfigBroadcasts(): number {
    return this.remote.sockets
      .flatMap(({ socket }) => socket.sent)
      .filter(
        (message) =>
          message.type === "status" && message.payload.status === "daemon_config_changed",
      ).length;
  }
}
