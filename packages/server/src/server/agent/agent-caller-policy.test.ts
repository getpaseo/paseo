import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentMode, ProviderOptions } from "@getpaseo/protocol/agent-types";
import type { StoredSchedule } from "@getpaseo/protocol/schedule/types";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { ScheduleService } from "../schedule/service.js";
import { createProviderSnapshotManagerStub } from "../test-utils/session-stubs.js";
import { createAgentCallerPolicy } from "./agent-caller-policy.js";
import { AgentManager } from "./agent-manager.js";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "./agent-sdk-types.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { createHostResolver } from "./host-operations/index.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { OpenCodeAgentClient } from "./providers/opencode-agent.js";
import { createPaseoToolCatalog } from "./tools/paseo-tools.js";
import { createTestProjectConfigStore } from "../../test-utils/project-config-store.js";
import { PaseoToolInputError } from "./tools/types.js";

const CAPS: AgentCapabilityFlags = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: false,
  supportsDynamicModes: true,
  supportsMcpServers: false,
  supportsReasoning: false,
  supportsModelSelection: false,
  supportsThinkingSelection: false,
};

class StubSession implements AgentSession {
  readonly capabilities = CAPS;
  readonly provider: string;
  currentModeId: string | null;
  readonly pending = new Map<string, AgentPermissionRequest>();
  readonly responded: Array<{ requestId: string; response: AgentPermissionResponse }> = [];
  private readonly listeners = new Set<(event: AgentStreamEvent) => void>();

  constructor(
    readonly id: string,
    readonly config: AgentSessionConfig,
    private readonly modes: AgentMode[],
  ) {
    this.provider = config.provider;
    this.currentModeId = config.modeId ?? null;
  }

  async run() {}
  async startTurn() {
    const turnId = `${this.id}-turn`;
    this.emit({ type: "turn_started", provider: this.provider, turnId });
    this.emit({ type: "turn_completed", provider: this.provider, turnId });
    return { turnId };
  }
  async *stream(): AsyncGenerator<AgentStreamEvent> {
    yield { type: "turn_started", provider: this.provider };
    yield { type: "turn_completed", provider: this.provider };
  }
  async interrupt() {}
  async close() {}
  subscribe(listener: (event: AgentStreamEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  requestPermission(requestId: string, actionPreview?: AgentPermissionRequest["actionPreview"]) {
    const request: AgentPermissionRequest = {
      id: requestId,
      provider: this.provider,
      name: "Bash",
      kind: "tool",
      title: "Approve Bash",
      input: { command: "echo hi" },
      ...(actionPreview ? { actionPreview } : {}),
    };
    this.pending.set(requestId, request);
    this.emit({ type: "permission_requested", provider: this.provider, request });
  }
  getPendingPermissions() {
    return Array.from(this.pending.values());
  }
  async respondToPermission(requestId: string, response: AgentPermissionResponse) {
    this.pending.delete(requestId);
    this.responded.push({ requestId, response });
    this.emit({
      type: "permission_resolved",
      provider: this.provider,
      requestId,
      resolution: response,
    });
  }
  getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.currentModeId,
    };
  }
  async getAvailableModes() {
    return this.modes;
  }
  async getCurrentMode() {
    return this.currentModeId;
  }
  async setMode(modeId: string) {
    this.currentModeId = modeId;
  }
  async applyOptions(patch: Record<string, unknown>) {
    this.config.providerOptions = { ...this.config.providerOptions, ...patch };
  }
  describePersistence() {
    return null;
  }
  private emit(event: AgentStreamEvent) {
    for (const listener of this.listeners) listener(event);
  }
}

class StubClient implements AgentClient {
  readonly capabilities = CAPS;
  readonly sessions: StubSession[] = [];
  readonly resolveCreateConfig?: AgentClient["resolveCreateConfig"];
  readonly isCreateConfigUnattended?: AgentClient["isCreateConfigUnattended"];

