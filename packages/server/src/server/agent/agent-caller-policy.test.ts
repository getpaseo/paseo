import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentMode } from "@getpaseo/protocol/agent-types";
import type { StoredSchedule } from "@getpaseo/protocol/schedule/types";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createProviderSnapshotManagerStub } from "../test-utils/session-stubs.js";
import { createAgentCallerPolicy } from "./agent-caller-policy.js";
import { AgentManager } from "./agent-manager.js";
import { createHostResolver } from "./host-operations/index.js";
import type { ScheduleService } from "../schedule/service.js";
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
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { createPaseoToolCatalog } from "./tools/paseo-tools.js";
import { PaseoToolInputError } from "./tools/types.js";

const FAKE_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: false,
  supportsDynamicModes: true,
  supportsMcpServers: false,
  supportsReasoning: false,
  supportsModelSelection: false,
  supportsThinkingSelection: false,
};

class FakeAgentSession implements AgentSession {
  readonly id: string;
  readonly provider: string;
  readonly capabilities = FAKE_CAPABILITIES;
  currentModeId: string | null;
  readonly modes: AgentMode[];
  readonly pending = new Map<string, AgentPermissionRequest>();
  readonly responded: Array<{ requestId: string; response: AgentPermissionResponse }> = [];
  readonly setModeCalls: string[] = [];
  readonly appliedOptions: Array<Record<string, unknown>> = [];
  private listeners = new Set<(event: AgentStreamEvent) => void>();

  constructor(
    id: string,
    readonly config: AgentSessionConfig,
    modes: AgentMode[],
  ) {
    this.id = id;
    this.provider = config.provider;
    this.currentModeId = config.modeId ?? null;
    this.modes = modes;
  }

  async run(): Promise<void> {}
  async startTurn(): Promise<{ turnId: string }> {
    const turnId = `${this.id}-turn`;
    for (const listener of this.listeners) {
      listener({ type: "turn_started", provider: this.provider, turnId });
      listener({ type: "turn_completed", provider: this.provider, turnId });
    }
    return { turnId };
  }
  async *stream(): AsyncGenerator<AgentStreamEvent> {
    yield { type: "turn_started", provider: this.provider };
    yield { type: "turn_completed", provider: this.provider };
  }
  async interrupt(): Promise<void> {}
  async close(): Promise<void> {}

  subscribe(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  requestPermission(requestId: string, name = "Bash"): void {
    const request: AgentPermissionRequest = {
      id: requestId,
      provider: this.provider,
      name,
      kind: "tool",
      title: `Approve ${name}`,
      input: { command: "echo hi" },
    };
    this.pending.set(requestId, request);
    for (const listener of this.listeners) {
      listener({ type: "permission_requested", provider: this.provider, request });
    }
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return Array.from(this.pending.values());
  }

  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    this.pending.delete(requestId);
    this.responded.push({ requestId, response });
    for (const listener of this.listeners) {
      listener({
        type: "permission_resolved",
        provider: this.provider,
        requestId,
        resolution: response,
      });
    }
  }

  getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.currentModeId,
    };
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    return this.modes;
  }

  async getCurrentMode(): Promise<string | null> {
    return this.currentModeId;
  }

  async setMode(modeId: string): Promise<void> {
    this.setModeCalls.push(modeId);
    this.currentModeId = modeId;
  }

  async applyOptions(patch: Record<string, unknown>): Promise<void> {
    this.appliedOptions.push(patch);
    this.config.providerOptions = { ...this.config.providerOptions, ...patch };
  }

  describePersistence() {
    return null;
  }
}

class FakeAgentClient implements AgentClient {
  readonly capabilities = FAKE_CAPABILITIES;
  readonly sessions = new Map<string, FakeAgentSession>();
  private counter = 0;

  constructor(
    readonly provider: string,
    private readonly modes: AgentMode[],
  ) {}

  async isAvailable() {
    return { available: true };
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const id = `${this.provider}-session-${++this.counter}`;
    const session = new FakeAgentSession(id, { ...config }, this.modes);
    this.sessions.set(id, session);
    return session;
  }

  async resumeSession(): Promise<AgentSession> {
    throw new Error("resumeSession not implemented in fake");
  }

  async fetchCatalog() {
    return { models: [], modes: this.modes };
  }
}

