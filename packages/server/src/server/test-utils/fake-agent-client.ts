import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentOptionControl,
  AgentLaunchContext,
  AgentMode,
  AgentModelDefinition,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentRunOptions,
  AgentRunResult,
  AgentSession,
  AgentSelectOption,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentSlashCommand,
  AgentUsage,
  ConversationRewindResult,
  FetchCatalogOptions,
} from "../agent/agent-sdk-types.js";
import type { AgentPermissionRequest, AgentPermissionResponse } from "../agent/agent-sdk-types.js";
import { isLikelyExternalToolName } from "@getpaseo/protocol/tool-name-normalization";

const TEST_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: true,
  supportsMcpServers: false,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

const TEST_FEATURE_ID = "test_feature";
const TEST_THINKING_OPTIONS: AgentSelectOption[] = [
  { id: "low", label: "Low", isDefault: true },
  { id: "high", label: "High" },
];

const TEST_MODELS: Record<string, Array<{ id: string; label: string }>> = {
  claude: [
    { id: "haiku", label: "Haiku" },
    { id: "sonnet", label: "Sonnet" },
  ],
  codex: [
    { id: "gpt-5.4-mini", label: "gpt-5.4-mini" },
    { id: "gpt-5.4", label: "gpt-5.4" },
  ],
  opencode: [
    { id: "test-model", label: "Test Model" },
    { id: "test-model-alt", label: "Test Model Alt" },
  ],
};

const TEST_MODES: AgentMode[] = [
  {
    id: "bypassPermissions",
    label: "Bypass",
    description: "No permissions",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
  {
    id: "default",
    label: "Default",
    description: "Ask for permissions",
    colorTier: "safe",
    permissionTier: "safe",
  },
  {
    id: "full-access",
    label: "Full access",
    description: "No prompts",
    colorTier: "dangerous",
    permissionTier: "dangerous",
    isUnattended: true,
  },
  {
    id: "auto",
    label: "Auto",
    description: "Ask/allow based on policy",
    colorTier: "moderate",
    permissionTier: "moderate",
  },
  {
    id: "always-ask",
    label: "Always Ask",
    description: "Always prompt",
    colorTier: "safe",
    permissionTier: "safe",
  },
];

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

type TestModesSource =
  | AgentMode[]
  | ((context: { resumePurpose?: string }) => Promise<AgentMode[]>);

type TestCommandsSource =
  | AgentSlashCommand[]
  | "unsupported"
  | ((context: { resumePurpose?: string }) => Promise<AgentSlashCommand[]>);

interface FakeAgentSessionOptions {
  providerName: string;
  config: AgentSessionConfig;
  capabilities?: AgentCapabilityFlags;
  availableModes?: TestModesSource;
  commands?: TestCommandsSource;
  onListCommands?: (context: { resumePurpose?: string }) => void;
  resumePurpose?: string;
  supportsMcpServers?: boolean;
  sessionId?: string;
  memoryMarker?: string | null;
  closeSession?: () => Promise<void>;
  onStartTurn?: (prompt: AgentPromptInput, config: AgentSessionConfig) => void;
  beforeTurnComplete?: (prompt: AgentPromptInput) => Promise<void>;
  beforePermissionResolve?: (requestId: string, response: AgentPermissionResponse) => Promise<void>;
  onPermissionResolvedDelivered?: (requestId: string) => void;
  steerActiveTurn?: AgentSession["steerActiveTurn"];
  onInterrupt?: () => void;
  beforeSetMode?: (modeId: string) => Promise<void>;
  historyEvents?: readonly AgentStreamEvent[];
}

export interface TestAgentClientOptions {
  capabilities?: Partial<AgentCapabilityFlags>;
  availableModes?: TestModesSource;
  commands?: TestCommandsSource;
  onListCommands?: (context: { resumePurpose?: string }) => void;
  sessionId?: string;
  onSession?: (session: { id: string; emit: (event: AgentStreamEvent) => void }) => void;
  beforeCreateSession?: (config: AgentSessionConfig) => Promise<void>;
  beforeResumeSession?: (handle: AgentPersistenceHandle) => Promise<void>;
  archiveNativeSession?: (handle: AgentPersistenceHandle) => Promise<void>;
  closeSession?: () => Promise<void>;
  onStartTurn?: (prompt: AgentPromptInput, config: AgentSessionConfig) => void;
  beforeTurnComplete?: (prompt: AgentPromptInput) => Promise<void>;
  beforePermissionResolve?: (requestId: string, response: AgentPermissionResponse) => Promise<void>;
  onPermissionResolvedDelivered?: (requestId: string) => void;
  steerActiveTurn?: AgentSession["steerActiveTurn"];
  onInterrupt?: () => void;
  beforeSetMode?: (modeId: string) => Promise<void>;
  supportsMcpServers?: boolean;
  supportsLaunchWrap?: boolean;
  onLaunch?: (launch: {
    provider: string;
    config: AgentSessionConfig;
    context?: AgentLaunchContext;
  }) => void;
  historyEvents?: readonly AgentStreamEvent[];
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isAskMode(config: AgentSessionConfig): boolean {
  const mode = (config.modeId ?? "").toLowerCase();
  const policy =
    typeof config.providerOptions?.approval_policy === "string"
      ? config.providerOptions.approval_policy.toLowerCase()
      : "";

  // Default behavior for tests: ask unless explicitly bypassed.
  if (!mode && !policy) {
    return true;
  }

  if (policy === "never") {
    return false;
  }

  if (mode.includes("bypass") || mode.includes("full")) {
    return false;
  }

  if (
    mode.includes("read-only") ||
    mode.includes("default") ||
    mode.includes("plan") ||
    mode.includes("ask")
  ) {
    return true;
  }

  // "auto" behaves like "ask" for potentially-destructive actions; callers decide per-tool.
  if (mode.includes("auto")) {
    return true;
  }

  return policy === "on-request";
}

function buildPersistence(
  provider: string,
  sessionId: string,
  metadata?: Record<string, unknown>,
): AgentPersistenceHandle {
  if (provider === "codex") {
    return { provider, sessionId, metadata: { conversationId: sessionId, ...metadata } };
  }
  return { provider, sessionId, ...(metadata ? { metadata } : {}) };
}

function buildClaudeToolCall(text: string) {
  if (text.includes("read") && text.includes("/etc/hosts")) {
    return { name: "Read", input: { path: "/etc/hosts" }, output: undefined };
  }
  if (text.includes("rm -f permission.txt")) {
    return { name: "Bash", input: { command: "rm -f permission.txt" }, output: { ok: true } };
  }
  if (text.includes("rm -f mcp-smoke.txt")) {
    return { name: "Bash", input: { command: "rm -f mcp-smoke.txt" }, output: { ok: true } };
  }
  if (text.includes("echo hello")) {
    return { name: "Bash", input: { command: "echo hello" }, output: { stdout: "hello\n" } };
  }
  if (text.includes("edit") && text.includes(".txt")) {
    return { name: "Edit", input: { file: "test.txt" }, output: { applied: true } };
  }
  return null;
}

function buildCodexToolCall(text: string) {
  if (text.includes("echo hello")) {
    return { name: "shell", input: { command: "echo hello" }, output: { stdout: "hello\n" } };
  }
  if (text.includes("read") && text.includes("/etc/hosts")) {
    return { name: "read_file", input: { path: "/etc/hosts" }, output: undefined };
  }
  if (text.includes("read") && text.includes("tool-create.txt")) {
    return { name: "read_file", input: { path: "tool-create.txt" }, output: undefined };
  }
  if (text.includes("edit") && text.includes(".txt")) {
    const output = text.includes("tool-create.txt")
      ? { applied: true, file: "tool-create.txt" }
      : { applied: true };
    return { name: "apply_patch", input: { patch: "*** Begin Patch\n*** End Patch\n" }, output };
  }
  const printfMatch =
    /printf\s+"ok"\s*>\s*([^\s`]+)/i.exec(text) ?? /printf\s+ok\s*>\s*([^\s`]+)/i.exec(text);
  if (printfMatch) {
    const fileName = printfMatch[1] ?? "permission.txt";
    return {
      name: "shell",
      input: { command: `printf "ok" > ${fileName}` },
      output: { ok: true },
    };
  }
  if (text.includes("sleep")) {
    return { name: "shell", input: { command: "sleep 30" }, output: null };
  }
  return null;
}

function buildOpenCodeToolCall(text: string) {
  if (text.includes("reason")) {
    return {
      name: "shell",
      input: { command: "echo reasoning" },
      output: { stdout: "reasoning\n" },
    };
  }
  return null;
}

function buildToolCallForPrompt(provider: string, prompt: string) {
  const text = prompt.toLowerCase();
  const createFileMatch =
    /create a file named\s+"([^"]+)"\s+with the content\s+"([^"]*)"/i.exec(prompt) ??
    /create a file named\s+"([^"]+)"\s+with the content\s+'([^']*)'/i.exec(prompt);
  if (createFileMatch) {
    const fileName = createFileMatch[1] ?? "test.txt";
    const content = createFileMatch[2] ?? "";
    if (provider === "codex") {
      return {
        name: "shell",
        input: { command: `printf "%s" "${content}" > ${fileName}` },
        output: { ok: true },
      };
    }
    return {
      name: "Bash",
      input: { command: `printf "%s" "${content}" > ${fileName}` },
      output: { ok: true },
    };
  }
  if (provider === "claude") {
    return buildClaudeToolCall(text);
  }
  if (provider === "codex") {
    return buildCodexToolCall(text);
  }
  if (provider === "opencode") {
    return buildOpenCodeToolCall(text);
  }
  return null;
}