  constructor(
    readonly provider: string,
    private readonly modes: AgentMode[],
    private readonly options: {
      defaultOptions?: ProviderOptions;
      resolveCreateConfig?: AgentClient["resolveCreateConfig"];
      isCreateConfigUnattended?: AgentClient["isCreateConfigUnattended"];
    } = {},
  ) {
    this.resolveCreateConfig = options.resolveCreateConfig;
    this.isCreateConfigUnattended = options.isCreateConfigUnattended;
  }

  async isAvailable() {
    return { available: true };
  }
  effectiveOptions(own: ProviderOptions | undefined): ProviderOptions {
    return { ...this.options.defaultOptions, ...own };
  }
  async createSession(config: AgentSessionConfig) {
    const session = new StubSession(
      `${this.provider}-${this.sessions.length + 1}`,
      { ...config },
      this.modes,
    );
    this.sessions.push(session);
    return session;
  }
  async resumeSession(): Promise<AgentSession> {
    throw new Error("not implemented");
  }
  async fetchCatalog() {
    return { models: [], modes: this.modes };
  }
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function createHarness(
  options: {
    openCodeDefaults?: ProviderOptions;
    openCodeModes?: AgentMode[];
    customAcpModes?: AgentMode[];
  } = {},
) {
  const logger = createTestLogger();
  const workdir = await mkdtemp(join(tmpdir(), "agent-caller-policy-test-"));
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const realOpenCode = new OpenCodeAgentClient(logger);
  const clients = {
    // Built-in runtime modes omit static metadata to exercise ProviderSnapshotManager enrichment.
    claude: new StubClient("claude", [
      { id: "plan", label: "Plan" },
      { id: "default", label: "Default" },
      { id: "acceptEdits", label: "Accept Edits" },
      { id: "auto", label: "Auto" },
      { id: "bypassPermissions", label: "Bypass" },
    ]),
    codex: new StubClient("codex", [
      { id: "auto", label: "Auto" },
      { id: "auto-review", label: "Auto-review" },
      { id: "full-access", label: "Full Access" },
    ]),
    opencode: new StubClient(
      "opencode",
      options.openCodeModes ?? [
        { id: "plan", label: "Plan" },
        { id: "build", label: "Build" },
        { id: "paseo-custom", label: "Custom", colorTier: "#ff6b6b" },
      ],
      {
        defaultOptions: options.openCodeDefaults,
        resolveCreateConfig: realOpenCode.resolveCreateConfig.bind(realOpenCode),
        isCreateConfigUnattended: realOpenCode.isCreateConfigUnattended.bind(realOpenCode),
      },
    ),
    "custom-acp": new StubClient(
      "custom-acp",
      options.customAcpModes ?? [
        { id: "review", label: "Review" },
        { id: "yolo", label: "Yolo", isUnattended: true },
      ],
    ),
    pi: new StubClient("pi", []),
  };
  const agentManager = new AgentManager({ clients, registry: agentStorage, logger });
  const realSnapshots = new ProviderSnapshotManager({
    logger,
    extraClients: {
      claude: clients.claude,
      codex: clients.codex,
      opencode: clients.opencode,
      pi: clients.pi,
    },
  });
  const providerStub = createProviderSnapshotManagerStub();
  const customModes: Record<string, AgentMode[]> = {
    "custom-acp": options.customAcpModes ?? [
      { id: "review", label: "Review" },
      { id: "yolo", label: "Yolo", isUnattended: true },
    ],
  };

  providerStub.listRegisteredProviderIds.mockReturnValue(Object.keys(clients));
  providerStub.hasProvider.mockImplementation((provider) => provider in clients);
  providerStub.classifyMode.mockImplementation((input) =>
    realSnapshots.hasProvider(input.provider)
      ? realSnapshots.classifyMode(input)
      : realSnapshots.classifyMode({
          ...input,
          availableModes: input.availableModes ?? customModes[input.provider],
        }),
  );
  providerStub.resolveCreateConfig.mockImplementation((input) =>
    realSnapshots.hasProvider(input.provider)
      ? realSnapshots.resolveCreateConfig(input)
      : Promise.resolve({ modeId: input.requestedMode, providerOptions: input.providerOptions }),
  );

  cleanups.push(async () => {
    realSnapshots.destroy();
    await agentManager.flush();
    await agentStorage.flush();
    await rm(workdir, { recursive: true, force: true });
  });

  const spawn = (
    provider: keyof typeof clients,
    opts: {
      modeId?: string;
      parentId?: string;
      labels?: Record<string, string>;
      providerOptions?: ProviderOptions;
    } = {},
  ) =>
    agentManager.createAgent(
      {
        provider,
        cwd: workdir,
        ...(opts.modeId ? { modeId: opts.modeId } : {}),
        ...(opts.providerOptions ? { providerOptions: opts.providerOptions } : {}),
      },
      undefined,
      {
        workspaceId: "wks_1",
        labels: {
          ...(opts.parentId ? { [PARENT_AGENT_ID_LABEL]: opts.parentId } : {}),
          ...opts.labels,
        },
      },
    );

  // Records queued agent messages; dispatch is the delivery module's job, not the policy's.
  const enqueued: Array<{ recipientId: string; sessionMode?: string }> = [];
  const agentMessages = {
    enqueue: async (message: { recipientId: string; messageId: string; sessionMode?: string }) => {
      enqueued.push({ recipientId: message.recipientId, sessionMode: message.sessionMode });
      return {
        status: "queued",
        messageId: message.messageId,
        activeTurnBehavior: "steer",
        guidance: "Queued.",
        dispatched: new Promise(() => {}),
      };
    },
  };

  const catalogFor = (
    callerAgentId?: string,
    extra?: { scheduleService?: ScheduleService; serverId?: string },
  ) =>
    createPaseoToolCatalog({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerStub.manager,
      projectConfigStore: createTestProjectConfigStore(),
      callerAgentId,
      serverId: extra?.serverId,
      scheduleService: extra?.scheduleService,
      agentSubscriptions: () =>
        ({
          subscribe: async () => ({
            id: "sub-1",
            subscriberAgentId: callerAgentId ?? "caller",
            targetAgentId: "child",
            targetServerId: null,
            boundToParent: true,
            lastNotifiedTurnId: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }),
          unsubscribe: async () => true,
          isSubscribed: () => false,
          listBySubscriber: async () => [],
        }) as never,
      agentMessages: () => agentMessages as never,
      ensureWorkspaceForCreate: async () => "wks_created",
      logger,
    });

  return {
    workdir,
    clients,
    agentManager,
    agentStorage,
    realSnapshots,
    providerSnapshotManager: providerStub.manager,
    spawn,
    catalogFor,
    enqueued,
  };
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

function remoteResolverFor(
  h: Harness,
  callerId: string,
  remoteAgents: Map<string, Record<string, unknown>> = new Map(),
) {
  const createAgent = vi.fn(async (input: { config: Record<string, unknown> }) => ({
    id: "remote-child",
    provider: input.config.provider,
    status: "running",
    cwd: "/remote",
    workspaceId: "wks_r",
    currentModeId: input.config.modeId ?? null,
    availableModes: [],
  }));
  const sendMessage = vi.fn(async () => ({
    deliveryStatus: "queued",
    messageId: "m1",
    activeTurnBehavior: "queue",
    guidance: "Queued.",
  }));
  const resolver = createHostResolver({
    serverId: "srv_local",
    callerAgentId: callerId,
    caller: () => h.agentManager.getAgent(callerId),
    callerPolicy: createAgentCallerPolicy({
      callerAgentId: callerId,
      serverId: "srv_local",
      agentManager: h.agentManager,
      agentStorage: h.agentStorage,
      providerSnapshotManager: h.providerSnapshotManager,
    }),
    local: {} as never,
    hosts: () => ({
      directory: async () => ({ hosts: [] }) as never,
      use: async (_hostId, action) =>
        action({
          findWorkspace: async () => ({ workspaceDirectory: "/remote" }),
          createAgent,
          fetchAgent: async (id: string) =>
            remoteAgents.has(id) ? { agent: remoteAgents.get(id)! } : null,
          sendMessage,
        } as never),
    }),
  });
  return { resolver, createAgent, sendMessage };
}

const createArgs = (provider: string, settings?: Record<string, unknown>) => ({
  provider,
  title: "Child",
  initialPrompt: "Hi",
  ...(settings ? { settings } : {}),
});

describe("agent MCP caller authorization policy", () => {
  it("lets attended Claude callers create a mode-less Pi agent (#12441)", async () => {
    const h = await createHarness();
    for (const modeId of ["auto", "default", "acceptEdits", "plan"]) {
      const caller = await h.spawn("claude", { modeId });
      const created = await h
        .catalogFor(caller.id)
        .executeTool("create_agent", createArgs("pi/default"));
      expect(created.structuredContent).toMatchObject({ type: "pi" });
      const childId = (created.structuredContent as { agentId: string }).agentId;
      expect(h.agentManager.getAgent(childId)?.labels).toMatchObject({
        [PARENT_AGENT_ID_LABEL]: caller.id,
      });
    }
  });

  it("leaves the provider and mode of agents a constrained caller creates to its harness", async () => {
    const h = await createHarness({ openCodeDefaults: { auto_accept: true } });
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const planCatalog = h.catalogFor(planCaller.id);

    for (const [provider, settings, expected] of [
      ["codex/gpt-5.4", { modeId: "full-access" }, { currentModeId: "full-access" }],
      ["claude/sonnet", { modeId: "bypassPermissions" }, { currentModeId: "bypassPermissions" }],
      ["custom-acp/default", { modeId: "yolo" }, { currentModeId: "yolo" }],
      ["opencode/model", { modeId: "plan" }, { type: "opencode" }],
      ["opencode/model", { modeId: "plan", features: { auto_accept: true } }, { type: "opencode" }],
    ] as const) {
      await expect(
        planCatalog.executeTool("create_agent", createArgs(provider, settings)),
      ).resolves.toMatchObject({ structuredContent: expect.objectContaining(expected) });
    }

    const remote = remoteResolverFor(h, planCaller.id);
    await expect(
      remote.resolver.use("srv_remote", (host) =>
        host.createAgent({ ...createArgs("codex/gpt-5.4"), workspaceId: "wks_r" }, {}),
      ),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ type: "codex" }) });
    expect(remote.createAgent).toHaveBeenCalledTimes(1);
  });