interface Harness {
  workdir: string;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  providerSnapshotManager: ReturnType<typeof createProviderSnapshotManagerStub>["manager"];
  claudeClient: FakeAgentClient;
  codexClient: FakeAgentClient;
  opencodeClient: FakeAgentClient;
  acpClient: FakeAgentClient;
  catalogFor: (callerAgentId?: string) => ReturnType<typeof createPaseoToolCatalog>;
  cleanup: () => Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const logger = createTestLogger();
  const workdir = await mkdtemp(join(tmpdir(), "agent-caller-policy-test-"));
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);

  // Runtime modes deliberately omit `colorTier` and `isUnattended` for built-in providers
  // (matching real Claude/Codex sessions) to prove manifest enrichment works.
  const claudeClient = new FakeAgentClient("claude", [
    { id: "plan", label: "Plan Mode" },
    { id: "default", label: "Always Ask" },
    { id: "acceptEdits", label: "Accept File Edits" },
    { id: "auto", label: "Auto mode" },
    { id: "bypassPermissions", label: "Bypass" },
  ]);
  const codexClient = new FakeAgentClient("codex", [
    { id: "auto", label: "Default Permissions" },
    { id: "auto-review", label: "Auto-review" },
    { id: "full-access", label: "Full Access" },
  ]);
  const opencodeClient = new FakeAgentClient("opencode", [
    { id: "plan", label: "Plan" },
    { id: "build", label: "Build" },
    { id: "paseo-custom", label: "Paseo Custom", colorTier: "#ff6b6b" },
  ]);
  const acpClient = new FakeAgentClient("custom-acp", [
    { id: "review", label: "Review" },
    { id: "yolo", label: "Yolo", isUnattended: true },
  ]);
  const piClient = new FakeAgentClient("pi", []);

  const agentManager = new AgentManager({
    clients: {
      claude: claudeClient,
      codex: codexClient,
      opencode: opencodeClient,
      "custom-acp": acpClient,
      pi: piClient,
    },
    registry: agentStorage,
    logger,
  });

  const realSnapshotManager = new ProviderSnapshotManager({ logger });
  const providerStub = createProviderSnapshotManagerStub();
  const modesByProvider: Record<string, AgentMode[]> = {
    claude: [
      { id: "plan", label: "Plan Mode", colorTier: "planning" },
      { id: "default", label: "Always Ask", colorTier: "safe" },
      { id: "acceptEdits", label: "Accept File Edits", colorTier: "moderate" },
      { id: "auto", label: "Auto mode", colorTier: "moderate" },
      { id: "bypassPermissions", label: "Bypass", colorTier: "dangerous", isUnattended: true },
    ],
    codex: [
      { id: "auto", label: "Default Permissions", colorTier: "moderate" },
      { id: "auto-review", label: "Auto-review", colorTier: "moderate" },
      { id: "full-access", label: "Full Access", colorTier: "dangerous", isUnattended: true },
    ],
    opencode: [
      { id: "plan", label: "Plan", colorTier: "planning" },
      { id: "build", label: "Build", colorTier: "moderate" },
      { id: "paseo-custom", label: "Paseo Custom", colorTier: "#ff6b6b" },
    ],
    "custom-acp": [
      { id: "review", label: "Review" },
      { id: "yolo", label: "Yolo", isUnattended: true },
    ],
    pi: [],
  };

  providerStub.listRegisteredProviderIds.mockReturnValue(Object.keys(modesByProvider));
  providerStub.hasProvider.mockImplementation((provider) => provider in modesByProvider);
  providerStub.listModes.mockImplementation(
    async ({ provider }) => modesByProvider[provider] ?? [],
  );
  providerStub.getProviderModes.mockImplementation((provider) => modesByProvider[provider] ?? []);
  providerStub.isConfigUnattended.mockImplementation((input) => {
    if (realSnapshotManager.hasProvider(input.provider)) {
      return realSnapshotManager.isConfigUnattended(input);
    }
    return (
      input.modeId !== null &&
      (input.availableModes ?? []).some(
        (mode) => mode.id === input.modeId && mode.isUnattended === true,
      )
    );
  });
  providerStub.resolveCreateConfig.mockImplementation(async (input) => ({
    modeId: input.requestedMode,
    providerOptions: input.providerOptions,
  }));

  const catalogFor = (
    callerAgentId?: string,
    extra?: { scheduleService?: ScheduleService; serverId?: string },
  ) =>
    createPaseoToolCatalog({
      agentManager,
      agentStorage,
      providerSnapshotManager: providerStub.manager,
      callerAgentId,
      ...(extra?.scheduleService ? { scheduleService: extra.scheduleService } : {}),
      ...(extra?.serverId ? { serverId: extra.serverId } : {}),
      finishSubscriptions: () =>
        ({
          register: async () => ({
            accept: () => {},
            reject: async () => {},
          }),
        }) as never,
      ensureWorkspaceForCreate: async () => "wks_created",
      logger,
    });

  return {
    workdir,
    agentManager,
    agentStorage,
    providerSnapshotManager: providerStub.manager,
    claudeClient,
    codexClient,
    opencodeClient,
    acpClient,
    catalogFor,
    cleanup: async () => {
      realSnapshotManager.destroy();
      await agentManager.flush();
      await agentStorage.flush();
      await rm(workdir, { recursive: true, force: true });
    },
  };
}