function parseAgentStreamStressPrompt(prompt: string): {
  count: number;
  coalesced: boolean;
} | null {
  const match = /emit\s+(\d+)\s+(coalesced\s+)?agent stream updates/i.exec(prompt);
  if (!match) {
    return null;
  }
  const count = Number(match[1]);
  if (!Number.isFinite(count) || count <= 0) {
    return null;
  }
  return {
    count: Math.min(count, 5000),
    coalesced: Boolean(match[2]),
  };
}

function parseLargeAgentStreamPayloadPrompt(prompt: string): {
  bytes: number;
  kind: "diff" | "file" | "image";
} | null {
  const match =
    /emit\s+(\d+)\s+(?:byte\s+)?(?:large\s+)?(diff|file|image)\s+agent stream (?:update|payload)/i.exec(
      prompt,
    );
  if (!match) {
    return null;
  }
  const bytes = Number(match[1]);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  return {
    bytes: Math.min(bytes, 1_000_000),
    kind: match[2]?.toLowerCase() as "diff" | "file" | "image",
  };
}

function buildRepeatedPayload(bytes: number, prefix: string): string {
  const line = `${prefix} ${"x".repeat(96)}\n`;
  let output = "";
  while (output.length < bytes) {
    output += line;
  }
  return output.slice(0, bytes);
}

function buildLargeTimelineItem(input: {
  bytes: number;
  kind: "diff" | "file" | "image";
  callId: string;
  provider: AgentStreamEvent["provider"];
}): AgentStreamEvent {
  const payload = buildRepeatedPayload(input.bytes, input.kind);
  if (input.kind === "diff") {
    return {
      type: "timeline",
      provider: input.provider,
      item: {
        type: "tool_call",
        name: "apply_patch",
        callId: input.callId,
        status: "completed",
        detail: {
          type: "edit",
          filePath: "src/large-diff.ts",
          unifiedDiff: `diff --git a/src/large-diff.ts b/src/large-diff.ts\n${payload}`,
        },
        error: null,
      },
    };
  }
  if (input.kind === "file") {
    return {
      type: "timeline",
      provider: input.provider,
      item: {
        type: "tool_call",
        name: "read_file",
        callId: input.callId,
        status: "completed",
        detail: {
          type: "read",
          filePath: "src/large-file.txt",
          content: payload,
        },
        error: null,
      },
    };
  }
  return {
    type: "timeline",
    provider: input.provider,
    item: {
      type: "assistant_message",
      text: `data:image/png;base64,${payload}`,
    },
  };
}