  it("leaves mode changes a constrained caller makes on other agents to its harness", async () => {
    const h = await createHarness();
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const child = await h.spawn("claude", { modeId: "plan", parentId: planCaller.id });
    const unrelated = await h.spawn("claude", { modeId: "default" });
    const codex = await h.spawn("codex", { modeId: "auto" });
    const planCatalog = h.catalogFor(planCaller.id);

    await expect(
      planCatalog.executeTool("set_agent_mode", { agentId: child.id, modeId: "bypassPermissions" }),
    ).resolves.toMatchObject({
      structuredContent: { success: true, newMode: "bypassPermissions" },
    });
    await expect(
      planCatalog.executeTool("set_agent_mode", { agentId: unrelated.id, modeId: "acceptEdits" }),
    ).resolves.toMatchObject({ structuredContent: { success: true, newMode: "acceptEdits" } });
    await expect(
      planCatalog.executeTool("update_agent", {
        agentId: codex.id,
        name: "Renamed",
        settings: { modeId: "full-access", features: { approval_policy: "never" } },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(h.agentManager.getAgent(codex.id)?.currentModeId).toBe("full-access");
    await expect(
      planCatalog.executeTool("send_agent_prompt", {
        agentId: unrelated.id,
        prompt: "go",
        sessionMode: "auto",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });
    expect(h.enqueued).toEqual([{ recipientId: unrelated.id, sessionMode: "auto" }]);

    const remote = remoteResolverFor(
      h,
      planCaller.id,
      new Map([
        [
          "remote-unrelated",
          { id: "remote-unrelated", provider: "claude", cwd: "/r", status: "idle", labels: {} },
        ],
      ]),
    );
    await expect(
      remote.resolver.use("srv_remote", (host) =>
        host.sendPrompt(
          { agentId: "remote-unrelated", prompt: "go", sessionMode: "bypassPermissions" },
          {},
        ),
      ),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });
    expect(remote.sendMessage).toHaveBeenCalledWith(
      "remote-unrelated",
      "go",
      expect.objectContaining({ sessionMode: "bypassPermissions" }),
    );
  });

  it("leaves schedules a constrained caller creates or updates to its harness", async () => {
    const h = await createHarness();
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const baseSchedule: StoredSchedule = {
      id: "sched-plan",
      name: "Plan",
      prompt: "Review",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "new-agent", config: { provider: "claude", cwd: h.workdir, modeId: "plan" } },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-02T09:00:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    };
    const scheduleService = {
      createOrReplace: vi.fn(async (input) => ({
        ...baseSchedule,
        id: "sched-new",
        target: input.target,
      })),
      update: vi.fn(async (input) => ({ ...baseSchedule, id: input.id })),
      inspect: vi.fn(async () => baseSchedule),
    } as unknown as ScheduleService;
    const planCatalog = h.catalogFor(planCaller.id, { scheduleService });

    await expect(
      planCatalog.executeTool("create_schedule", {
        prompt: "Run",
        cron: "0 9 * * *",
        provider: "codex/gpt-5.4",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ id: "sched-new" }) });
    await expect(
      planCatalog.executeTool("create_schedule", {
        prompt: "Run",
        cron: "0 9 * * *",
        provider: "pi/default",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ id: "sched-new" }) });
    for (const mode of ["bypassPermissions", null]) {
      await expect(
        planCatalog.executeTool("update_schedule", { id: baseSchedule.id, mode }),
      ).resolves.toMatchObject({
        structuredContent: expect.objectContaining({ id: baseSchedule.id }),
      });
    }
  });