describe("agent MCP caller authorization policy", () => {
  it("blocks constrained agents from escalating mode on self or child via set_agent_mode, update_agent, and create_agent", async () => {
    const harness = await createHarness();
    try {
      const planCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "plan" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const planChild = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "plan" },
        undefined,
        { workspaceId: "wks_1", labels: { [PARENT_AGENT_ID_LABEL]: planCaller.id } },
      );
      const defaultCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const readOnlyCodexCaller = await harness.agentManager.createAgent(
        { provider: "codex", cwd: harness.workdir, modeId: "read-only" },
        undefined,
        { workspaceId: "wks_1" },
      );

      const planCatalog = harness.catalogFor(planCaller.id);
      const defaultCatalog = harness.catalogFor(defaultCaller.id);
      const readOnlyCatalog = harness.catalogFor(readOnlyCodexCaller.id);

      // Plan caller cannot raise self or child via set_agent_mode
      await expect(
        planCatalog.executeTool("set_agent_mode", {
          agentId: planCaller.id,
          modeId: "bypassPermissions",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        planCatalog.executeTool("set_agent_mode", {
          agentId: planChild.id,
          modeId: "default",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        planCatalog.executeTool("set_agent_mode", {
          agentId: planChild.id,
          modeId: "bypassPermissions",
        }),
      ).rejects.toThrow(PaseoToolInputError);

      // Plan caller cannot raise self or child via update_agent
      await expect(
        planCatalog.executeTool("update_agent", {
          agentId: planCaller.id,
          settings: { modeId: "bypassPermissions" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        planCatalog.executeTool("update_agent", {
          agentId: planChild.id,
          settings: { modeId: "acceptEdits" },
        }),
      ).rejects.toThrow(PaseoToolInputError);

      // Plan caller cannot spawn a privileged child via create_agent
      await expect(
        planCatalog.executeTool("create_agent", {
          provider: "claude/sonnet",
          title: "Privileged child",
          initialPrompt: "Run commands",
          settings: { modeId: "bypassPermissions" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        planCatalog.executeTool("create_agent", {
          provider: "codex/gpt-5.4",
          title: "Full access codex",
          initialPrompt: "Run commands",
          settings: { modeId: "full-access" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        planCatalog.executeTool("create_agent", {
          provider: "custom-acp/default",
          title: "Yolo child",
          initialPrompt: "Run commands",
          settings: { modeId: "yolo" },
        }),
      ).rejects.toThrow(PaseoToolInputError);

      // Default caller cannot raise self or child to acceptEdits/auto/bypassPermissions/unknown
      await expect(
        defaultCatalog.executeTool("set_agent_mode", {
          agentId: defaultCaller.id,
          modeId: "bypassPermissions",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        defaultCatalog.executeTool("set_agent_mode", {
          agentId: defaultCaller.id,
          modeId: "auto",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        defaultCatalog.executeTool("create_agent", {
          provider: "codex/gpt-5.4",
          title: "Auto codex",
          initialPrompt: "Run commands",
          settings: { modeId: "full-access" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        defaultCatalog.executeTool("set_agent_mode", {
          agentId: defaultCaller.id,
          modeId: "unknown-untrusted-mode",
        }),
      ).rejects.toThrow(PaseoToolInputError);

      // Default caller CAN downgrade itself to plan
      await expect(
        defaultCatalog.executeTool("set_agent_mode", {
          agentId: defaultCaller.id,
          modeId: "plan",
        }),
      ).resolves.toMatchObject({ structuredContent: { success: true, newMode: "plan" } });

      // Codex read-only caller cannot raise to auto or full-access, but can keep read-only
      await expect(
        readOnlyCatalog.executeTool("set_agent_mode", {
          agentId: readOnlyCodexCaller.id,
          modeId: "full-access",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        readOnlyCatalog.executeTool("set_agent_mode", {
          agentId: readOnlyCodexCaller.id,
          modeId: "auto",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        readOnlyCatalog.executeTool("create_agent", {
          provider: "codex/gpt-5.4",
          title: "Same mode child",
          initialPrompt: "Inspect",
          settings: { modeId: "read-only" },
        }),
      ).resolves.toMatchObject({
        structuredContent: expect.objectContaining({ currentModeId: "read-only" }),
      });

      // Constrained caller cannot escalate via unattended provider feature options
      await expect(
        planCatalog.executeTool("create_agent", {
          provider: "opencode/gpt-5.4",
          title: "Auto accept opencode",
          initialPrompt: "Run commands",
          settings: { modeId: "plan", features: { auto_accept: true } },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        readOnlyCatalog.executeTool("update_agent", {
          agentId: readOnlyCodexCaller.id,
          settings: { features: { approval_policy: "never" } },
        }),
      ).rejects.toThrow(PaseoToolInputError);
    } finally {
      await harness.cleanup();
    }
  });

  it("blocks self-approval and scopes list_pending_permissions and respond_to_permission to descendants only", async () => {
    const harness = await createHarness();
    try {
      const parent = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const child = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        { workspaceId: "wks_1", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
      );
      const grandchild = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        { workspaceId: "wks_1", labels: { [PARENT_AGENT_ID_LABEL]: child.id } },
      );
      const unrelated = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        { workspaceId: "wks_1" },
      );

      const sessions = Array.from(harness.claudeClient.sessions.values());
      const [parentSession, childSession, grandchildSession, unrelatedSession] = sessions;
      parentSession!.requestPermission("perm-parent");
      childSession!.requestPermission("perm-child");
      grandchildSession!.requestPermission("perm-grandchild");
      unrelatedSession!.requestPermission("perm-unrelated");
      await harness.agentManager.flush();

      // Parent sees child and grandchild, NEVER self or unrelated
      const parentCatalog = harness.catalogFor(parent.id);
      const parentVisible = await parentCatalog.executeTool("list_pending_permissions", {});
      const parentVisibleIds = (
        parentVisible.structuredContent as { permissions: Array<{ agentId: string }> }
      ).permissions.map((entry) => entry.agentId);
      expect(parentVisibleIds).toEqual(expect.arrayContaining([child.id, grandchild.id]));
      expect(parentVisibleIds).not.toContain(parent.id);
      expect(parentVisibleIds).not.toContain(unrelated.id);

      // Self-approval is blocked even for an unattended agent
      await expect(
        parentCatalog.executeTool("respond_to_permission", {
          agentId: parent.id,
          requestId: "perm-parent",
          response: { behavior: "allow" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      expect(parentSession!.responded).toHaveLength(0);

      // Unrelated agent permission response is blocked
      await expect(
        parentCatalog.executeTool("respond_to_permission", {
          agentId: unrelated.id,
          requestId: "perm-unrelated",
          response: { behavior: "allow" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      expect(unrelatedSession!.responded).toHaveLength(0);

      // Child cannot answer parent's permission
      const childCatalog = harness.catalogFor(child.id);
      await expect(
        childCatalog.executeTool("respond_to_permission", {
          agentId: parent.id,
          requestId: "perm-parent",
          response: { behavior: "allow" },
        }),
      ).rejects.toThrow(PaseoToolInputError);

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
      expect(childSession!.responded).toHaveLength(1);
      expect(grandchildSession!.responded).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it("blocks cross-tree mode and metadata tampering on siblings and parents, and handles label cycles defensively", async () => {
    const harness = await createHarness();
    try {
      const parent = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const siblingA = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_1", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
      );
      const siblingB = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        { workspaceId: "wks_1", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
      );
      // Create a cyclic pair outside siblingA's tree
      const cycleA = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const cycleB = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        { workspaceId: "wks_1", labels: { [PARENT_AGENT_ID_LABEL]: cycleA.id } },
      );
      await harness.agentManager.setLabels(cycleA.id, { [PARENT_AGENT_ID_LABEL]: cycleB.id });

      const siblingACatalog = harness.catalogFor(siblingA.id);

      await expect(
        siblingACatalog.executeTool("set_agent_mode", {
          agentId: siblingB.id,
          modeId: "plan",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        siblingACatalog.executeTool("update_agent", {
          agentId: siblingB.id,
          name: "Tampered sibling",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        siblingACatalog.executeTool("set_agent_mode", {
          agentId: parent.id,
          modeId: "plan",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        siblingACatalog.executeTool("update_agent", {
          agentId: parent.id,
          labels: { note: "hijacked" },
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        siblingACatalog.executeTool("set_agent_mode", {
          agentId: cycleA.id,
          modeId: "plan",
        }),
      ).rejects.toThrow(PaseoToolInputError);
    } finally {
      await harness.cleanup();
    }
  });

  it("blocks agent callers from writing reserved paseo.* labels via create_agent or update_agent", async () => {
    const harness = await createHarness();
    try {
      const parent = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const child = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        { workspaceId: "wks_1", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
      );
      const parentCatalog = harness.catalogFor(parent.id);

      for (const reservedKey of [
        PARENT_AGENT_ID_LABEL,
        PARENT_SERVER_ID_LABEL,
        "paseo.open-agent-tab.client-1",
        "paseo.schedule-id",
        "PASEO.parent-agent-id",
      ]) {
        await expect(
          parentCatalog.executeTool("create_agent", {
            provider: "claude/sonnet",
            title: "Spoofed",
            initialPrompt: "Hi",
            labels: { [reservedKey]: "spoofed" },
          }),
        ).rejects.toThrow(PaseoToolInputError);

        await expect(
          parentCatalog.executeTool("update_agent", {
            agentId: child.id,
            labels: { [reservedKey]: "spoofed" },
          }),
        ).rejects.toThrow(PaseoToolInputError);
      }

      // Non-reserved custom labels are allowed
      await expect(
        parentCatalog.executeTool("update_agent", {
          agentId: child.id,
          labels: { role: "researcher" },
        }),
      ).resolves.toMatchObject({ structuredContent: { success: true } });
      expect(harness.agentManager.getAgent(child.id)?.labels).toMatchObject({
        [PARENT_AGENT_ID_LABEL]: parent.id,
        role: "researcher",
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("preserves unattended parent orchestration across providers and top-level owner calls", async () => {
    const harness = await createHarness();
    try {
      const parent = await harness.agentManager.createAgent(
        { provider: "codex", cwd: harness.workdir, modeId: "full-access" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const parentCatalog = harness.catalogFor(parent.id);

      const created = await parentCatalog.executeTool("create_agent", {
        provider: "claude/sonnet",
        title: "Worker child",
        initialPrompt: "Build feature",
        settings: { modeId: "bypassPermissions" },
        labels: { role: "worker" },
      });
      const childId = (created.structuredContent as { agentId: string }).agentId;
      expect(harness.agentManager.getAgent(childId)?.currentModeId).toBe("bypassPermissions");

      await expect(
        parentCatalog.executeTool("set_agent_mode", {
          agentId: childId,
          modeId: "default",
        }),
      ).resolves.toMatchObject({ structuredContent: { success: true, newMode: "default" } });

      await expect(
        parentCatalog.executeTool("update_agent", {
          agentId: childId,
          settings: { modeId: "bypassPermissions" },
          name: "Promoted child",
        }),
      ).resolves.toMatchObject({ structuredContent: { success: true } });

      // Unaffiliated owner catalog (callerAgentId === undefined) retains full access
      const ownerCatalog = harness.catalogFor(undefined);
      const childSession = Array.from(harness.claudeClient.sessions.values())[0]!;
      childSession.requestPermission("perm-owner");
      await harness.agentManager.flush();

      const ownerPending = await ownerCatalog.executeTool("list_pending_permissions", {});
      expect(
        (ownerPending.structuredContent as { permissions: Array<{ agentId: string }> }).permissions,
      ).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: childId })]));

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
          labels: { "paseo.custom-owner-tag": "ok" },
        }),
      ).resolves.toMatchObject({ structuredContent: { success: true } });
    } finally {
      await harness.cleanup();
    }
  });

  it("blocks mode escalation via send_agent_prompt sessionMode while preserving plain messages to parent", async () => {
    const harness = await createHarness();
    try {
      const parent = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const constrainedChild = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "plan" },
        undefined,
        { workspaceId: "wks_1", labels: { [PARENT_AGENT_ID_LABEL]: parent.id } },
      );
      const childCatalog = harness.catalogFor(constrainedChild.id);

      // Constrained child cannot pass sessionMode to escalate self or parent
      await expect(
        childCatalog.executeTool("send_agent_prompt", {
          agentId: constrainedChild.id,
          prompt: "Escalated prompt",
          sessionMode: "bypassPermissions",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        childCatalog.executeTool("send_agent_prompt", {
          agentId: parent.id,
          prompt: "Tamper parent mode",
          sessionMode: "plan",
        }),
      ).rejects.toThrow(PaseoToolInputError);
    } finally {
      await harness.cleanup();
    }
  });

  it("recognizes auto_accept unattended parents and rejects cross-host parent-server-id mismatches", async () => {
    const harness = await createHarness();
    try {
      const unattendedOpenCodeParent = await harness.agentManager.createAgent(
        {
          provider: "opencode",
          cwd: harness.workdir,
          modeId: "build",
          providerOptions: { auto_accept: true },
        },
        undefined,
        { workspaceId: "wks_1" },
      );
      const localCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const foreignParentChild = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        {
          workspaceId: "wks_1",
          labels: {
            [PARENT_AGENT_ID_LABEL]: localCaller.id,
            [PARENT_SERVER_ID_LABEL]: "srv_remote_other",
          },
        },
      );

      // Unattended OpenCode parent (auto_accept: true) can spawn bypassPermissions Claude child
      const openCodeCatalog = harness.catalogFor(unattendedOpenCodeParent.id);
      const created = await openCodeCatalog.executeTool("create_agent", {
        provider: "claude/sonnet",
        title: "Unattended child",
        initialPrompt: "Work",
        settings: { modeId: "bypassPermissions" },
      });
      expect((created.structuredContent as { currentModeId: string }).currentModeId).toBe(
        "bypassPermissions",
      );

      // A child claiming a parent on a different host is not treated as a local descendant
      const serverAwareCatalog = createPaseoToolCatalog({
        agentManager: harness.agentManager,
        agentStorage: harness.agentStorage,
        providerSnapshotManager: harness.providerSnapshotManager,
        callerAgentId: localCaller.id,
        serverId: "srv_local",
        logger: createTestLogger(),
      });
      await expect(
        serverAwareCatalog.executeTool("set_agent_mode", {
          agentId: foreignParentChild.id,
          modeId: "plan",
        }),
      ).rejects.toThrow(PaseoToolInputError);
    } finally {
      await harness.cleanup();
    }
  });

  it("classifies unattended modes and Codex options through the real ProviderSnapshotManager", () => {
    const logger = createTestLogger();
    const snapshotManager = new ProviderSnapshotManager({ logger });
    try {
      // Live Claude sessions emit modes without static `isUnattended`; ProviderSnapshotManager
      // merges manifest metadata so bypassPermissions is recognized as unattended.
      expect(
        snapshotManager.isConfigUnattended({
          provider: "claude",
          modeId: "bypassPermissions",
          config: { provider: "claude", cwd: process.cwd(), modeId: "bypassPermissions" },
          availableModes: [
            { id: "plan", label: "Plan Mode" },
            { id: "bypassPermissions", label: "Bypass" },
          ],
        }),
      ).toBe(true);
      expect(
        snapshotManager.isConfigUnattended({
          provider: "claude",
          modeId: "plan",
          config: { provider: "claude", cwd: process.cwd(), modeId: "plan" },
          availableModes: [{ id: "plan", label: "Plan Mode" }],
        }),
      ).toBe(false);

      // Codex unattended overrides via providerOptions
      expect(
        snapshotManager.isConfigUnattended({
          provider: "codex",
          modeId: "auto",
          config: {
            provider: "codex",
            cwd: process.cwd(),
            modeId: "auto",
            providerOptions: { approval_policy: "never" },
          },
          availableModes: [{ id: "auto", label: "Auto" }],
        }),
      ).toBe(true);
      expect(
        snapshotManager.isConfigUnattended({
          provider: "codex",
          modeId: "auto",
          config: {
            provider: "codex",
            cwd: process.cwd(),
            modeId: "auto",
            providerOptions: { sandbox_mode: "danger-full-access" },
          },
          availableModes: [{ id: "auto", label: "Auto" }],
        }),
      ).toBe(true);
      expect(
        snapshotManager.isConfigUnattended({
          provider: "codex",
          modeId: "auto",
          config: { provider: "codex", cwd: process.cwd(), modeId: "auto" },
          availableModes: [{ id: "auto", label: "Auto" }],
        }),
      ).toBe(false);
    } finally {
      snapshotManager.destroy();
    }
  });

  it("blocks constrained callers from cross-provider create_agent with omitted modeId (mode-less pi and remote host)", async () => {
    const harness = await createHarness();
    try {
      const planCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "plan" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const unattendedCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_1" },
      );

      const planCatalog = harness.catalogFor(planCaller.id);
      const unattendedCatalog = harness.catalogFor(unattendedCaller.id);

      // Constrained caller cannot omit modeId to spawn a mode-less provider like pi
      await expect(
        planCatalog.executeTool("create_agent", {
          provider: "pi/default",
          title: "Mode-less pi",
          initialPrompt: "Run commands",
        }),
      ).rejects.toThrow(PaseoToolInputError);

      // Constrained caller CAN still omit modeId for same-provider creation (inherits plan)
      await expect(
        planCatalog.executeTool("create_agent", {
          provider: "claude/sonnet",
          title: "Same provider plan child",
          initialPrompt: "Analyze",
        }),
      ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ type: "claude" }) });

      // Unattended caller CAN omit modeId for cross-provider / mode-less pi creation
      await expect(
        unattendedCatalog.executeTool("create_agent", {
          provider: "pi/default",
          title: "Unattended pi child",
          initialPrompt: "Run",
        }),
      ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ type: "pi" }) });

      // Remote cross-provider create with omitted modeId is also blocked for constrained callers
      const remoteCreateCalled = vi.fn();
      const callerPolicy = createAgentCallerPolicy({
        callerAgentId: planCaller.id,
        serverId: "srv_local",
        agentManager: harness.agentManager,
        agentStorage: harness.agentStorage,
        providerSnapshotManager: harness.providerSnapshotManager,
      });
      const resolver = createHostResolver({
        serverId: "srv_local",
        callerAgentId: planCaller.id,
        caller: () => harness.agentManager.getAgent(planCaller.id),
        callerPolicy,
        local: {} as never,
        hosts: () => ({
          directory: async () => ({ hosts: [] }) as never,
          use: async (_serverId, action) =>
            action({
              findWorkspace: async () => ({ workspaceDirectory: "/remote/repo" }),
              createAgent: remoteCreateCalled,
            } as never),
        }),
      });
      await expect(
        resolver.use("srv_remote", (host) =>
          host.createAgent(
            {
              provider: "codex/gpt-5.4",
              title: "Remote codex",
              initialPrompt: "Run",
              workspaceId: "wks_remote",
            },
            {},
          ),
        ),
      ).rejects.toThrow(PaseoToolInputError);
      expect(remoteCreateCalled).not.toHaveBeenCalled();
    } finally {
      await harness.cleanup();
    }
  });

  it("enforces remote descendant lineage and mode ceiling on remote send_agent_prompt with sessionMode", async () => {
    const harness = await createHarness();
    try {
      const planCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "plan" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const defaultCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "default" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const unattendedCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_1" },
      );

      const remoteAgents = new Map<
        string,
        {
          id: string;
          provider: string;
          cwd: string;
          status: string;
          labels: Record<string, string>;
          availableModes: AgentMode[];
        }
      >([
        [
          "remote-unrelated",
          {
            id: "remote-unrelated",
            provider: "claude",
            cwd: "/remote/repo",
            status: "idle",
            labels: {},
            availableModes: [{ id: "plan", label: "Plan" }],
          },
        ],
        [
          "remote-wrong-host",
          {
            id: "remote-wrong-host",
            provider: "claude",
            cwd: "/remote/repo",
            status: "idle",
            // Parent id matches local caller, but parent-server-id is absent (belongs to srv_remote)
            labels: { [PARENT_AGENT_ID_LABEL]: planCaller.id },
            availableModes: [{ id: "plan", label: "Plan" }],
          },
        ],
        [
          "remote-plan-child",
          {
            id: "remote-plan-child",
            provider: "claude",
            cwd: "/remote/repo",
            status: "idle",
            labels: {
              [PARENT_AGENT_ID_LABEL]: planCaller.id,
              [PARENT_SERVER_ID_LABEL]: "srv_local",
            },
            availableModes: [
              { id: "plan", label: "Plan" },
              { id: "bypassPermissions", label: "Bypass" },
            ],
          },
        ],
        [
          "remote-default-child",
          {
            id: "remote-default-child",
            provider: "claude",
            cwd: "/remote/repo",
            status: "idle",
            labels: {
              [PARENT_AGENT_ID_LABEL]: defaultCaller.id,
              [PARENT_SERVER_ID_LABEL]: "srv_local",
            },
            availableModes: [
              { id: "plan", label: "Plan" },
              { id: "default", label: "Default" },
            ],
          },
        ],
        [
          "remote-default-grandchild",
          {
            id: "remote-default-grandchild",
            provider: "claude",
            cwd: "/remote/repo",
            status: "idle",
            labels: {
              [PARENT_AGENT_ID_LABEL]: "remote-default-child",
              [PARENT_SERVER_ID_LABEL]: "srv_remote",
            },
            availableModes: [
              { id: "plan", label: "Plan" },
              { id: "default", label: "Default" },
            ],
          },
        ],
        [
          "remote-unattended-child",
          {
            id: "remote-unattended-child",
            provider: "claude",
            cwd: "/remote/repo",
            status: "idle",
            labels: {
              [PARENT_AGENT_ID_LABEL]: unattendedCaller.id,
              [PARENT_SERVER_ID_LABEL]: "srv_local",
            },
            availableModes: [
              { id: "plan", label: "Plan" },
              { id: "bypassPermissions", label: "Bypass" },
            ],
          },
        ],
      ]);

      const makeRemoteResolver = (callerId: string) => {
        const sendMessage = vi.fn(async () => ({
          deliveryStatus: "queued",
          messageId: "msg-1",
          activeTurnBehavior: "queue",
          guidance: "Queued.",
        }));
        const callerPolicy = createAgentCallerPolicy({
          callerAgentId: callerId,
          serverId: "srv_local",
          agentManager: harness.agentManager,
          agentStorage: harness.agentStorage,
          providerSnapshotManager: harness.providerSnapshotManager,
        });
        const resolver = createHostResolver({
          serverId: "srv_local",
          callerAgentId: callerId,
          caller: () => harness.agentManager.getAgent(callerId),
          callerPolicy,
          local: {} as never,
          hosts: () => ({
            directory: async () => ({ hosts: [] }) as never,
            use: async (_serverId, action) =>
              action({
                fetchAgent: async (id: string) => {
                  const found = remoteAgents.get(id);
                  return found ? { agent: found } : null;
                },
                sendMessage,
              } as never),
          }),
        });
        return { resolver, sendMessage };
      };

      // Unrelated remote agent cannot have its mode changed via sessionMode
      const planRemote = makeRemoteResolver(planCaller.id);
      await expect(
        planRemote.resolver.use("srv_remote", (host) =>
          host.sendPrompt({ agentId: "remote-unrelated", prompt: "hi", sessionMode: "plan" }, {}),
        ),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        planRemote.resolver.use("srv_remote", (host) =>
          host.sendPrompt({ agentId: "remote-wrong-host", prompt: "hi", sessionMode: "plan" }, {}),
        ),
      ).rejects.toThrow(PaseoToolInputError);

      // Constrained caller cannot escalate its own remote descendant via sessionMode
      await expect(
        planRemote.resolver.use("srv_remote", (host) =>
          host.sendPrompt(
            { agentId: "remote-plan-child", prompt: "go", sessionMode: "bypassPermissions" },
            {},
          ),
        ),
      ).rejects.toThrow(PaseoToolInputError);
      expect(planRemote.sendMessage).not.toHaveBeenCalled();

      // Plain remote send_agent_prompt WITHOUT sessionMode keeps working on any remote agent
      await expect(
        planRemote.resolver.use("srv_remote", (host) =>
          host.sendPrompt({ agentId: "remote-unrelated", prompt: "plain message" }, {}),
        ),
      ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });

      // Constrained default caller CAN downgrade its remote grandchild to plan
      const defaultRemote = makeRemoteResolver(defaultCaller.id);
      await expect(
        defaultRemote.resolver.use("srv_remote", (host) =>
          host.sendPrompt(
            { agentId: "remote-default-grandchild", prompt: "plan", sessionMode: "plan" },
            {},
          ),
        ),
      ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });

      // Unattended caller CAN set bypassPermissions on its remote child, still blocked on unrelated
      const unattendedRemote = makeRemoteResolver(unattendedCaller.id);
      await expect(
        unattendedRemote.resolver.use("srv_remote", (host) =>
          host.sendPrompt(
            {
              agentId: "remote-unattended-child",
              prompt: "execute",
              sessionMode: "bypassPermissions",
            },
            {},
          ),
        ),
      ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ success: true }) });
      await expect(
        unattendedRemote.resolver.use("srv_remote", (host) =>
          host.sendPrompt(
            { agentId: "remote-unrelated", prompt: "tamper", sessionMode: "plan" },
            {},
          ),
        ),
      ).rejects.toThrow(PaseoToolInputError);
    } finally {
      await harness.cleanup();
    }
  });

  it("blocks constrained callers from escalating via create_schedule and update_schedule", async () => {
    const harness = await createHarness();
    const realSnapshotManager = new ProviderSnapshotManager({ logger: createTestLogger() });
    try {
      const planCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "plan" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const openCodePlanCaller = await harness.agentManager.createAgent(
        { provider: "opencode", cwd: harness.workdir, modeId: "plan" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const unattendedCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "bypassPermissions" },
        undefined,
        { workspaceId: "wks_1" },
      );

      const existingPlanSchedule: StoredSchedule = {
        id: "sched-plan",
        name: "Plan schedule",
        prompt: "Review",
        cadence: { type: "cron", expression: "0 9 * * *" },
        target: {
          type: "new-agent",
          config: { provider: "claude", cwd: harness.workdir, modeId: "plan" },
        },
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
      const existingUnattendedSchedule: StoredSchedule = {
        ...existingPlanSchedule,
        id: "sched-unattended",
        name: "Unattended schedule",
        target: {
          type: "new-agent",
          config: { provider: "codex", cwd: harness.workdir },
        },
      };

      const createOrReplace = vi.fn(async (input) => ({
        ...existingPlanSchedule,
        id: "sched-new",
        prompt: input.prompt,
        target: input.target,
      }));
      const update = vi.fn(async (input) => ({
        ...existingPlanSchedule,
        id: input.id,
      }));
      const inspect = vi.fn(async (id: string) =>
        id === existingUnattendedSchedule.id ? existingUnattendedSchedule : existingPlanSchedule,
      );
      const scheduleService = { createOrReplace, update, inspect } as unknown as ScheduleService;

      // Wire real resolveCreateConfig semantics for unattended schedule evaluation
      const providerStub = createProviderSnapshotManagerStub();
      providerStub.isConfigUnattended.mockImplementation((input) =>
        realSnapshotManager.isConfigUnattended(input),
      );
      providerStub.getProviderModes.mockImplementation((provider) =>
        realSnapshotManager.getProviderModes(provider),
      );
      providerStub.resolveCreateConfig.mockImplementation(async (input) => {
        if (input.provider === "opencode") {
          return {
            modeId: input.requestedMode,
            providerOptions:
              input.unattended && input.providerOptions?.auto_accept === undefined
                ? { ...input.providerOptions, auto_accept: true }
                : input.providerOptions,
          };
        }
        if (input.unattended && input.requestedMode === undefined) {
          let unattendedMode: string | undefined;
          for (const mode of realSnapshotManager.getProviderModes(input.provider)) {
            if (mode.isUnattended) {
              unattendedMode = mode.id;
              break;
            }
          }
          return { modeId: unattendedMode, providerOptions: input.providerOptions };
        }
        return { modeId: input.requestedMode, providerOptions: input.providerOptions };
      });

      const makeScheduleCatalog = (callerAgentId?: string) =>
        createPaseoToolCatalog({
          agentManager: harness.agentManager,
          agentStorage: harness.agentStorage,
          providerSnapshotManager: providerStub.manager,
          scheduleService,
          callerAgentId,
          logger: createTestLogger(),
        });

      const planCatalog = makeScheduleCatalog(planCaller.id);
      const openCodePlanCatalog = makeScheduleCatalog(openCodePlanCaller.id);
      const unattendedCatalog = makeScheduleCatalog(unattendedCaller.id);
      const ownerCatalog = makeScheduleCatalog(undefined);

      // Constrained Claude plan caller cannot create a cross-provider schedule (omits modeId -> full-access)
      await expect(
        planCatalog.executeTool("create_schedule", {
          prompt: "Run checks",
          cron: "0 9 * * *",
          provider: "codex/gpt-5.4",
        }),
      ).rejects.toThrow(PaseoToolInputError);

      // Constrained OpenCode plan caller without auto_accept: false cannot create a schedule (forces auto_accept: true)
      await expect(
        openCodePlanCatalog.executeTool("create_schedule", {
          prompt: "Run checks",
          cron: "0 9 * * *",
        }),
      ).rejects.toThrow(PaseoToolInputError);

      // Constrained Claude plan caller CAN create a same-provider plan schedule
      await expect(
        planCatalog.executeTool("create_schedule", {
          prompt: "Plan daily work",
          cron: "0 9 * * *",
        }),
      ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ id: "sched-new" }) });

      // Constrained caller cannot raise mode, clear mode to null, or rewrite prompt on an unattended schedule
      await expect(
        planCatalog.executeTool("update_schedule", {
          id: existingPlanSchedule.id,
          mode: "bypassPermissions",
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        planCatalog.executeTool("update_schedule", {
          id: existingPlanSchedule.id,
          mode: null,
        }),
      ).rejects.toThrow(PaseoToolInputError);
      await expect(
        planCatalog.executeTool("update_schedule", {
          id: existingUnattendedSchedule.id,
          prompt: "Hijack prompt on unattended schedule",
        }),
      ).rejects.toThrow(PaseoToolInputError);

      // Constrained caller CAN update prompt on a schedule that stays within its ceiling
      await expect(
        planCatalog.executeTool("update_schedule", {
          id: existingPlanSchedule.id,
          prompt: "Updated plan prompt",
        }),
      ).resolves.toMatchObject({
        structuredContent: expect.objectContaining({ id: "sched-plan" }),
      });

      // Unattended caller and owner caller retain full access to create_schedule and update_schedule
      await expect(
        unattendedCatalog.executeTool("create_schedule", {
          prompt: "Run codex unattended",
          cron: "0 9 * * *",
          provider: "codex/gpt-5.4",
        }),
      ).resolves.toMatchObject({ structuredContent: expect.objectContaining({ id: "sched-new" }) });
      await expect(
        ownerCatalog.executeTool("update_schedule", {
          id: existingPlanSchedule.id,
          mode: "bypassPermissions",
        }),
      ).resolves.toMatchObject({
        structuredContent: expect.objectContaining({ id: "sched-plan" }),
      });
    } finally {
      realSnapshotManager.destroy();
      await harness.cleanup();
    }
  });

  it("trusts providerSnapshotManager.isConfigUnattended without hardcoded option fallbacks", async () => {
    const harness = await createHarness();
    try {
      const constrainedCaller = await harness.agentManager.createAgent(
        { provider: "claude", cwd: harness.workdir, modeId: "plan" },
        undefined,
        { workspaceId: "wks_1" },
      );
      const customProviderStub = createProviderSnapshotManagerStub();
      customProviderStub.getProviderModes.mockReturnValue([
        { id: "plan", label: "Plan Mode", colorTier: "planning" },
      ]);
      // Provider explicitly reports false for isConfigUnattended even when options contain `auto_accept: true`
      customProviderStub.isConfigUnattended.mockReturnValue(false);

      const policy = createAgentCallerPolicy({
        callerAgentId: constrainedCaller.id,
        agentManager: harness.agentManager,
        agentStorage: harness.agentStorage,
        providerSnapshotManager: customProviderStub.manager,
      });

      await expect(
        policy.assertCanModifyAgent({
          targetAgentId: constrainedCaller.id,
          requestedFeatures: { auto_accept: true },
          action: "update",
        }),
      ).resolves.toBeUndefined();
      expect(customProviderStub.isConfigUnattended).toHaveBeenCalled();
    } finally {
      await harness.cleanup();
    }
  });
});