class FakeAgentSession implements AgentSession {
  readonly capabilities: AgentCapabilityFlags;
  readonly id: string;
  private readonly providerName: string;
  private readonly config: AgentSessionConfig;
  private interruptSignal = createDeferred<void>();
  private memoryMarker: string | null = null;
  private pendingPermissions: AgentPermissionRequest[] = [];
  private permissionGate: Deferred<AgentPermissionResponse> | null = null;
  private readonly historyPath: string;
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private nextTurnOrdinal = 0;
  private activeForegroundTurnId: string | null = null;

  readonly steerActiveTurn: AgentSession["steerActiveTurn"];
  private readonly onInterrupt: (() => void) | undefined;
  private readonly beforeSetMode: ((modeId: string) => Promise<void>) | undefined;
  private readonly closeSession: (() => Promise<void>) | undefined;
  private readonly onStartTurn: TestAgentClientOptions["onStartTurn"];
  private readonly beforeTurnComplete: ((prompt: AgentPromptInput) => Promise<void>) | undefined;
  private readonly beforePermissionResolve:
    | ((requestId: string, response: AgentPermissionResponse) => Promise<void>)
    | undefined;
  private readonly onPermissionResolvedDelivered: ((requestId: string) => void) | undefined;
  private readonly availableModes: TestModesSource | undefined;
  private readonly commands: TestCommandsSource | undefined;
  private readonly onListCommands: ((context: { resumePurpose?: string }) => void) | undefined;
  private readonly resumePurpose: string | undefined;
  private readonly historyEvents: readonly AgentStreamEvent[] | undefined;

  constructor(options: FakeAgentSessionOptions) {
    this.capabilities = options.capabilities ?? {
      ...TEST_CAPABILITIES,
      supportsMcpServers: options.supportsMcpServers === true,
    };
    this.availableModes = options.availableModes;
    this.commands = options.commands;
    this.onListCommands = options.onListCommands;
    this.resumePurpose = options.resumePurpose;
    if (options.commands === "unsupported") {
      this.listCommands = undefined;
    }
    this.providerName = options.providerName;
    this.config = options.config;
    this.id = options.sessionId ?? randomUUID();
    this.memoryMarker = options.memoryMarker ?? null;
    this.steerActiveTurn = options.steerActiveTurn;
    this.onInterrupt = options.onInterrupt;
    this.beforeSetMode = options.beforeSetMode;
    this.closeSession = options.closeSession;
    this.onStartTurn = options.onStartTurn;
    this.beforeTurnComplete = options.beforeTurnComplete;
    this.beforePermissionResolve = options.beforePermissionResolve;
    this.onPermissionResolvedDelivered = options.onPermissionResolvedDelivered;
    this.historyEvents = options.historyEvents;
    this.historyPath = path.join(
      tmpdir(),
      "paseo-fake-provider-history",
      this.providerName,
      `${this.id}.jsonl`,
    );
  }

  get provider() {
    return this.providerName;
  }

  get controls(): AgentOptionControl[] {
    return [
      {
        type: "toggle",
        key: TEST_FEATURE_ID,
        label: "Test feature",
        description: "Deterministic provider feature used by MCP integration tests.",
      },
    ];
  }

  private async appendHistoryEvent(event: AgentStreamEvent): Promise<void> {
    const folder = path.dirname(this.historyPath);
    await mkdir(folder, { recursive: true });
    await appendFile(this.historyPath, JSON.stringify(event) + "\n", "utf8");
  }