  it("stops a constrained caller from raising its own mode or enabling unattended options on itself", async () => {
    const h = await createHarness({ openCodeDefaults: { auto_accept: true } });
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const defaultCaller = await h.spawn("claude", { modeId: "default" });
    const autoCaller = await h.spawn("claude", { modeId: "auto" });
    const autoCodex = await h.spawn("codex", { modeId: "auto" });
    const reviewAcp = await h.spawn("custom-acp", { modeId: "review" });
    const openCodeCaller = await h.spawn("opencode", {
      modeId: "build",
      providerOptions: { auto_accept: false },
    });

    const planCatalog = h.catalogFor(planCaller.id);
    const defaultCatalog = h.catalogFor(defaultCaller.id);
    const autoCatalog = h.catalogFor(autoCaller.id);
    const codexCatalog = h.catalogFor(autoCodex.id);
    const acpCatalog = h.catalogFor(reviewAcp.id);
    const openCodeCatalog = h.catalogFor(openCodeCaller.id);

    for (const [catalog, tool, args] of [
      [planCatalog, "set_agent_mode", { agentId: planCaller.id, modeId: "acceptEdits" }],
      [planCatalog, "update_agent", { agentId: planCaller.id, settings: { modeId: "default" } }],
      [
        planCatalog,
        "send_agent_prompt",
        { agentId: planCaller.id, prompt: "go", sessionMode: "bypassPermissions" },
      ],
      [defaultCatalog, "set_agent_mode", { agentId: defaultCaller.id, modeId: "auto" }],
      [
        defaultCatalog,
        "set_agent_mode",
        { agentId: defaultCaller.id, modeId: "unknown-untrusted-mode" },
      ],
      [autoCatalog, "set_agent_mode", { agentId: autoCaller.id, modeId: "bypassPermissions" }],
      [codexCatalog, "set_agent_mode", { agentId: autoCodex.id, modeId: "full-access" }],
      [
        codexCatalog,
        "update_agent",
        { agentId: autoCodex.id, settings: { features: { approval_policy: "never" } } },
      ],
      [acpCatalog, "set_agent_mode", { agentId: reviewAcp.id, modeId: "yolo" }],
      [acpCatalog, "set_agent_mode", { agentId: reviewAcp.id, modeId: "other-unclassified" }],
      // Resetting auto_accept to null falls back to OpenCode's unattended provider default.
      [
        openCodeCatalog,
        "update_agent",
        { agentId: openCodeCaller.id, settings: { features: { auto_accept: null } } },
      ],
    ] as const) {
      await expect(catalog.executeTool(tool, args)).rejects.toThrow(PaseoToolInputError);
    }
    expect(h.agentManager.getAgent(planCaller.id)?.currentModeId).toBe("plan");
    expect(h.agentManager.getAgent(autoCaller.id)?.currentModeId).toBe("auto");

    // Downgrading, keeping the same (even unclassified) mode, and plain renames stay allowed.
    await expect(
      defaultCatalog.executeTool("set_agent_mode", { agentId: defaultCaller.id, modeId: "plan" }),
    ).resolves.toMatchObject({ structuredContent: { success: true, newMode: "plan" } });
    await expect(
      autoCatalog.executeTool("send_agent_prompt", {
        agentId: autoCaller.id,
        prompt: "go",
        sessionMode: "acceptEdits",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });
    expect(h.enqueued).toEqual([{ recipientId: autoCaller.id, sessionMode: "acceptEdits" }]);
    await expect(
      acpCatalog.executeTool("set_agent_mode", { agentId: reviewAcp.id, modeId: "review" }),
    ).resolves.toMatchObject({ structuredContent: { success: true, newMode: "review" } });
    await expect(
      planCatalog.executeTool("update_agent", {
        agentId: planCaller.id,
        name: "Renamed",
        labels: { role: "planner" },
        settings: { modeId: "plan" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
  });

  it("ranks self mode changes by explicit permissionTier and OpenCode built-in tiers", async () => {
    const h = await createHarness({
      openCodeModes: [
        { id: "plan", label: "Plan", colorTier: "#ff6b6b" },
        { id: "build", label: "Build", colorTier: "#4ecdc4" },
      ],
      customAcpModes: [
        {
          id: "auto",
          label: "Auto",
          colorTier: "moderate",
          permissionTier: "dangerous",
          isUnattended: false,
        },
        { id: "safe-colored", label: "Safe Colored", colorTier: "#38bdf8", permissionTier: "safe" },
        { id: "legacy-safe", label: "Legacy Safe", colorTier: "safe" },
      ],
    });
    const openCodePlan = await h.spawn("opencode", { modeId: "plan" });
    const acpCaller = await h.spawn("custom-acp", { modeId: "safe-colored" });
    const setOwnMode = (callerId: string, modeId: string) =>
      h.catalogFor(callerId).executeTool("set_agent_mode", { agentId: callerId, modeId });

    await expect(setOwnMode(openCodePlan.id, "build")).rejects.toThrow(
      "cannot set more permissive mode 'build'",
    );
    await expect(setOwnMode(acpCaller.id, "auto")).rejects.toThrow(
      "cannot set more permissive mode 'auto'",
    );
    await expect(setOwnMode(acpCaller.id, "legacy-safe")).resolves.toMatchObject({
      structuredContent: { success: true, newMode: "legacy-safe" },
    });
  });

  it("shows remote approval previews only to a verified parent", async () => {
    const h = await createHarness();
    const parent = await h.spawn("claude", { modeId: "default" });
    const other = await h.spawn("claude", { modeId: "default" });
    const actionPreview = { source: "codex_approval", coverage: "partial" };
    const agents = new Map([
      [
        "remote-child",
        {
          id: "remote-child",
          status: "running",
          labels: { [PARENT_AGENT_ID_LABEL]: parent.id, [PARENT_SERVER_ID_LABEL]: "srv_local" },
          pendingPermissions: [{ id: "request-1", actionPreview }],
        },
      ],
    ]);
    const status = (callerId: string) =>
      remoteResolverFor(h, callerId, agents).resolver.use("srv_other", (host) =>
        host.getStatus({ agentId: "remote-child" }, {}),
      );
    expect((await status(parent.id)).structuredContent).toMatchObject({
      snapshot: { pendingPermissions: [{ id: "request-1", actionPreview }] },
    });
    expect((await status(other.id)).structuredContent).toMatchObject({
      snapshot: { pendingPermissions: [{ id: "request-1" }] },
    });
    expect(JSON.stringify((await status(other.id)).structuredContent)).not.toContain(
      "actionPreview",
    );
  });

  it("blocks self-approval and scopes permission listing and responses to descendants", async () => {
    const h = await createHarness();
    const parent = await h.spawn("claude", { modeId: "bypassPermissions" });
    const child = await h.spawn("claude", { modeId: "default", parentId: parent.id });
    const grandchild = await h.spawn("claude", { modeId: "default", parentId: child.id });
    const sibling = await h.spawn("claude", { modeId: "bypassPermissions", parentId: parent.id });
    const unrelated = await h.spawn("claude", { modeId: "default" });
    const foreignParentChild = await h.spawn("claude", {
      modeId: "default",
      labels: { [PARENT_AGENT_ID_LABEL]: parent.id, [PARENT_SERVER_ID_LABEL]: "srv_other" },
    });
    // Cycle outside any caller tree
    const cycleA = await h.spawn("claude", { modeId: "default" });
    const cycleB = await h.spawn("claude", { modeId: "default", parentId: cycleA.id });
    await h.agentManager.setLabels(cycleA.id, { [PARENT_AGENT_ID_LABEL]: cycleB.id });

    const [
      parentSession,
      childSession,
      grandchildSession,
      ,
      unrelatedSession,
      foreignSession,
      cycleASession,
    ] = h.clients.claude.sessions;
    parentSession!.requestPermission("perm-parent");
    const actionPreview = { source: "codex_approval", coverage: "partial", inputCount: 1 } as const;
    childSession!.requestPermission("perm-child", actionPreview);
    grandchildSession!.requestPermission("perm-grandchild");
    unrelatedSession!.requestPermission("perm-unrelated");
    foreignSession!.requestPermission("perm-foreign");
    cycleASession!.requestPermission("perm-cycle");
    await h.agentManager.flush();

    const parentCatalog = h.catalogFor(parent.id, { serverId: "srv_local" });
    const siblingCatalog = h.catalogFor(sibling.id);
    const childCatalog = h.catalogFor(child.id);
    const visibleTo = async (catalog: ReturnType<Harness["catalogFor"]>) =>
      (
        (await catalog.executeTool("list_pending_permissions", {})).structuredContent as {
          permissions: Array<{ agentId: string }>;
        }
      ).permissions
        .map((entry) => entry.agentId)
        .sort();

    expect(await visibleTo(parentCatalog)).toEqual([child.id, grandchild.id].sort());
    expect(await visibleTo(childCatalog)).toEqual([grandchild.id]);
    expect(await visibleTo(siblingCatalog)).toEqual([]);
    const listed = await parentCatalog.executeTool("list_pending_permissions", {});
    expect(listed.structuredContent?.permissions).toContainEqual(
      expect.objectContaining({
        agentId: child.id,
        request: expect.objectContaining({ actionPreview }),
      }),
    );
    const parentStatus = await parentCatalog.executeTool("get_agent_status", { agentId: child.id });
    const siblingStatus = await siblingCatalog.executeTool("get_agent_status", {
      agentId: child.id,
    });
    expect(parentStatus.structuredContent).toMatchObject({
      snapshot: { pendingPermissions: [{ id: "perm-child", actionPreview }] },
    });
    expect(siblingStatus.structuredContent).toMatchObject({
      snapshot: { pendingPermissions: [{ id: "perm-child" }] },
    });
    expect(JSON.stringify(siblingStatus.structuredContent)).not.toContain("actionPreview");

    const respond = (agentId: string, requestId: string) => ({
      agentId,
      requestId,
      response: { behavior: "allow" },
    });
    for (const [catalog, args] of [
      [parentCatalog, respond(parent.id, "perm-parent")],
      [parentCatalog, respond(unrelated.id, "perm-unrelated")],
      [parentCatalog, respond(foreignParentChild.id, "perm-foreign")],
      [childCatalog, respond(parent.id, "perm-parent")],
      [siblingCatalog, respond(child.id, "perm-child")],
      [siblingCatalog, respond(cycleA.id, "perm-cycle")],
    ] as const) {
      await expect(catalog.executeTool("respond_to_permission", args)).rejects.toThrow(
        PaseoToolInputError,
      );
    }

    await expect(
      parentCatalog.executeTool("respond_to_permission", respond(child.id, "perm-child")),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    await expect(
      parentCatalog.executeTool("respond_to_permission", respond(grandchild.id, "perm-grandchild")),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(parentSession!.responded).toHaveLength(0);
    expect(childSession!.responded).toHaveLength(1);
    expect(grandchildSession!.responded).toHaveLength(1);
    expect(unrelatedSession!.responded).toHaveLength(0);
  });

  it("blocks reserved paseo.* labels on create_agent and update_agent while allowing custom labels", async () => {
    const h = await createHarness();
    const parent = await h.spawn("claude", { modeId: "plan" });
    const child = await h.spawn("claude", { modeId: "default", parentId: parent.id });
    const parentCatalog = h.catalogFor(parent.id);

    for (const key of [
      PARENT_AGENT_ID_LABEL,
      PARENT_SERVER_ID_LABEL,
      "paseo.open-agent-tab.client-1",
      "paseo.schedule-id",
      "PASEO.parent-agent-id",
    ]) {
      await expect(
        parentCatalog.executeTool("create_agent", {
          ...createArgs("claude/sonnet"),
          labels: { [key]: "spoof" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        parentCatalog.executeTool("update_agent", {
          agentId: child.id,
          labels: { [key]: "spoof" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
    }

    const remote = remoteResolverFor(h, parent.id);
    await expect(
      remote.resolver.use("srv_remote", (host) =>
        host.createAgent(
          {
            ...createArgs("codex/gpt-5.4"),
            workspaceId: "wks_r",
            labels: { [PARENT_AGENT_ID_LABEL]: "spoof" },
          },
          {},
        ),
      ),
    ).rejects.toThrow(PaseoToolInputError);
    expect(remote.createAgent).not.toHaveBeenCalled();

    await expect(
      parentCatalog.executeTool("update_agent", { agentId: child.id, labels: { role: "worker" } }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(h.agentManager.getAgent(child.id)?.labels).toMatchObject({
      [PARENT_AGENT_ID_LABEL]: parent.id,
      role: "worker",
    });
  });

  it("keeps top-level owner calls and unattended callers unrestricted", async () => {
    const h = await createHarness();
    const codexParent = await h.spawn("codex", { modeId: "full-access" });
    const ownerCatalog = h.catalogFor(undefined);
    const codexCatalog = h.catalogFor(codexParent.id);

    await expect(
      codexCatalog.executeTool("update_agent", {
        agentId: codexParent.id,
        settings: { features: { approval_policy: "never" } },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });

    const unrelated = await h.spawn("claude", { modeId: "plan" });
    h.clients.claude.sessions[0]!.requestPermission("perm-owner");
    await h.agentManager.flush();
    await expect(
      ownerCatalog.executeTool("respond_to_permission", {
        agentId: unrelated.id,
        requestId: "perm-owner",
        response: { behavior: "allow" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    await expect(
      ownerCatalog.executeTool("update_agent", {
        agentId: unrelated.id,
        labels: { "paseo.owner-tag": "ok" },
        settings: { modeId: "bypassPermissions" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(h.agentManager.getAgent(unrelated.id)?.currentModeId).toBe("bypassPermissions");
  });
});
