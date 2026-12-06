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
import { AgentStorage } from "./agent-storage.js";
import { createHostResolver } from "./host-operations/index.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { OpenCodeAgentClient } from "./providers/opencode-agent.js";
import { createPaseoToolCatalog } from "./tools/paseo-tools.js";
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
  requestPermission(requestId: string) {
    const request: AgentPermissionRequest = {
      id: requestId,
      provider: this.provider,
      name: "Bash",
      kind: "tool",
      title: "Approve Bash",
      input: { command: "echo hi" },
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

  const catalogFor = (
    callerAgentId?: string,
    extra?: { scheduleService?: ScheduleService; serverId?: string },
  ) =>
    createPaseoToolCatalog({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerStub.manager,
      callerAgentId,
      serverId: extra?.serverId,
      scheduleService: extra?.scheduleService,
      finishSubscriptions: () =>
        ({ register: async () => ({ accept: () => {}, reject: async () => {} }) }) as never,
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
  };
}

describe("agent MCP caller authorization policy", () => {
  it("enforces mode and unattended-option ceilings across set_agent_mode, update_agent, create_agent, and send_agent_prompt", async () => {
    const h = await createHarness();
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const planChild = await h.spawn("claude", { modeId: "plan", parentId: planCaller.id });
    const defaultCaller = await h.spawn("claude", { modeId: "default" });
    const autoCodex = await h.spawn("codex", { modeId: "auto" });
    const reviewAcp = await h.spawn("custom-acp", { modeId: "review" });

    const planCatalog = h.catalogFor(planCaller.id);
    const defaultCatalog = h.catalogFor(defaultCaller.id);
    const codexCatalog = h.catalogFor(autoCodex.id);
    const acpCatalog = h.catalogFor(reviewAcp.id);

    // Constrained callers cannot escalate mode on self or child
    for (const [catalog, tool, args] of [
      [planCatalog, "set_agent_mode", { agentId: planCaller.id, modeId: "bypassPermissions" }],
      [planCatalog, "set_agent_mode", { agentId: planChild.id, modeId: "default" }],
      [
        planCatalog,
        "update_agent",
        { agentId: planCaller.id, settings: { modeId: "bypassPermissions" } },
      ],
      [planCatalog, "update_agent", { agentId: planChild.id, settings: { modeId: "acceptEdits" } }],
      [
        planCatalog,
        "send_agent_prompt",
        { agentId: planCaller.id, prompt: "go", sessionMode: "bypassPermissions" },
      ],
      [
        planCatalog,
        "create_agent",
        {
          provider: "claude/sonnet",
          title: "x",
          initialPrompt: "go",
          settings: { modeId: "bypassPermissions" },
        },
      ],
      [
        planCatalog,
        "create_agent",
        {
          provider: "codex/gpt-5.4",
          title: "x",
          initialPrompt: "go",
          settings: { modeId: "full-access" },
        },
      ],
      [
        planCatalog,
        "create_agent",
        {
          provider: "custom-acp/default",
          title: "x",
          initialPrompt: "go",
          settings: { modeId: "yolo" },
        },
      ],
      [
        planCatalog,
        "create_agent",
        {
          provider: "opencode/gpt-5.4",
          title: "x",
          initialPrompt: "go",
          settings: { modeId: "plan", features: { auto_accept: true } },
        },
      ],
      [defaultCatalog, "set_agent_mode", { agentId: defaultCaller.id, modeId: "auto" }],
      [
        defaultCatalog,
        "set_agent_mode",
        { agentId: defaultCaller.id, modeId: "unknown-untrusted-mode" },
      ],
      [codexCatalog, "set_agent_mode", { agentId: autoCodex.id, modeId: "full-access" }],
      [
        codexCatalog,
        "update_agent",
        { agentId: autoCodex.id, settings: { features: { approval_policy: "never" } } },
      ],
      [acpCatalog, "set_agent_mode", { agentId: reviewAcp.id, modeId: "yolo" }],
      [acpCatalog, "set_agent_mode", { agentId: reviewAcp.id, modeId: "other-unclassified" }],
    ] as const) {
      await expect(catalog.executeTool(tool, args)).rejects.toThrow(PaseoToolInputError);
    }

    // Downgrading and staying at the exact same mode (including unclassified) remain allowed
    await expect(
      defaultCatalog.executeTool("set_agent_mode", { agentId: defaultCaller.id, modeId: "plan" }),
    ).resolves.toMatchObject({ structuredContent: { success: true, newMode: "plan" } });
    await expect(
      codexCatalog.executeTool("create_agent", {
        provider: "codex/gpt-5.4",
        title: "Same mode",
        initialPrompt: "Inspect",
        settings: { modeId: "auto" },
      }),
    ).resolves.toMatchObject({
      structuredContent: expect.objectContaining({ currentModeId: "auto" }),
    });
    await expect(
      acpCatalog.executeTool("create_agent", {
        provider: "custom-acp/default",
        title: "Same unclassified mode",
        initialPrompt: "Inspect",
        settings: { modeId: "review" },
      }),
    ).resolves.toMatchObject({
      structuredContent: expect.objectContaining({ currentModeId: "review" }),
    });
  });

  it("blocks constrained cross-provider create_agent with omitted modeId (mode-less pi and remote host)", async () => {
    const h = await createHarness();
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const unattendedCaller = await h.spawn("claude", { modeId: "bypassPermissions" });
    const planCatalog = h.catalogFor(planCaller.id);
    const unattendedCatalog = h.catalogFor(unattendedCaller.id);

    await expect(
      planCatalog.executeTool("create_agent", {
        provider: "pi/default",
        title: "Mode-less pi",
        initialPrompt: "Run",
      }),
    ).rejects.toThrow(PaseoToolInputError);

    // Same-provider omitted modeId inherits plan; unattended caller can spawn pi
    await expect(
      planCatalog.executeTool("create_agent", {
        provider: "claude/sonnet",
        title: "Same provider",
        initialPrompt: "Analyze",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ type: "claude" }) });
    await expect(
      unattendedCatalog.executeTool("create_agent", {
        provider: "pi/default",
        title: "Unattended pi",
        initialPrompt: "Run",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ type: "pi" }) });

    // Remote cross-provider create with omitted modeId is also rejected
    const remoteCreate = vi.fn();
    const resolver = createHostResolver({
      serverId: "srv_local",
      callerAgentId: planCaller.id,
      caller: () => h.agentManager.getAgent(planCaller.id),
      callerPolicy: createAgentCallerPolicy({
        callerAgentId: planCaller.id,
        serverId: "srv_local",
        agentManager: h.agentManager,
        agentStorage: h.agentStorage,
        providerSnapshotManager: h.providerSnapshotManager,
      }),
      local: {} as never,
      hosts: () => ({
        directory: async () => ({ hosts: [] }) as never,
        use: async (_id, action) =>
          action({
            findWorkspace: async () => ({ workspaceDirectory: "/remote" }),
            createAgent: remoteCreate,
          } as never),
      }),
    });
    await expect(
      resolver.use("srv_remote", (host) =>
        host.createAgent(
          {
            provider: "codex/gpt-5.4",
            title: "Remote",
            initialPrompt: "Run",
            workspaceId: "wks_r",
          },
          {},
        ),
      ),
    ).rejects.toThrow(PaseoToolInputError);
    expect(remoteCreate).not.toHaveBeenCalled();
  });

  it("blocks self-approval, scopes pending permissions to descendants, and stops cross-tree tampering", async () => {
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

    const [parentSession, childSession, grandchildSession, , unrelatedSession] =
      h.clients.claude.sessions;
    parentSession!.requestPermission("perm-parent");
    childSession!.requestPermission("perm-child");
    grandchildSession!.requestPermission("perm-grandchild");
    unrelatedSession!.requestPermission("perm-unrelated");
    await h.agentManager.flush();

    const parentCatalog = h.catalogFor(parent.id, { serverId: "srv_local" });
    const siblingCatalog = h.catalogFor(sibling.id);
    const childCatalog = h.catalogFor(child.id);

    const visibleIds = (
      (await parentCatalog.executeTool("list_pending_permissions", {})).structuredContent as {
        permissions: Array<{ agentId: string }>;
      }
    ).permissions.map((entry) => entry.agentId);
    expect(visibleIds).toEqual(expect.arrayContaining([child.id, grandchild.id]));
    expect(visibleIds).not.toContain(parent.id);
    expect(visibleIds).not.toContain(unrelated.id);

    // Self-approval, unrelated permissions, parent/sibling/cycle/cross-host tampering all fail
    for (const [catalog, tool, args] of [
      [
        parentCatalog,
        "respond_to_permission",
        { agentId: parent.id, requestId: "perm-parent", response: { behavior: "allow" } },
      ],
      [
        parentCatalog,
        "respond_to_permission",
        { agentId: unrelated.id, requestId: "perm-unrelated", response: { behavior: "allow" } },
      ],
      [
        childCatalog,
        "respond_to_permission",
        { agentId: parent.id, requestId: "perm-parent", response: { behavior: "allow" } },
      ],
      [siblingCatalog, "set_agent_mode", { agentId: child.id, modeId: "plan" }],
      [siblingCatalog, "update_agent", { agentId: parent.id, name: "Tampered" }],
      [siblingCatalog, "set_agent_mode", { agentId: cycleA.id, modeId: "plan" }],
      [
        childCatalog,
        "send_agent_prompt",
        { agentId: parent.id, prompt: "hi", sessionMode: "plan" },
      ],
      [parentCatalog, "set_agent_mode", { agentId: foreignParentChild.id, modeId: "plan" }],
    ] as const) {
      await expect(catalog.executeTool(tool, args)).rejects.toThrow(PaseoToolInputError);
    }

    // Parent CAN answer child and grandchild permissions
    await expect(
      parentCatalog.executeTool("respond_to_permission", {
        agentId: child.id,
        requestId: "perm-child",
        response: { behavior: "allow" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    await expect(
      parentCatalog.executeTool("respond_to_permission", {
        agentId: grandchild.id,
        requestId: "perm-grandchild",
        response: { behavior: "allow" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(parentSession!.responded).toHaveLength(0);
    expect(childSession!.responded).toHaveLength(1);
    expect(grandchildSession!.responded).toHaveLength(1);
  });

  it("enforces remote descendant lineage and mode ceiling on remote send_agent_prompt with sessionMode", async () => {
    const h = await createHarness();
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const defaultCaller = await h.spawn("claude", { modeId: "default" });
    const localChild = await h.spawn("claude", { modeId: "default", parentId: defaultCaller.id });
    const localUnrelated = await h.spawn("claude", { modeId: "default" });
    const unattendedCaller = await h.spawn("claude", { modeId: "bypassPermissions" });

    const remoteEntry = (
      id: string,
      labels: Record<string, string>,
      modeIds: string[] = ["plan", "default"],
    ) =>
      [
        id,
        {
          id,
          provider: "claude",
          cwd: "/r",
          status: "idle",
          labels,
          availableModes: modeIds.map((modeId) => ({ id: modeId, label: modeId })),
        },
      ] as const;
    const remoteAgents = new Map([
      remoteEntry("remote-unrelated", {}, ["plan"]),
      remoteEntry("remote-wrong-host", { [PARENT_AGENT_ID_LABEL]: planCaller.id }, ["plan"]),
      remoteEntry(
        "remote-plan-child",
        { [PARENT_AGENT_ID_LABEL]: planCaller.id, [PARENT_SERVER_ID_LABEL]: "srv_local" },
        ["plan", "bypassPermissions"],
      ),
      remoteEntry("remote-default-child", {
        [PARENT_AGENT_ID_LABEL]: defaultCaller.id,
        [PARENT_SERVER_ID_LABEL]: "srv_local",
      }),
      remoteEntry("remote-default-grandchild", {
        [PARENT_AGENT_ID_LABEL]: "remote-default-child",
        [PARENT_SERVER_ID_LABEL]: "srv_remote",
      }),
      remoteEntry("remote-via-local-child", {
        [PARENT_AGENT_ID_LABEL]: localChild.id,
        [PARENT_SERVER_ID_LABEL]: "srv_local",
      }),
      remoteEntry(
        "remote-via-local-unrelated",
        { [PARENT_AGENT_ID_LABEL]: localUnrelated.id, [PARENT_SERVER_ID_LABEL]: "srv_local" },
        ["plan"],
      ),
      remoteEntry("remote-via-other-host", {
        [PARENT_AGENT_ID_LABEL]: "other-host-child",
        [PARENT_SERVER_ID_LABEL]: "srv_other",
      }),
      remoteEntry(
        "remote-unattended-child",
        { [PARENT_AGENT_ID_LABEL]: unattendedCaller.id, [PARENT_SERVER_ID_LABEL]: "srv_local" },
        ["plan", "bypassPermissions"],
      ),
    ]);
    const otherHostAgents = new Map([
      remoteEntry(
        "other-host-child",
        { [PARENT_AGENT_ID_LABEL]: defaultCaller.id, [PARENT_SERVER_ID_LABEL]: "srv_local" },
        ["default"],
      ),
    ]);

    const makeRemote = (callerId: string) => {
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
          use: async (hostId, action) => {
            const store = hostId === "srv_other" ? otherHostAgents : remoteAgents;
            return action({
              fetchAgent: async (id: string) => (store.has(id) ? { agent: store.get(id)! } : null),
              sendMessage,
            } as never);
          },
        }),
      });
      return { resolver, sendMessage };
    };

    const planRemote = makeRemote(planCaller.id);
    for (const args of [
      { agentId: "remote-unrelated", prompt: "hi", sessionMode: "plan" },
      { agentId: "remote-wrong-host", prompt: "hi", sessionMode: "plan" },
      { agentId: "remote-plan-child", prompt: "go", sessionMode: "bypassPermissions" },
    ]) {
      await expect(
        planRemote.resolver.use("srv_remote", (host) => host.sendPrompt(args, {})),
      ).rejects.toThrow(PaseoToolInputError);
    }
    expect(planRemote.sendMessage).not.toHaveBeenCalled();

    // Plain remote message without sessionMode keeps working
    await expect(
      planRemote.resolver.use("srv_remote", (host) =>
        host.sendPrompt({ agentId: "remote-unrelated", prompt: "plain" }, {}),
      ),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });

    // Constrained caller can downgrade remote grandchildren via remote, local, or third-host children
    const defaultRemote = makeRemote(defaultCaller.id);
    for (const agentId of [
      "remote-default-grandchild",
      "remote-via-local-child",
      "remote-via-other-host",
    ]) {
      await expect(
        defaultRemote.resolver.use("srv_remote", (host) =>
          host.sendPrompt({ agentId, prompt: "plan", sessionMode: "plan" }, {}),
        ),
      ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });
    }
    await expect(
      defaultRemote.resolver.use("srv_remote", (host) =>
        host.sendPrompt(
          { agentId: "remote-via-local-unrelated", prompt: "tamper", sessionMode: "plan" },
          {},
        ),
      ),
    ).rejects.toThrow(PaseoToolInputError);

    const unattendedRemote = makeRemote(unattendedCaller.id);
    await expect(
      unattendedRemote.resolver.use("srv_remote", (host) =>
        host.sendPrompt(
          { agentId: "remote-unattended-child", prompt: "go", sessionMode: "bypassPermissions" },
          {},
        ),
      ),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });
    await expect(
      unattendedRemote.resolver.use("srv_remote", (host) =>
        host.sendPrompt({ agentId: "remote-unrelated", prompt: "tamper", sessionMode: "plan" }, {}),
      ),
    ).rejects.toThrow(PaseoToolInputError);
  });

  it("blocks reserved paseo.* labels on create_agent and update_agent while allowing custom labels", async () => {
    const h = await createHarness();
    const parent = await h.spawn("claude", { modeId: "bypassPermissions" });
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
          provider: "claude/sonnet",
          title: "Spoof",
          initialPrompt: "Hi",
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

    await expect(
      parentCatalog.executeTool("update_agent", { agentId: child.id, labels: { role: "worker" } }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    expect(h.agentManager.getAgent(child.id)?.labels).toMatchObject({
      [PARENT_AGENT_ID_LABEL]: parent.id,
      role: "worker",
    });
  });

  it("enforces caller mode ceiling on create_schedule and update_schedule", async () => {
    const h = await createHarness();
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const openCodePlan = await h.spawn("opencode", { modeId: "plan" });
    const unattendedCaller = await h.spawn("claude", { modeId: "bypassPermissions" });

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
    const unattendedSchedule: StoredSchedule = {
      ...baseSchedule,
      id: "sched-unattended",
      target: { type: "new-agent", config: { provider: "codex", cwd: h.workdir } },
    };
    const scheduleService = {
      createOrReplace: vi.fn(async (input) => ({
        ...baseSchedule,
        id: "sched-new",
        target: input.target,
      })),
      update: vi.fn(async (input) => ({ ...baseSchedule, id: input.id })),
      inspect: vi.fn(async (id: string) =>
        id === unattendedSchedule.id ? unattendedSchedule : baseSchedule,
      ),
    } as unknown as ScheduleService;

    const planCatalog = h.catalogFor(planCaller.id, { scheduleService });
    const openCodeCatalog = h.catalogFor(openCodePlan.id, { scheduleService });
    const unattendedCatalog = h.catalogFor(unattendedCaller.id, { scheduleService });
    const ownerCatalog = h.catalogFor(undefined, { scheduleService });

    for (const [catalog, tool, args] of [
      [
        planCatalog,
        "create_schedule",
        { prompt: "Run", cron: "0 9 * * *", provider: "codex/gpt-5.4" },
      ],
      [openCodeCatalog, "create_schedule", { prompt: "Run", cron: "0 9 * * *" }],
      [planCatalog, "update_schedule", { id: baseSchedule.id, mode: "bypassPermissions" }],
      [planCatalog, "update_schedule", { id: baseSchedule.id, mode: null }],
      [planCatalog, "update_schedule", { id: unattendedSchedule.id, prompt: "Hijack" }],
    ] as const) {
      await expect(catalog.executeTool(tool, args)).rejects.toThrow(PaseoToolInputError);
    }

    await expect(
      planCatalog.executeTool("create_schedule", { prompt: "Plan", cron: "0 9 * * *" }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ id: "sched-new" }) });
    await expect(
      planCatalog.executeTool("update_schedule", { id: baseSchedule.id, prompt: "Updated plan" }),
    ).resolves.toMatchObject({
      structuredContent: expect.objectContaining({ id: baseSchedule.id }),
    });
    await expect(
      unattendedCatalog.executeTool("create_schedule", {
        prompt: "Nightly",
        cron: "0 2 * * *",
        provider: "codex/gpt-5.4",
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ id: "sched-new" }) });
    await expect(
      ownerCatalog.executeTool("update_schedule", {
        id: baseSchedule.id,
        mode: "bypassPermissions",
      }),
    ).resolves.toMatchObject({
      structuredContent: expect.objectContaining({ id: baseSchedule.id }),
    });
  });

  it("ranks a colored OpenCode agent by its built-in tier and keeps the color", async () => {
    const h = await createHarness({
      openCodeModes: [
        { id: "plan", label: "Plan", colorTier: "#ff6b6b" },
        { id: "build", label: "Build", colorTier: "#4ecdc4" },
        { id: "review", label: "Review", colorTier: "#ffd166" },
      ],
    });
    const modes = await h.realSnapshots.listModes({
      provider: "opencode",
      cwd: h.workdir,
      wait: true,
    });
    const claudeCaller = await h.spawn("claude", { modeId: "default" });
    const openCodePlanCaller = await h.spawn("opencode", { modeId: "plan" });
    const create = (callerId: string, provider: string, modeId: string) =>
      h.catalogFor(callerId).executeTool("create_agent", {
        provider,
        title: "Child",
        initialPrompt: "Hi",
        settings: { modeId },
      });

    expect(modes.map((mode) => mode.colorTier)).toEqual(["#ff6b6b", "#4ecdc4", "#ffd166"]);
    await expect(create(claudeCaller.id, "opencode/model", "plan")).resolves.toMatchObject({
      structuredContent: expect.objectContaining({ currentModeId: "plan" }),
    });
    await expect(create(openCodePlanCaller.id, "claude/sonnet", "plan")).resolves.toMatchObject({
      structuredContent: expect.objectContaining({ currentModeId: "plan" }),
    });
    await expect(create(openCodePlanCaller.id, "opencode/model", "build")).rejects.toThrow(
      "cannot set more permissive mode 'build'",
    );
    await expect(create(claudeCaller.id, "opencode/model", "review")).rejects.toThrow(
      "cannot switch to unclassified mode 'review'",
    );
  });

  it("enforces explicit permissionTier independently of colorTier and keeps COMPAT fallback for external plugins", async () => {
    const h = await createHarness({
      customAcpModes: [
        {
          id: "auto",
          label: "Auto",
          colorTier: "moderate",
          permissionTier: "dangerous",
          isUnattended: false,
        },
        {
          id: "safe-colored",
          label: "Safe Colored",
          colorTier: "#38bdf8",
          permissionTier: "safe",
        },
        { id: "legacy-safe", label: "Legacy Safe", colorTier: "safe" },
      ],
    });
    const moderateCaller = await h.spawn("claude", { modeId: "acceptEdits" });
    const planCaller = await h.spawn("claude", { modeId: "plan" });
    const create = (callerId: string, modeId: string) =>
      h.catalogFor(callerId).executeTool("create_agent", {
        provider: "custom-acp/model",
        title: "Child",
        initialPrompt: "Hi",
        settings: { modeId },
      });

    await expect(create(moderateCaller.id, "auto")).rejects.toThrow(
      "cannot set more permissive mode 'auto'",
    );
    await expect(create(moderateCaller.id, "safe-colored")).resolves.toMatchObject({
      structuredContent: expect.objectContaining({ currentModeId: "safe-colored" }),
    });
    await expect(create(moderateCaller.id, "legacy-safe")).resolves.toMatchObject({
      structuredContent: expect.objectContaining({ currentModeId: "legacy-safe" }),
    });
    await expect(create(planCaller.id, "legacy-safe")).rejects.toThrow(
      "cannot set more permissive mode 'legacy-safe'",
    );
  });

  it("allows a same-mode child without loading the provider catalog", async () => {
    const h = await createHarness();
    const parent = await h.spawn("custom-acp", { modeId: "review" });
    const stub = createProviderSnapshotManagerStub();
    stub.classifyMode.mockImplementation((input) => h.providerSnapshotManager.classifyMode(input));
    stub.listModes.mockRejectedValue(new Error("catalog unavailable"));
    const policy = createAgentCallerPolicy({
      callerAgentId: parent.id,
      agentManager: h.agentManager,
      agentStorage: h.agentStorage,
      providerSnapshotManager: stub.manager,
    });

    await expect(
      policy.assertWithinCeiling({ provider: "custom-acp", cwd: h.workdir, modeId: "review" }),
    ).resolves.toBeUndefined();
  });

  it("loads the provider catalog when checking mode changes on a stored non-live descendant", async () => {
    const h = await createHarness();
    const parent = await h.spawn("claude", { modeId: "acceptEdits" });
    const storedChildId = "stored-antigravity-child";
    await h.agentStorage.upsert({
      id: storedChildId,
      provider: "antigravity",
      cwd: h.workdir,
      title: "Stored Antigravity child",
      labels: { "paseo.parent": parent.id },
      metadata: {},
      lastStatus: "closed",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lastModeId: "default",
      config: {
        modeId: "default",
      },
    });
    const coldCatalogModes: AgentMode[] = [
      { id: "default", label: "Default", permissionTier: "safe", icon: "Shield" },
      { id: "plan", label: "Plan", permissionTier: "safe", icon: "ShieldEllipsis" },
      { id: "accept-edits", label: "Accept Edits", permissionTier: "moderate", icon: "ShieldPlus" },
      {
        id: "auto",
        label: "Auto",
        permissionTier: "dangerous",
        isUnattended: false,
        icon: "ShieldAlert",
      },
      {
        id: "full-access",
        label: "Full access",
        permissionTier: "dangerous",
        colorTier: "dangerous",
        isUnattended: true,
        icon: "ShieldOff",
      },
    ];
    const stub = createProviderSnapshotManagerStub();
    stub.classifyMode.mockImplementation((input) => h.realSnapshots.classifyMode(input));
    stub.listModes.mockResolvedValue(coldCatalogModes);
    const policy = createAgentCallerPolicy({
      callerAgentId: parent.id,
      agentManager: h.agentManager,
      agentStorage: h.agentStorage,
      providerSnapshotManager: stub.manager,
    });

    await expect(
      policy.assertWithinCeiling({ agentId: storedChildId, modeId: "accept-edits" }),
    ).resolves.toBeUndefined();
    await expect(
      policy.assertWithinCeiling({ agentId: storedChildId, modeId: "plan" }),
    ).resolves.toBeUndefined();
    await expect(
      policy.assertWithinCeiling({ agentId: storedChildId, modeId: "auto" }),
    ).rejects.toThrow("cannot set more permissive mode 'auto' (antigravity)");
    await expect(
      policy.assertWithinCeiling({ agentId: storedChildId, modeId: "full-access" }),
    ).rejects.toThrow("cannot set unattended mode or options for 'antigravity'");
    expect(stub.listModes).toHaveBeenCalledWith({
      provider: "antigravity",
      cwd: h.workdir,
      wait: true,
    });
  });

  it("preserves unattended parent orchestration, owner calls, and provider-owned classifyMode semantics", async () => {
    const h = await createHarness();
    const codexParent = await h.spawn("codex", { modeId: "full-access" });
    const openCodeParent = await h.spawn("opencode", {
      modeId: "build",
      providerOptions: { auto_accept: true },
    });

    const codexCatalog = h.catalogFor(codexParent.id);
    const created = await codexCatalog.executeTool("create_agent", {
      provider: "claude/sonnet",
      title: "Worker",
      initialPrompt: "Build",
      settings: { modeId: "bypassPermissions" },
      labels: { role: "worker" },
    });
    const childId = (created.structuredContent as { agentId: string }).agentId;
    expect(h.agentManager.getAgent(childId)?.currentModeId).toBe("bypassPermissions");

    await expect(
      codexCatalog.executeTool("set_agent_mode", { agentId: childId, modeId: "default" }),
    ).resolves.toMatchObject({ structuredContent: { success: true, newMode: "default" } });
    await expect(
      h.catalogFor(openCodeParent.id).executeTool("create_agent", {
        provider: "claude/sonnet",
        title: "From auto_accept",
        initialPrompt: "Build",
        settings: { modeId: "bypassPermissions" },
      }),
    ).resolves.toMatchObject({
      structuredContent: expect.objectContaining({ currentModeId: "bypassPermissions" }),
    });

    // Top-level owner retains full access
    const ownerCatalog = h.catalogFor(undefined);
    h.clients.claude.sessions[0]!.requestPermission("perm-owner");
    await h.agentManager.flush();
    await expect(
      ownerCatalog.executeTool("respond_to_permission", {
        agentId: childId,
        requestId: "perm-owner",
        response: { behavior: "allow" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });
    await expect(
      ownerCatalog.executeTool("update_agent", {
        agentId: childId,
        labels: { "paseo.owner-tag": "ok" },
      }),
    ).resolves.toMatchObject({ structuredContent: { success: true } });

    // Real ProviderSnapshotManager.classifyMode owns manifest enrichment and Codex options
    expect(
      h.realSnapshots.classifyMode({
        provider: "claude",
        cwd: h.workdir,
        modeId: "bypassPermissions",
        availableModes: [{ id: "bypassPermissions", label: "Bypass" }],
      }).isUnattended,
    ).toBe(true);
    expect(
      h.realSnapshots.classifyMode({
        provider: "codex",
        cwd: h.workdir,
        modeId: "auto",
        providerOptions: { approval_policy: "never" },
        availableModes: [{ id: "auto", label: "Auto" }],
      }).isUnattended,
    ).toBe(true);
    expect(
      h.realSnapshots.classifyMode({
        provider: "codex",
        cwd: h.workdir,
        modeId: "auto",
        providerOptions: { sandbox_mode: "danger-full-access" },
        availableModes: [{ id: "auto", label: "Auto" }],
      }).isUnattended,
    ).toBe(true);

    // Policy trusts providerSnapshotManager.classifyMode directly with no hardcoded option fallbacks
    const planAgent = await h.spawn("claude", { modeId: "plan" });
    const stub = createProviderSnapshotManagerStub();
    stub.classifyMode.mockReturnValue({
      provider: "claude",
      explicitModeId: "plan",
      modeId: "plan",
      isUnattended: false,
      rank: 1,
    });
    const policy = createAgentCallerPolicy({
      callerAgentId: planAgent.id,
      agentManager: h.agentManager,
      agentStorage: h.agentStorage,
      providerSnapshotManager: stub.manager,
    });
    await expect(
      policy.assertWithinCeiling({ agentId: planAgent.id, featurePatch: { auto_accept: true } }),
    ).resolves.toBeUndefined();
    expect(stub.classifyMode).toHaveBeenCalled();
  });

  it("blocks option resets and inherited provider defaults that enable unattended execution", async () => {
    const h = await createHarness({ openCodeDefaults: { auto_accept: true } });
    const openCodeCaller = await h.spawn("opencode", {
      modeId: "build",
      providerOptions: { auto_accept: false },
    });
    const claudePlan = await h.spawn("claude", { modeId: "plan" });
    const openCodeCatalog = h.catalogFor(openCodeCaller.id);
    const claudeCatalog = h.catalogFor(claudePlan.id);

    // Resetting auto_accept to null falls back to OpenCode's unattended provider default
    await expect(
      openCodeCatalog.executeTool("update_agent", {
        agentId: openCodeCaller.id,
        settings: { features: { auto_accept: null } },
      }),
    ).rejects.toThrow(PaseoToolInputError);

    // Same-provider create inherits caller's auto_accept: false safely, while resetting it to null fails
    const inheritedChild = await openCodeCatalog.executeTool("create_agent", {
      provider: "opencode/model",
      title: "Inherited safe option",
      initialPrompt: "Hi",
    });
    const inheritedChildId = (inheritedChild.structuredContent as { agentId: string }).agentId;
    expect(h.agentManager.getAgent(inheritedChildId)?.effectiveOptions?.auto_accept).toBe(false);

    await expect(
      openCodeCatalog.executeTool("create_agent", {
        provider: "opencode/model",
        title: "Reset inherited option",
        initialPrompt: "Hi",
        settings: { features: { auto_accept: null } },
      }),
    ).rejects.toThrow(PaseoToolInputError);

    // Cross-provider create that omits auto_accept inherits the unattended provider default
    await expect(
      claudeCatalog.executeTool("create_agent", {
        provider: "opencode/model",
        title: "Cross-provider default",
        initialPrompt: "Hi",
        settings: { modeId: "plan" },
      }),
    ).rejects.toThrow(PaseoToolInputError);

    // Explicitly opting out of the unattended default stays within ceiling
    await expect(
      claudeCatalog.executeTool("create_agent", {
        provider: "opencode/model",
        title: "Safe child",
        initialPrompt: "Hi",
        settings: { modeId: "plan", features: { auto_accept: false } },
      }),
    ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ type: "opencode" }) });
  });
});