  private parseSlashCommandInput(text: string): { commandName: string; args?: string } | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith("/") || trimmed.length <= 1) {
      return null;
    }
    const withoutPrefix = trimmed.slice(1);
    const firstWhitespaceIdx = withoutPrefix.search(/\s/);
    const commandName =
      firstWhitespaceIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, firstWhitespaceIdx);
    if (!commandName || commandName.includes("/")) {
      return null;
    }
    const rawArgs =
      firstWhitespaceIdx === -1 ? "" : withoutPrefix.slice(firstWhitespaceIdx + 1).trim();
    return rawArgs ? { commandName, args: rawArgs } : { commandName };
  }

  private async resolveSlashCommandInput(
    prompt: AgentPromptInput,
  ): Promise<{ commandName: string; args?: string } | null> {
    if (
      (this.providerName !== "codex" && this.providerName !== "opencode") ||
      typeof prompt !== "string"
    ) {
      return null;
    }
    const parsed = this.parseSlashCommandInput(prompt);
    if (!parsed) {
      return null;
    }
    const commands = this.listCommands ? await this.listCommands() : [];
    return commands.some((command) => command.name === parsed.commandName) ? parsed : null;
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    const slashCommand = await this.resolveSlashCommandInput(prompt);
    if (slashCommand) {
      const result = await this.runSlashCommand(slashCommand.commandName, slashCommand.args);
      return {
        sessionId: this.id,
        finalText: result.text,
        timeline: result.timeline,
        usage: result.usage,
      };
    }
    const timeline: AgentRunResult["timeline"] = [];
    const textPrompt = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
    const resultText = this.buildAssistantText(textPrompt);
    timeline.push({ type: "assistant_message", text: resultText });
    const usage: AgentUsage | undefined = options ? { inputTokens: 1, outputTokens: 1 } : undefined;
    return { sessionId: this.id, finalText: resultText, timeline, usage };
  }

  async startTurn(prompt: AgentPromptInput): Promise<{ turnId: string }> {
    if (this.activeForegroundTurnId) {
      throw new Error("A foreground turn is already active");
    }

    const turnId = `fake-turn-${this.nextTurnOrdinal++}`;
    // A hook that throws stands for a provider refusing the turn, which leaves none active.
    this.onStartTurn?.(prompt, this.config);
    this.activeForegroundTurnId = turnId;

    void this.emitTurnEvents(prompt);

    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  private notifySubscribers(event: AgentStreamEvent): void {
    const turnId = this.activeForegroundTurnId;
    const tagged = turnId ? { ...event, turnId } : event;
    for (const callback of this.subscribers) {
      try {
        callback(tagged);
      } catch {
        // Error isolation
      }
    }
  }

  private async emitSlashCommandTurn(slashCommand: {
    commandName: string;
    args?: string;
  }): Promise<void> {
    const threadStarted: AgentStreamEvent = {
      type: "thread_started",
      provider: this.providerName,
      sessionId: this.id,
    };
    await this.appendHistoryEvent(threadStarted);
    this.notifySubscribers(threadStarted);

    const turnStarted: AgentStreamEvent = {
      type: "turn_started",
      provider: this.providerName,
    };
    await this.appendHistoryEvent(turnStarted);
    this.notifySubscribers(turnStarted);

    const result = await this.runSlashCommand(slashCommand.commandName, slashCommand.args);
    for (const item of result.timeline) {
      const timelineEvent: AgentStreamEvent = {
        type: "timeline",
        provider: this.providerName,
        item,
      };
      await this.appendHistoryEvent(timelineEvent);
      this.notifySubscribers(timelineEvent);
    }

    const completed: AgentStreamEvent = {
      type: "turn_completed",
      provider: this.providerName,
      usage: result.usage ?? { inputTokens: 1, outputTokens: 1 },
    };
    await this.appendHistoryEvent(completed);
    this.notifySubscribers(completed);
  }

  private async emitEvent(event: AgentStreamEvent): Promise<void> {
    await this.appendHistoryEvent(event);
    this.notifySubscribers(event);
  }

  /**
   * A background Task that outlives the turn's reply: the Task starts, the assistant replies,
   * then the Task completes.
   */
  private async emitBackgroundWorkTurn(): Promise<void> {
    const callId = randomUUID();
    const task = (status: "running" | "completed", log: string): AgentStreamEvent => ({
      type: "timeline",
      provider: this.providerName,
      item: {
        type: "tool_call",
        name: "Task",
        callId,
        status,
        error: null,
        detail: {
          type: "sub_agent",
          subAgentType: "Explore",
          description: "Audit the migrations",
          log,
        },
      },
    });
    await this.emitEvent(task("running", ""));
    await this.emitEvent({
      type: "timeline",
      provider: this.providerName,
      item: { type: "assistant_message", text: "Audit started.", messageId: randomUUID() },
    });
    await this.emitEvent(task("completed", "Found 2 unsafe migrations."));
    await this.emitEvent({
      type: "turn_completed",
      provider: this.providerName,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
  }

  private async emitStressTurn(stress: { count: number; coalesced: boolean }): Promise<void> {
    for (let index = 0; index < stress.count; index += 1) {
      const stressUpdate: AgentStreamEvent = {
        type: "timeline",
        provider: this.providerName,
        item: stress.coalesced
          ? {
              type: "assistant_message",
              text: `stress-update-${index}`,
            }
          : {
              type: "todo",
              items: [{ text: `stress-update-${index}`, completed: index % 2 === 0 }],
            },
      };
      await this.appendHistoryEvent(stressUpdate);
      this.notifySubscribers(stressUpdate);
      await new Promise((resolve) => setImmediate(resolve));
    }

    const completed: AgentStreamEvent = {
      type: "turn_completed",
      provider: this.providerName,
      usage: { inputTokens: 1, outputTokens: stress.count },
    };
    await this.appendHistoryEvent(completed);
    this.notifySubscribers(completed);
  }

  private async emitLargePayloadTurn(
    largePayload: ReturnType<typeof parseLargeAgentStreamPayloadPrompt> & object,
  ): Promise<void> {
    const largeUpdate = buildLargeTimelineItem({
      ...largePayload,
      callId: randomUUID(),
      provider: this.providerName,
    });
    await this.appendHistoryEvent(largeUpdate);
    this.notifySubscribers(largeUpdate);

    const completed: AgentStreamEvent = {
      type: "turn_completed",
      provider: this.providerName,
      usage: { inputTokens: 1, outputTokens: largePayload.bytes },
    };
    await this.appendHistoryEvent(completed);
    this.notifySubscribers(completed);
  }

  private async resolveToolPermission(tool: {
    name: string;
    input?: Record<string, unknown>;
  }): Promise<{ denied: boolean; interrupted: boolean }> {
    const request: AgentPermissionRequest = {
      id: randomUUID(),
      provider: this.providerName,
      name: tool.name,
      kind: "tool",
      title: "Permission required",
      description: "Test permission request",
      input: tool.input ?? {},
    };
    this.pendingPermissions = [request];
    this.permissionGate = createDeferred<AgentPermissionResponse>();
    const permissionRequested: AgentStreamEvent = {
      type: "permission_requested",
      provider: this.providerName,
      request,
    };
    await this.appendHistoryEvent(permissionRequested);
    this.notifySubscribers(permissionRequested);

    const response = await Promise.race([
      this.permissionGate.promise,
      this.interruptSignal.promise.then(
        () =>
          ({
            behavior: "deny",
            interrupt: true,
            message: "Interrupted",
          }) satisfies AgentPermissionResponse,
      ),
    ]);
    this.pendingPermissions = [];
    this.permissionGate = null;
    const permissionResolved: AgentStreamEvent = {
      type: "permission_resolved",
      provider: this.providerName,
      requestId: request.id,
      resolution: response,
    };
    await this.appendHistoryEvent(permissionResolved);
    this.notifySubscribers(permissionResolved);
    this.onPermissionResolvedDelivered?.(request.id);

    return {
      denied: response.behavior === "deny",
      interrupted: response.behavior === "deny" && response.interrupt === true,
    };
  }

  private async emitCanceledTurn(reason: string): Promise<void> {
    const canceled: AgentStreamEvent = {
      type: "turn_canceled",
      provider: this.providerName,
      reason,
    };
    await this.appendHistoryEvent(canceled);
    this.notifySubscribers(canceled);
  }

  private async emitDeniedToolTurn(interrupted: boolean): Promise<void> {
    if (interrupted) {
      return this.emitCanceledTurn("permission denied");
    }

    const deniedCompleted: AgentStreamEvent = {
      type: "turn_completed",
      provider: this.providerName,
      usage: { inputTokens: 1, outputTokens: 0 },
    };
    await this.appendHistoryEvent(deniedCompleted);
    this.notifySubscribers(deniedCompleted);
  }

  private resolveReadToolOutput(tool: {
    name: string;
    input?: Record<string, unknown>;
    output?: unknown;
  }): unknown {
    if (tool.output) {
      return tool.output;
    }
    if (tool.name !== "Read" && tool.name !== "read_file") {
      return undefined;
    }
    const pathInput = typeof tool.input?.path === "string" ? tool.input.path : "/etc/hosts";
    const resolvedPath = path.isAbsolute(pathInput)
      ? pathInput
      : path.join(this.config.cwd ?? process.cwd(), pathInput);
    try {
      const content = readFileSync(resolvedPath, "utf8");
      return { path: pathInput, content };
    } catch {
      return { path: pathInput, content: "" };
    }
  }

  private async emitToolCallTurn(
    tool: NonNullable<ReturnType<typeof buildToolCallForPrompt>>,
    textPrompt: string,
  ): Promise<boolean> {
    const needsPermission = this.needsPermissionForTool(tool.name, tool.input ?? {});
    const callId = randomUUID();
    const toolRunning: AgentStreamEvent = {
      type: "timeline",
      provider: this.providerName,
      item: {
        type: "tool_call",
        name: tool.name,
        callId,
        status: "running",
        detail: {
          type: "unknown",
          input: tool.input ?? null,
          output: null,
        },
        error: null,
      },
    };
    await this.appendHistoryEvent(toolRunning);
    this.notifySubscribers(toolRunning);

    if (needsPermission) {
      const permission = await this.resolveToolPermission(tool);
      if (permission.denied) {
        await this.emitDeniedToolTurn(permission.interrupted);
        return true;
      }
    }

    await this.applyToolSideEffects(tool.name, tool.input ?? {}, textPrompt);

    const toolOutput = this.resolveReadToolOutput(tool);
    const toolCompleted: AgentStreamEvent = {
      type: "timeline",
      provider: this.providerName,
      item: {
        type: "tool_call",
        name: tool.name,
        callId,
        status: "completed",
        detail: {
          type: "unknown",
          input: tool.input ?? null,
          output: toolOutput ?? { ok: true },
        },
        error: null,
      },
    };
    await this.appendHistoryEvent(toolCompleted);
    this.notifySubscribers(toolCompleted);
    return false;
  }

  private async emitTurnEvents(prompt: AgentPromptInput): Promise<void> {
    this.interruptSignal = createDeferred<void>();
    const slashCommand = await this.resolveSlashCommandInput(prompt);
    const textPrompt = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
    try {
      if (slashCommand) {
        await this.emitSlashCommandTurn(slashCommand);
        return;
      }

      const markerMatch = /remember (?:this )?(?:marker|string|project name)[^"]*"([^"]+)"/i.exec(
        textPrompt,
      );
      if (markerMatch) {
        this.memoryMarker = markerMatch[1] ?? null;
      }

      const threadStarted: AgentStreamEvent = {
        type: "thread_started",
        provider: this.providerName,
        sessionId: this.id,
      };
      await this.appendHistoryEvent(threadStarted);
      this.notifySubscribers(threadStarted);

      const turnStarted: AgentStreamEvent = {
        type: "turn_started",
        provider: this.providerName,
      };
      await this.appendHistoryEvent(turnStarted);
      this.notifySubscribers(turnStarted);

      if (textPrompt === "Emit a provider child") {
        const child: AgentStreamEvent = {
          type: "provider_subagent",
          provider: this.providerName,
          event: { type: "upsert", id: "fixture-child", title: "Fixture child", status: "running" },
        };
        await this.appendHistoryEvent(child);
        this.notifySubscribers(child);
      }

      if (textPrompt === "Start background work") {
        await this.emitBackgroundWorkTurn();
        return;
      }

      if (textPrompt.toLowerCase().includes("wait until interrupted")) {
        await this.interruptSignal.promise;
        await this.emitCanceledTurn("interrupted");
        return;
      }

      if (textPrompt.toLowerCase().includes("emit a turn failure")) {
        const failed: AgentStreamEvent = {
          type: "turn_failed",
          provider: this.providerName,
          error: "Requested fake provider failure",
        };
        await this.appendHistoryEvent(failed);
        this.notifySubscribers(failed);
        return;
      }

      const stress = parseAgentStreamStressPrompt(textPrompt);
      if (stress !== null) {
        await this.emitStressTurn(stress);
        return;
      }

      const largePayload = parseLargeAgentStreamPayloadPrompt(textPrompt);
      if (largePayload !== null) {
        await this.emitLargePayloadTurn(largePayload);
        return;
      }

      const tool = buildToolCallForPrompt(this.providerName, textPrompt);
      if (tool) {
        const returnedEarly = await this.emitToolCallTurn(tool, textPrompt);
        if (returnedEarly) {
          return;
        }
      }

      if (textPrompt !== "Run echo hello without replying") {
        const assistantText = this.buildAssistantText(textPrompt);
        const assistantChunkA: AgentStreamEvent = {
          type: "timeline",
          provider: this.providerName,
          item: { type: "assistant_message", text: assistantText.slice(0, 6) },
        };
        await this.appendHistoryEvent(assistantChunkA);
        this.notifySubscribers(assistantChunkA);

        const assistantChunkBText = assistantText.slice(6);
        if (assistantChunkBText.length > 0) {
          const assistantChunkB: AgentStreamEvent = {
            type: "timeline",
            provider: this.providerName,
            item: { type: "assistant_message", text: assistantChunkBText },
          };
          await this.appendHistoryEvent(assistantChunkB);
          this.notifySubscribers(assistantChunkB);
        }
      }

      await this.beforeTurnComplete?.(prompt);
      const completed: AgentStreamEvent = {
        type: "turn_completed",
        provider: this.providerName,
        usage: { inputTokens: 1, outputTokens: 1 },
      };
      await this.appendHistoryEvent(completed);
      this.notifySubscribers(completed);
    } finally {
      this.activeForegroundTurnId = null;
    }
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    if (this.historyEvents) {
      yield* this.historyEvents;
      return;
    }
    let contents: string;
    try {
      contents = await readFile(this.historyPath, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return;
      }
      throw error;
    }

    for (const line of contents.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      yield JSON.parse(trimmed) as AgentStreamEvent;
    }
  }

  async getRuntimeInfo() {
    return {
      provider: this.providerName,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  emit(event: AgentStreamEvent): void {
    this.notifySubscribers(event);
  }

  async getAvailableModes(): Promise<AgentMode[]> {
    if (typeof this.availableModes === "function") {
      return this.availableModes({ resumePurpose: this.resumePurpose });
    }
    return this.availableModes ?? TEST_MODES;
  }

  async getCurrentMode(): Promise<string | null> {
    return this.config.modeId ?? null;
  }

  async setMode(modeId: string): Promise<void> {
    await this.beforeSetMode?.(modeId);
    this.config.modeId = modeId;
  }

  async applyOptions(options: ProviderOptions): Promise<void> {
    this.config.providerOptions = { ...this.config.providerOptions, ...options };
  }

  getPendingPermissions(): AgentPermissionRequest[] {
    return this.pendingPermissions;
  }

  async respondToPermission(requestId: string, response: AgentPermissionResponse): Promise<void> {
    if (!this.permissionGate) {
      return;
    }
    this.permissionGate.resolve(response);
    this.permissionGate = null;
    await this.beforePermissionResolve?.(requestId, response);
  }

  describePersistence(): AgentPersistenceHandle | null {
    const metadata = {
      ...(this.memoryMarker ? { marker: this.memoryMarker } : {}),
      ...(this.config.mcpServers ? { mcpServers: this.config.mcpServers } : {}),
    };
    return buildPersistence(
      this.providerName,
      this.id,
      Object.keys(metadata).length > 0 ? metadata : undefined,
    );
  }

  async interrupt(): Promise<void> {
    this.onInterrupt?.();
    this.interruptSignal.resolve();
  }

  async close(): Promise<void> {
    await this.closeSession?.();
  }

  /** Rewind support, unused unless the client's capabilities enable it. */
  readonly recordedRewinds: Array<{ mode: "conversation" | "files" | "both"; messageId: string }> =
    [];

  async revertConversation(input: { messageId: string }): Promise<ConversationRewindResult> {
    this.recordedRewinds.push({ mode: "conversation", messageId: input.messageId });
    return { kind: "at_target" };
  }

  async revertFiles(input: { messageId: string }): Promise<void> {
    this.recordedRewinds.push({ mode: "files", messageId: input.messageId });
  }

  async revertBoth(input: { messageId: string }): Promise<ConversationRewindResult> {
    this.recordedRewinds.push({ mode: "both", messageId: input.messageId });
    return { kind: "at_target" };
  }

  listCommands?: () => Promise<AgentSlashCommand[]> = async () => {
    this.onListCommands?.({ resumePurpose: this.resumePurpose });
    if (typeof this.commands === "function") {
      return this.commands({ resumePurpose: this.resumePurpose });
    }
    if (Array.isArray(this.commands)) {
      return this.commands;
    }
    if (this.providerName === "codex") {
      const codexHome = process.env.CODEX_HOME ?? path.join(process.env.HOME ?? "/tmp", ".codex");

      const commands: AgentSlashCommand[] = [];

      const promptsDir = path.join(codexHome, "prompts");
      try {
        for (const entry of readdirSync(promptsDir, { withFileTypes: true })) {
          if (!entry.isFile()) continue;
          if (!entry.name.endsWith(".md")) continue;
          const name = entry.name.slice(0, -".md".length);
          commands.push({
            name: `prompts:${name}`,
            description: "Prompt command",
            argumentHint: "",
          });
        }
      } catch {
        // ignore missing dirs
      }

      const skillsDir = path.join(codexHome, "skills");
      try {
        for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          commands.push({
            name: entry.name,
            description: "Skill command",
            argumentHint: "",
          });
        }
      } catch {
        // ignore
      }

      return commands;
    }

    // Keep deterministic defaults for non-codex providers.
    if (this.providerName === "claude") {
      return [
        { name: "help", description: "Help", argumentHint: "" },
        { name: "context", description: "Context", argumentHint: "" },
        {
          name: "rewind",
          description: "Rewind tracked files to a previous user message",
          argumentHint: "[user_message_uuid]",
        },
      ];
    }

    return [
      { name: "help", description: "Help", argumentHint: "" },
      { name: "context", description: "Context", argumentHint: "" },
    ];
  };

  private async runSlashCommand(
    commandName: string,
    args?: string,
  ): Promise<{
    text: string;
    timeline: AgentRunResult["timeline"];
    usage: AgentUsage;
  }> {
    const fullName = commandName.trim();
    if (this.providerName === "codex" && fullName.startsWith("prompts:")) {
      const promptId = fullName.slice("prompts:".length);
      return {
        text: `PASEO_OK ${args ?? ""}`.trim(),
        timeline: [{ type: "assistant_message", text: `PASEO_OK ${promptId}` }],
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    }

    return {
      text: "PASEO_SKILL_OK",
      timeline: [{ type: "assistant_message", text: "PASEO_SKILL_OK" }],
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }

  private buildAssistantText(prompt: string): string {
    const lower = prompt.toLowerCase();

    // Special-case for tests that ask the agent to run pwd but use a placeholder in the
    // "respond with exactly" instruction.
    if (lower.includes("run `pwd`") && lower.includes("respond with exactly: cwd:")) {
      const cwd = this.config.cwd ?? process.cwd();
      return `CWD: ${cwd}`;
    }

    const respondExactlyMatch =
      /respond with exactly:\s*([^\n\r]+)\s*$/i.exec(prompt) ??
      /respond with exactly:\s*([^\n\r]+)/i.exec(prompt);
    if (respondExactlyMatch) {
      return (respondExactlyMatch[1] ?? "").trim();
    }
    if (lower.includes("state saved")) return "state saved";
    if (lower.includes("timeline test")) return "timeline test";
    if (lower.includes("quick brown fox") && lower.includes("lazy dog")) {
      return "The quick brown fox jumps over the lazy dog. Then the fox ran away.";
    }
    if (lower.includes("what did i ask you to say earlier"))
      return "You asked me to say state saved.";
    if (lower.includes("say 'timeline test'")) return "timeline test";
    if (lower.includes("say 'state saved'")) return "state saved";
    if (lower.includes("return schema-valid json") || lower.includes("schema-valid json")) {
      return JSON.stringify({ ok: true });
    }
    if (lower.includes("what was the marker") || lower.includes("what was the project name")) {
      return this.memoryMarker ?? "unknown";
    }
    if (lower.includes("stop")) return "Stopped.";
    return "Hello world";
  }

  private async applyReadToolSideEffect(toolInput: Record<string, unknown>): Promise<void> {
    const p = typeof toolInput.path === "string" ? toolInput.path : "/etc/hosts";
    try {
      readFileSync(p, "utf8");
    } catch {
      // ignore - tests only assert tool call presence
    }
  }

  private async applyBashRemovalSideEffect(fileName: string): Promise<void> {
    const dest = path.join(this.config.cwd ?? process.cwd(), fileName);
    try {
      rmSync(dest, { force: true });
    } catch {
      // ignore
    }
  }

  private async applyBashSleepSideEffect(): Promise<"completed" | "interrupted"> {
    const interrupt = this.interruptSignal.promise.then(() => "interrupted" as const);
    const completed = new Promise<"completed">((resolve) =>
      setTimeout(() => resolve("completed"), 250),
    );
    return await Promise.race([interrupt, completed]);
  }

  private async applyBashAbortableWriteSideEffect(fileName: string): Promise<void> {
    const dest = path.join(this.config.cwd ?? process.cwd(), fileName);
    let interrupted = false;
    const interrupt = this.interruptSignal.promise.then(() => {
      interrupted = true;
      return;
    });
    await Promise.race([interrupt, new Promise((r) => setTimeout(r, 500))]);
    if (!interrupted) {
      writeFileSync(dest, "ok");
    }
  }

  private applyBashPrintfRedirectSideEffect(command: string, lower: string): void {
    if (!(lower.includes("printf") && lower.includes(">") && lower.includes(".txt"))) {
      return;
    }
    const destMatch = />\s*([^\s`]+)\s*$/i.exec(command) ?? />\s*([^\s`]+)/i.exec(lower);
    const fileName = destMatch?.[1];
    if (!fileName) {
      return;
    }
    const dest = path.join(this.config.cwd ?? process.cwd(), fileName);
    writeFileSync(dest, "ok");
  }

  private async applyBashSpecialCommandSideEffect(
    lower: string,
    command: string,
  ): Promise<"handled" | "not-handled"> {
    if (lower.includes("rm -f permission.txt") || command.includes("rm -f permission.txt")) {
      await this.applyBashRemovalSideEffect("permission.txt");
      return "handled";
    }
    if (lower.includes("rm -f mcp-smoke.txt") || command.includes("rm -f mcp-smoke.txt")) {
      await this.applyBashRemovalSideEffect("mcp-smoke.txt");
      return "handled";
    }
    if (lower.includes("printf") && lower.includes("permission.txt")) {
      const dest = path.join(this.config.cwd ?? process.cwd(), "permission.txt");
      writeFileSync(dest, "ok");
      return "handled";
    }
    return "not-handled";
  }

  private async applyBashSideEffect(
    toolInput: Record<string, unknown>,
    prompt: string,
    createFileMatch: RegExpExecArray | null,
  ): Promise<void> {
    const lower = prompt.toLowerCase();
    const command = typeof toolInput.command === "string" ? toolInput.command : "";

    if (createFileMatch) {
      const fileName = createFileMatch[1] ?? "test.txt";
      const content = createFileMatch[2] ?? "";
      const dest = path.join(this.config.cwd ?? process.cwd(), fileName);
      writeFileSync(dest, content);
      return;
    }

    const special = await this.applyBashSpecialCommandSideEffect(lower, command);
    if (special === "handled") {
      return;
    }

    if (command.includes("sleep")) {
      const outcome = await this.applyBashSleepSideEffect();
      if (outcome === "interrupted") {
        return;
      }
    }

    if (lower.includes("abort-test-file.txt")) {
      await this.applyBashAbortableWriteSideEffect("abort-test-file.txt");
      return;
    }

    this.applyBashPrintfRedirectSideEffect(command, lower);
  }

  private async applyEditSideEffect(prompt: string): Promise<void> {
    const lowerPrompt = prompt.toLowerCase();
    const match = /edit the file\s+([^\s]+)\s+and change/i.exec(prompt);
    const filePath =
      match?.[1] ?? (lowerPrompt.includes("tool-create.txt") ? "tool-create.txt" : null);
    if (!filePath) {
      return;
    }
    try {
      const resolved = path.isAbsolute(filePath)
        ? filePath
        : path.join(this.config.cwd ?? process.cwd(), filePath);
      const before = readFileSync(resolved, "utf8");
      let after = before.replace(/hello/g, "goodbye");
      if (lowerPrompt.includes("alpha") && lowerPrompt.includes("beta")) {
        after = after.replace(/alpha/g, "beta");
      }
      writeFileSync(resolved, after);
    } catch {
      // ignore
    }
  }

  private async applyToolSideEffects(
    toolName: string,
    toolInput: Record<string, unknown>,
    prompt: string,
  ): Promise<void> {
    const createFileMatch =
      /create a file named\s+"([^"]+)"\s+with the content\s+"([^"]*)"/i.exec(prompt) ??
      /create a file named\s+"([^"]+)"\s+with the content\s+'([^']*)'/i.exec(prompt);

    if (toolName === "Read" || toolName === "read_file") {
      await this.applyReadToolSideEffect(toolInput);
      return;
    }

    if (toolName === "Bash" || toolName === "shell") {
      await this.applyBashSideEffect(toolInput, prompt, createFileMatch);
      return;
    }

    if (toolName === "Edit" || toolName === "apply_patch") {
      await this.applyEditSideEffect(prompt);
    }
  }

  private needsPermissionForTool(toolName: string, toolInput: Record<string, unknown>): boolean {
    const mode = (this.config.modeId ?? "").toLowerCase();
    const policy =
      typeof this.config.providerOptions?.approval_policy === "string"
        ? this.config.providerOptions.approval_policy.toLowerCase()
        : "";

    if (policy === "never" || mode.includes("bypass") || mode.includes("full")) {
      return false;
    }

    if (isLikelyExternalToolName(toolName)) {
      return true;
    }

    // In "auto" we only require permission for writes/edits; simple commands like sleep are allowed.
    if (mode.includes("auto")) {
      if (toolName === "Edit" || toolName === "apply_patch") {
        return true;
      }
      if (toolName === "Bash" || toolName === "shell") {
        const cmd = typeof toolInput.command === "string" ? toolInput.command : "";
        const writes =
          cmd.includes(">") || cmd.includes("rm ") || cmd.includes("mv ") || cmd.includes("cp ");
        return writes;
      }
      return false;
    }

    // Default/read-only/etc: ask for everything.
    return isAskMode(this.config);
  }
}

class FakeAgentClient implements AgentClient {
  get archiveNativeSession() {
    return this.options.archiveNativeSession;
  }
  readonly capabilities: AgentCapabilityFlags;
  readonly supportsLaunchWrap?: boolean;

  constructor(
    public readonly provider: string,
    private readonly options: TestAgentClientOptions,
  ) {
    this.capabilities = {
      ...TEST_CAPABILITIES,
      supportsMcpServers: options.supportsMcpServers === true,
      ...options.capabilities,
    };
    this.supportsLaunchWrap = options.supportsLaunchWrap;
  }

  private createTrackedSession(params: {
    config: AgentSessionConfig;
    sessionId?: string;
    memoryMarker?: string | null;
    resumePurpose?: string;
  }): FakeAgentSession {
    const session = new FakeAgentSession({
      providerName: this.provider,
      config: params.config,
      capabilities: this.capabilities,
      availableModes: this.options.availableModes,
      commands: this.options.commands,
      onListCommands: this.options.onListCommands,
      resumePurpose: params.resumePurpose,
      supportsMcpServers: this.options.supportsMcpServers,
      sessionId: params.sessionId,
      memoryMarker: params.memoryMarker,
      closeSession: this.options.closeSession,
      onStartTurn: this.options.onStartTurn,
      beforeTurnComplete: this.options.beforeTurnComplete,
      beforePermissionResolve: this.options.beforePermissionResolve,
      onPermissionResolvedDelivered: this.options.onPermissionResolvedDelivered,
      steerActiveTurn: this.options.steerActiveTurn,
      onInterrupt: this.options.onInterrupt,
      beforeSetMode: this.options.beforeSetMode,
      historyEvents: this.options.historyEvents,
    });
    this.options.onSession?.(session);
    return session;
  }

  async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    this.options.onLaunch?.({ provider: this.provider, config, context: launchContext });
    await this.options.beforeCreateSession?.(config);
    return this.createTrackedSession({
      config: { ...config },
      sessionId: this.options.sessionId,
    });
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
    launchContext?: AgentLaunchContext,
    resumeOptions?: { purpose?: string },
  ): Promise<AgentSession> {
    await this.options.beforeResumeSession?.(handle);
    const cfg: AgentSessionConfig = {
      provider: this.provider,
      cwd: overrides?.cwd ?? process.cwd(),
      ...overrides,
    };
    this.options.onLaunch?.({ provider: this.provider, config: cfg, context: launchContext });
    const marker =
      (handle.metadata as Record<string, unknown> | undefined)?.marker ??
      (handle.metadata as Record<string, unknown> | undefined)?.conversationId ??
      null;
    return this.createTrackedSession({
      config: cfg,
      sessionId: handle.sessionId,
      memoryMarker: typeof marker === "string" ? marker : null,
      resumePurpose: resumeOptions?.purpose,
    });
  }

  async fetchCatalog(
    _options: FetchCatalogOptions,
  ): Promise<{ models: AgentModelDefinition[]; modes: AgentMode[] }> {
    // Every provider lists two models that each list thinking options, so the live model and
    // thinking switches have listed values to switch between.
    const listed = TEST_MODELS[this.provider] ?? TEST_MODELS.opencode;
    return {
      models: listed.map((model, index) => ({
        provider: this.provider,
        id: model.id,
        label: model.label,
        isDefault: index === 0,
        thinkingOptions: TEST_THINKING_OPTIONS,
        defaultThinkingOptionId: "low",
      })),
      modes: TEST_MODES,
    };
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }
}

export function createTestAgentClients(
  options: TestAgentClientOptions = {},
): Record<string, AgentClient> {
  return {
    claude: new FakeAgentClient("claude", options),
    codex: new FakeAgentClient("codex", options),
    opencode: new FakeAgentClient("opencode", options),
  };
}

export function createTestAgentClient(
  provider: string,
  options: TestAgentClientOptions = {},
): AgentClient {
  return new FakeAgentClient(provider, options);
}
