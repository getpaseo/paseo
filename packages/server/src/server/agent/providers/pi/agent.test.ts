import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import type { AgentSession, AgentSessionConfig, AgentStreamEvent } from "../../agent-sdk-types.js";
import { envelopeMessage } from "../../agent-messages/envelope.js";
import { createImagePathsAttachment } from "../../prompt-attachments.js";
import { PiProviderOptionsSchema, PiRpcAgentClient, PiRpcAgentSession } from "./agent.js";
import { PiCliRuntime } from "./cli-runtime.js";
import { FakePi } from "./test-utils/fake-pi.js";
import { createPiExtensionHost } from "./extensions/index.js";
import { PiExtensionHost } from "./extensions/host.js";
import type { PiModel, PiThinkingLevel } from "./rpc-types.js";
import type { PiUsagePollScheduler } from "./usage-poller.js";
import { isolatePaseoHome } from "../../../../test-utils/isolated-paseo-home.js";

isolatePaseoHome();

// A run Pi starts by itself carries the id the session assigns to it.
const AUTONOMOUS_TURN_ID = expect.stringMatching(/^autonomous-/);

const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";

const RESTRICTED_THINKING_MODEL: PiModel = {
  provider: "kimi-coding",
  id: "kimi-k3",
  name: "Kimi K3",
  reasoning: true,
  thinkingLevelMap: {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: "max",
  },
};

interface PiThinkingCatalogCase {
  name: string;
  model: PiModel;
  optionIds: PiThinkingLevel[] | undefined;
  defaultThinkingOptionId: PiThinkingLevel | undefined;
}

test("Pi RPC timeout defaults to 60 seconds and accepts an override", () => {
  expect(PiProviderOptionsSchema.parse({}).rpcTimeoutMs).toBe(60_000);
  expect(PiProviderOptionsSchema.parse({ rpcTimeoutMs: 90_000 }).rpcTimeoutMs).toBe(90_000);
});

function createClient(
  pi = new FakePi(),
  usagePollScheduler?: PiUsagePollScheduler,
): PiRpcAgentClient {
  return new PiRpcAgentClient({
    logger: pino({ level: "silent" }),
    runtime: pi,
    ...(usagePollScheduler ? { usagePollScheduler } : {}),
  });
}

function rewindCapabilities(capabilities: PiRpcAgentSession["capabilities"]) {
  return {
    supportsRewindConversation: capabilities.supportsRewindConversation,
    supportsRewindFiles: capabilities.supportsRewindFiles,
    supportsRewindBoth: capabilities.supportsRewindBoth,
  };
}

function createConfig(overrides: Partial<AgentSessionConfig> = {}): AgentSessionConfig {
  return {
    provider: "pi",
    cwd: "/tmp/paseo-pi-rpc-test",
    ...overrides,
  };
}

class ManualUsagePollScheduler implements PiUsagePollScheduler {
  private readonly polls: Array<{ active: boolean; callback: () => void }> = [];

  schedulePoll(callback: () => void): () => void {
    const poll = { active: true, callback };
    this.polls.push(poll);
    return () => {
      poll.active = false;
    };
  }

  poll(): void {
    const poll = this.polls.shift();
    if (!poll) throw new Error("Pi has not scheduled a context usage poll");
    if (poll.active) poll.callback();
  }

  activePollCount(): number {
    return this.polls.filter((poll) => poll.active).length;
  }
}

function readUtf8File(pathname: string): string {
  const fd = openSync(pathname, "r");
  try {
    const buffer = Buffer.alloc(fstatSync(fd).size);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

type PaseoExtensionListener = (event: unknown, context?: unknown) => unknown;

interface PiSessionEntry {
  type: "message";
  id: string;
  parentId: string | null;
  message: { role: string; content: unknown };
}

function piUserEntry(input: { id: string; parentId: string | null; text: string }): PiSessionEntry {
  return {
    type: "message",
    id: input.id,
    parentId: input.parentId,
    message: { role: "user", content: input.text },
  };
}

function piAssistantEntry(id: string, parentId: string): PiSessionEntry {
  return { type: "message", id, parentId, message: { role: "assistant", content: [] } };
}

function parseEntryCapture(notification: string): unknown {
  const prefix = "PASEO_ENTRY_CAPTURE ";
  expect(notification.startsWith(prefix)).toBe(true);
  return JSON.parse(notification.slice(prefix.length));
}

async function loadPaseoExtensionListeners(
  extensionPath: string,
  registerMcpServer: ((name: string, config: unknown) => void) | null = () => undefined,
): Promise<{
  listeners: Map<string, PaseoExtensionListener>;
  commands: string[];
}> {
  const listeners = new Map<string, PaseoExtensionListener>();
  const commands: string[] = [];
  const extension = (await import(pathToFileURL(extensionPath).href)) as {
    default: (piApi: {
      on: (event: string, listener: PaseoExtensionListener) => void;
      events: { on: () => void };
      registerCommand: (name: string) => void;
      registerMcpServer?: (name: string, config: unknown) => void;
    }) => void;
  };
  extension.default({
    on: (event, listener) => listeners.set(event, listener),
    events: { on: () => undefined },
    registerCommand: (name) => commands.push(name),
    ...(registerMcpServer ? { registerMcpServer } : {}),
  });
  return { listeners, commands };
}

async function readRegisteredMcpServers(extensionPath: string): Promise<Record<string, unknown>> {
  const servers: Record<string, unknown> = {};
  await loadPaseoExtensionListeners(extensionPath, (name, config) => {
    servers[name] = config;
  });
  return servers;
}

// Pi 1.2+ passes the structured prompt inputs and diffs `sections` after the handlers run, so an
// extension that edits `sections` composes with the sections later extensions write. Returning
// `systemPrompt` instead makes Pi replace the whole prompt for the run and drop those sections.
async function runPaseoExtensionBeforeAgentStart(
  extensionPath: string,
  systemPrompt: string,
): Promise<{ forcedSystemPrompt: string | undefined; sections: Record<string, string> }> {
  const { listeners } = await loadPaseoExtensionListeners(extensionPath);
  const sections: Record<string, string> = { cwd: "<cwd>\n/workspace\n</cwd>" };
  const result = await listeners.get("before_agent_start")?.({
    systemPrompt,
    systemPromptOptions: { sections },
  });
  return {
    forcedSystemPrompt: (result as { systemPrompt?: string } | undefined)?.systemPrompt,
    sections,
  };
}

// Pi releases before `systemPromptOptions` only accept the whole prompt back.
async function applyPaseoExtensionSystemPromptToLegacyPi(
  extensionPath: string,
  systemPrompt: string,
): Promise<string | undefined> {
  const { listeners } = await loadPaseoExtensionListeners(extensionPath);
  const result = await listeners.get("before_agent_start")?.({ systemPrompt });
  return (result as { systemPrompt?: string } | undefined)?.systemPrompt;
}

async function flushTurnScheduling(): Promise<void> {
  await waitForImmediate();
}

async function createSession(
  pi = new FakePi(),
  usagePollScheduler?: PiUsagePollScheduler,
): Promise<{
  pi: FakePi;
  session: PiRpcAgentSession;
  events: SessionEvents;
}> {
  const client = createClient(pi, usagePollScheduler);
  const session = (await client.createSession(createConfig(), {
    approveProjectResources: true,
  })) as PiRpcAgentSession;
  const events = new SessionEvents(session);
  return { pi, session, events };
}

test("puts the MCP server and tool on a live proxy call's timeline row", async () => {
  const pi = new FakePi();
  const session = await createClient(pi).createSession(
    createConfig({ mcpServers: { test_mcp: { type: "stdio", command: "node" } } }),
    { approveProjectResources: true },
  );
  onTestFinished(() => session.close());
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));

  pi.latestSession().emit({
    type: "tool_execution_start",
    toolCallId: "tool-1",
    toolName: "mcp",
    args: { tool: "test_mcp_echo_ping" },
  });

  await vi.waitFor(() =>
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline",
        item: expect.objectContaining({
          name: "test_mcp.echo_ping",
          mcp: { server: "test_mcp", tool: "echo_ping" },
        }),
      }),
    ),
  );
});

test("forwards launch-context env to the Pi process launch", async () => {
  const pi = new FakePi();
  const client = createClient(pi);
  const session = await client.createSession(createConfig(), {
    env: {
      CHUNK14_PROBE: "expected",
    },
  });

  expect(pi.recordedLaunches[0]?.env).toEqual({
    CHUNK14_PROBE: "expected",
  });

  await session.close();
});

test("approves project-local Pi resources for trusted interactive sessions", async () => {
  const pi = new FakePi();
  const client = createClient(pi);
  const session = await client.createSession(createConfig(), {
    approveProjectResources: true,
  });

  expect(pi.recordedLaunches[0]?.argv).toContain("--approve");

  await session.close();
});

test("does not approve project-local Pi resources for untrusted interactive sessions", async () => {
  const pi = new FakePi();
  const client = createClient(pi);
  const session = await client.createSession(createConfig(), {
    approveProjectResources: false,
  });

  expect(pi.recordedLaunches[0]?.argv).not.toContain("--approve");

  await session.close();
});

test("starts internal Pi agents without persisting a native session", async () => {
  const pi = new FakePi();
  const client = createClient(pi);
  const session = await client.createSession(createConfig({ internal: true }), {
    approveProjectResources: true,
  });

  expect(pi.recordedLaunches[0]).toMatchObject({
    noSession: true,
    argv: expect.arrayContaining(["--no-session"]),
  });
  expect(pi.recordedLaunches[0]?.argv).not.toContain("--approve");

  await session.close();
});

test("keeps normal Pi agent sessions persisted", async () => {
  const pi = new FakePi();
  const client = createClient(pi);
  const session = await client.createSession(createConfig());

  expect(pi.recordedLaunches[0]?.argv).not.toContain("--no-session");

  await session.close();
});

test("lets Pi choose the thinking level when none is requested", async () => {
  const pi = new FakePi();
  pi.queueSessionSetup((session) => {
    session.state = {
      ...session.state,
      model: RESTRICTED_THINKING_MODEL,
      thinkingLevel: "max",
    };
  });
  const session = await createClient(pi).createSession(
    createConfig({ model: "kimi-coding/kimi-k3" }),
  );
  onTestFinished(() => session.close());

  expect(pi.recordedLaunches[0]?.thinkingOptionId).toBeUndefined();
  expect(pi.recordedLaunches[0]?.argv).not.toContain("--thinking");
  expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe("max");
  await expect(session.getRuntimeInfo()).resolves.toMatchObject({ thinkingOptionId: "max" });
});

test.each([
  { requested: "medium", effective: "high" },
  { requested: "xhigh", effective: "max" },
] as const)(
  "adopts Pi's $effective level when creating with $requested",
  async ({ requested, effective }) => {
    const pi = new FakePi();
    pi.queueSessionSetup((session) => {
      session.state = {
        ...session.state,
        model: RESTRICTED_THINKING_MODEL,
        thinkingLevel: effective,
      };
    });
    const session = await createClient(pi).createSession(
      createConfig({ model: "kimi-coding/kimi-k3", thinkingOptionId: requested }),
    );
    onTestFinished(() => session.close());

    expect(pi.recordedLaunches[0]?.thinkingOptionId).toBe(requested);
    expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe(effective);
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ thinkingOptionId: effective });
  },
);

class SessionEvents {
  private readonly events: AgentStreamEvent[] = [];
  private readonly waiters: Array<{
    predicate: (event: AgentStreamEvent) => boolean;
    resolve: (event: AgentStreamEvent) => void;
  }> = [];

  constructor(session: PiRpcAgentSession) {
    session.subscribe((event) => {
      this.events.push(event);
      for (let index = 0; index < this.waiters.length; index += 1) {
        const waiter = this.waiters[index];
        if (waiter.predicate(event)) {
          this.waiters.splice(index, 1);
          index -= 1;
          waiter.resolve(event);
        }
      }
    });
  }

  timelineItems() {
    return this.events
      .filter(
        (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
          event.type === "timeline",
      )
      .map((event) => event.item);
  }

  timelineAndCompletionEvents() {
    return this.events.flatMap((event) => {
      if (event.type === "timeline") {
        return [{ type: "timeline" as const, item: event.item }];
      }
      if (event.type === "turn_completed") {
        return [{ type: "turn_completed" as const }];
      }
      return [];
    });
  }

  eventTypes(): AgentStreamEvent["type"][] {
    return this.events.map((event) => event.type);
  }

  turnLifecycleEvents() {
    return this.events.flatMap((event) => {
      if (
        event.type === "turn_started" ||
        event.type === "turn_completed" ||
        event.type === "turn_failed" ||
        event.type === "turn_canceled"
      ) {
        return [{ type: event.type, turnId: event.turnId }];
      }
      return [];
    });
  }

  turnCompletedEvents() {
    return this.events.filter(
      (event): event is Extract<AgentStreamEvent, { type: "turn_completed" }> =>
        event.type === "turn_completed",
    );
  }

  usageUpdatedEvents() {
    return this.events.filter(
      (event): event is Extract<AgentStreamEvent, { type: "usage_updated" }> =>
        event.type === "usage_updated",
    );
  }

  nextTurnCompletion(): Promise<Extract<AgentStreamEvent, { type: "turn_completed" }>> {
    return this.nextEvent(
      (event): event is Extract<AgentStreamEvent, { type: "turn_completed" }> =>
        event.type === "turn_completed",
    );
  }

  nextTurnFailure(): Promise<Extract<AgentStreamEvent, { type: "turn_failed" }>> {
    return this.nextEvent(
      (event): event is Extract<AgentStreamEvent, { type: "turn_failed" }> =>
        event.type === "turn_failed",
    );
  }

  nextTurnCancellation(): Promise<Extract<AgentStreamEvent, { type: "turn_canceled" }>> {
    return this.nextEvent(
      (event): event is Extract<AgentStreamEvent, { type: "turn_canceled" }> =>
        event.type === "turn_canceled",
    );
  }

  nextPermissionRequest(): Promise<Extract<AgentStreamEvent, { type: "permission_requested" }>> {
    return this.nextEvent(
      (event): event is Extract<AgentStreamEvent, { type: "permission_requested" }> =>
        event.type === "permission_requested",
    );
  }

  nextPermissionResolution(): Promise<Extract<AgentStreamEvent, { type: "permission_resolved" }>> {
    return this.nextEvent(
      (event): event is Extract<AgentStreamEvent, { type: "permission_resolved" }> =>
        event.type === "permission_resolved",
    );
  }

  nextTimelineEvent(): Promise<Extract<AgentStreamEvent, { type: "timeline" }>> {
    return this.nextEvent(
      (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
        event.type === "timeline",
    );
  }

  private nextEvent<T extends AgentStreamEvent>(
    predicate: (event: AgentStreamEvent) => event is T,
  ): Promise<T> {
    const existing = this.events.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve) => {
      this.waiters.push({
        predicate,
        resolve: (event) => resolve(event as T),
      });
    });
  }
}

describe("PiRpcAgentSession", () => {
  test("completes a turn and answers a dialog when an adapter throws", async () => {
    const { pi, session, events } = await createSession();
    Object.assign(session, {
      extensionHost: createPiExtensionHost(undefined, [
        {
          id: "throwing-test-adapter",
          createSession: () => ({
            mapToolCall: () => {
              throw new Error("tool failed");
            },
            onToolStart: () => {
              throw new Error("start failed");
            },
            onToolEnd: () => {
              throw new Error("end failed");
            },
            mapDialog: () => {
              throw new Error("dialog failed");
            },
            respondToPermission: () => {
              throw new Error("response failed");
            },
          }),
        },
      ]),
    });
    const fakeSession = pi.latestSession();
    await session.startTurn("run");
    fakeSession.emit({
      type: "tool_execution_start",
      toolCallId: "x",
      toolName: "other",
      args: {},
    });
    fakeSession.emit({
      type: "tool_execution_end",
      toolCallId: "x",
      toolName: "other",
      result: { content: [{ type: "text", text: "ok" }] },
      isError: false,
    });
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "Pick",
      options: ["A", "B"],
    });
    const permission = await events.nextPermissionRequest();
    expect(permission.request.kind).toBe("question");
    await session.respondToPermission("ui-1", {
      behavior: "allow",
      updatedInput: { answers: { Response: "B" } },
    });
    expect(fakeSession.extensionUiResponses).toEqual([{ id: "ui-1", response: { value: "B" } }]);
    fakeSession.finishTurn();
    await events.nextTurnCompletion();
    expect(events.timelineItems()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "tool_call",
          name: "other",
          status: "completed",
          detail: expect.objectContaining({ type: "unknown" }),
        }),
      ]),
    );
  });

  test("close resolves after rejected child hydration", async () => {
    const { pi, session } = await createSession();
    Object.assign(session, {
      extensionHost: new PiExtensionHost(
        [
          {
            id: "child-test",
            createSession: () => ({
              mapToolCall: () => ({ childSessions: [{ id: "child-1", file: "unused" }] }),
            }),
          },
        ],
        {
          hydrationByteBudget: 2 * 1024 * 1024,
          readChildSession: async () => {
            throw new Error("read failed");
          },
        },
      ),
    });
    await session.startTurn("run");
    pi.latestSession().emit({
      type: "tool_execution_start",
      toolCallId: "x",
      toolName: "other",
      args: {},
    });
    await expect(session.close()).resolves.toBeUndefined();
  });
  test("answers a Pi select with selectedActionId when it names an offered label", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("ask");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "Allow bash?",
      options: ["Yes", "No"],
    });

    await session.respondToPermission("ui-1", { behavior: "allow", selectedActionId: "Yes" });

    expect(fakeSession.extensionUiResponses).toEqual([{ id: "ui-1", response: { value: "Yes" } }]);
    expect(session.getPendingPermissions()).toEqual([]);
  });

  test("answers a Pi confirm approved by selectedActionId as confirmed", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("ask");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-1",
      method: "confirm",
      title: "Authorize",
      message: "Run it?",
    });

    await session.respondToPermission("ui-1", { behavior: "allow", selectedActionId: "Yes" });

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "ui-1", response: { confirmed: true } },
    ]);
  });

  test("rejects an undeliverable Pi allow and keeps the request pending for a corrected retry", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("ask");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "Allow bash?",
      options: ["Yes", "No"],
    });

    await expect(
      session.respondToPermission("ui-1", { behavior: "allow", selectedActionId: "Sure" }),
    ).rejects.toThrow(/"Yes", "No"/);
    await expect(session.respondToPermission("ui-1", { behavior: "allow" })).rejects.toThrow(
      /must name the option/,
    );
    expect(fakeSession.extensionUiResponses).toEqual([]);
    expect(session.getPendingPermissions()).toHaveLength(1);

    await session.respondToPermission("ui-1", { behavior: "allow", selectedActionId: "Yes" });
    expect(fakeSession.extensionUiResponses).toEqual([{ id: "ui-1", response: { value: "Yes" } }]);
  });

  test("never answers a free-text Pi input with a generic selectedActionId", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("ask");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-1",
      method: "input",
      title: "Name?",
    });

    await expect(
      session.respondToPermission("ui-1", { behavior: "allow", selectedActionId: "Yes" }),
    ).rejects.toThrow(/updatedInput\.answers/);
    expect(fakeSession.extensionUiResponses).toEqual([]);
    expect(session.getPendingPermissions()).toHaveLength(1);
  });

  test("prefers updatedInput.answers over selectedActionId and maps a confirm No", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("ask");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "Pick",
      options: ["A", "B"],
    });
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-2",
      method: "confirm",
      title: "Authorize",
    });

    await session.respondToPermission("ui-1", {
      behavior: "allow",
      selectedActionId: "A",
      updatedInput: { answers: { Response: "B" } },
    });
    await session.respondToPermission("ui-2", { behavior: "allow", selectedActionId: "No" });

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "ui-1", response: { value: "B" } },
      { id: "ui-2", response: { confirmed: false } },
    ]);
  });

  test("quotes and caps what a rejected Pi allow echoes back", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    const options = Array.from({ length: 25 }, (_, index) => `Option ${index}`);
    options[0] = "Yes', 'No\u001b[31m";

    await session.startTurn("ask");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "Pick",
      options,
    });

    const error = await session
      .respondToPermission("ui-1", { behavior: "allow", selectedActionId: "x".repeat(500) })
      .catch((caught: unknown) => caught as Error);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("\"Yes', 'No\\u001b[31m\"");
    expect(message).not.toContain("\u001b");
    expect(message).toContain("and 5 more");
    expect(message).not.toContain("x".repeat(100));
    expect(message).toContain(`--input '{"answers":{"Response":"<answer>"}}'`);
  });

  test("caps each echoed option label length in a rejected Pi allow error", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("ask");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-long-label",
      method: "select",
      title: "Pick",
      options: ["y".repeat(500), "Short"],
    });

    const error = await session
      .respondToPermission("ui-long-label", { behavior: "allow" })
      .catch((caught: unknown) => caught as Error);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(`"${"y".repeat(80)}"...`);
    expect(message).not.toContain("y".repeat(100));
    expect(message).toContain('"Short"');
  });

  test("bridges Pi RPC select extension UI requests through question permissions", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("ask");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "Pick one",
      options: ["A", "B"],
    });

    const permission = await events.nextPermissionRequest();
    expect(permission.request).toMatchObject({
      id: "ui-1",
      provider: "pi",
      kind: "question",
      title: "Pick one",
      input: {
        questions: [
          {
            question: "Pick one",
            header: "Response",
            options: [{ label: "A" }, { label: "B" }],
            multiSelect: false,
          },
        ],
      },
      metadata: { extensionUiMethod: "select" },
    });
    expect(session.getPendingPermissions()).toHaveLength(1);

    await session.respondToPermission("ui-1", {
      behavior: "allow",
      updatedInput: { answers: { Response: "B" } },
    });

    expect(fakeSession.extensionUiResponses).toEqual([{ id: "ui-1", response: { value: "B" } }]);
    expect(session.getPendingPermissions()).toEqual([]);
    await expect(events.nextPermissionResolution()).resolves.toMatchObject({
      requestId: "ui-1",
      resolution: { behavior: "allow" },
    });
  });

  test("bridges Pi RPC input and confirm extension UI responses", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.emit({
      type: "extension_ui_request",
      id: "input-1",
      method: "input",
      title: "Your name",
      placeholder: "name",
    });
    await events.nextPermissionRequest();
    await session.respondToPermission("input-1", {
      behavior: "allow",
      updatedInput: { answers: { Response: "Ada" } },
    });

    fakeSession.emit({
      type: "extension_ui_request",
      id: "confirm-1",
      method: "confirm",
      title: "Proceed?",
    });
    await events.nextPermissionRequest();
    await session.respondToPermission("confirm-1", {
      behavior: "allow",
      updatedInput: { answers: { Response: "No" } },
    });

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "input-1", response: { value: "Ada" } },
      { id: "confirm-1", response: { confirmed: false } },
    ]);
  });

  test("marks optional Pi RPC input prompts as skippable", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.emit({
      type: "extension_ui_request",
      id: "comment-1",
      method: "input",
      title: "Pick one\n\nSelected option:\n- A",
      placeholder: "Optional comment (press Enter to skip)...",
    });

    const permission = await events.nextPermissionRequest();
    expect(permission.request).toMatchObject({
      title: "Optional comment",
      input: {
        questions: [
          {
            question: "Optional comment",
            header: "Response",
            options: [],
            multiSelect: false,
            placeholder: "Optional comment (press Enter to skip)...",
            allowEmpty: true,
            dismissLabel: "Skip",
          },
        ],
      },
    });

    await session.respondToPermission("comment-1", {
      behavior: "allow",
      updatedInput: { answers: { Response: "" } },
    });

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "comment-1", response: { value: "" } },
    ]);
  });

  test("combines Pi ask_user select and optional comment into one permission", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.emit({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "ask_user",
      args: {
        question: "Pick one",
        options: ["A", "B"],
        allowComment: true,
        allowFreeform: false,
      },
    });
    fakeSession.emit({
      type: "extension_ui_request",
      id: "select-1",
      method: "select",
      title: "Pick one",
      options: ["A", "B"],
    });

    const permission = await events.nextPermissionRequest();
    expect(permission.request).toMatchObject({
      id: "select-1",
      name: "Pi ask_user",
      kind: "question",
      title: "Pick one",
      input: {
        questions: [
          {
            question: "Pick one",
            header: "Response",
            options: [{ label: "A" }, { label: "B" }],
            multiSelect: false,
          },
          {
            question: "Optional comment",
            header: "Comment",
            options: [],
            multiSelect: false,
            placeholder: "Optional comment (press Enter to skip)...",
            allowEmpty: true,
          },
        ],
      },
      metadata: {
        combinedAskUser: "ask_user_select_optional_comment",
        answerHeader: "Response",
        commentHeader: "Comment",
      },
    });

    await session.respondToPermission("select-1", {
      behavior: "allow",
      updatedInput: { answers: { Response: "B", Comment: "Looks good" } },
    });

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "select-1", response: { value: "B" } },
    ]);
    expect(session.getPendingPermissions()).toEqual([]);

    fakeSession.emit({
      type: "extension_ui_request",
      id: "comment-1",
      method: "input",
      title: "Pick one\n\nSelected option:\n- B",
      placeholder: "Optional comment (press Enter to skip)...",
    });

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "select-1", response: { value: "B" } },
      { id: "comment-1", response: { value: "Looks good" } },
    ]);
    expect(session.getPendingPermissions()).toEqual([]);
  });

  test("cancels Pi RPC extension UI dialogs when question permission is denied", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-cancel",
      method: "select",
      title: "Pick one",
      options: ["A", "B"],
    });
    await events.nextPermissionRequest();

    await session.respondToPermission("ui-cancel", {
      behavior: "deny",
      message: "Dismissed by user",
    });

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "ui-cancel", response: { cancelled: true } },
    ]);
  });

  test("surfaces Pi fire-and-forget notify requests as timeline notifications", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.emit({
      type: "extension_ui_request",
      id: "notify-1",
      method: "notify",
      message: "Search finished",
      notifyType: "info",
    });
    fakeSession.emit({
      type: "extension_ui_request",
      id: "notify-2",
      method: "notify",
      message: "Command blocked by user",
      notifyType: "warning",
    });
    fakeSession.emit({
      type: "extension_ui_request",
      id: "notify-3",
      method: "notify",
      message: "no type",
    });

    expect(fakeSession.extensionUiResponses).toEqual([]);
    expect(fakeSession.canceledExtensionUiRequests).toEqual([]);
    expect(events.timelineItems()).toEqual([
      { type: "notification", level: "info", message: "Search finished" },
      { type: "notification", level: "warning", message: "Command blocked by user" },
      { type: "notification", level: "info", message: "no type" },
    ]);

    await session.close();
  });

  test("surfaces Pi notify requests emitted during an active turn", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "notify-live",
      method: "notify",
      message: "Turn running notice",
      notifyType: "error",
    });

    expect(events.timelineItems()).toEqual([
      { type: "notification", level: "error", message: "Turn running notice" },
    ]);

    await session.close();
  });

  test("streams assistant text, reasoning, and tool calls from Pi events", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "message_start",
      message: { role: "assistant", content: [], responseId: "response-1" },
    });
    fakeSession.emit({
      type: "message_update",
      message: { role: "assistant", content: [], responseId: "response-1" },
      assistantMessageEvent: { type: "text_delta", delta: "hel" },
    });
    fakeSession.emit({
      type: "message_update",
      message: { role: "assistant", content: [], responseId: "response-1" },
      assistantMessageEvent: { type: "text_delta", delta: "lo" },
    });
    fakeSession.emit({
      type: "message_update",
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "thinking_delta", delta: "thinking" },
    });
    fakeSession.emit({
      type: "tool_execution_start",
      toolCallId: "tool-1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    fakeSession.emit({
      type: "tool_execution_end",
      toolCallId: "tool-1",
      toolName: "bash",
      result: { output: "hi\n", exitCode: 0 },
      isError: false,
    });
    fakeSession.finishTurn();

    await events.nextTurnCompletion();

    expect(events.timelineItems()).toEqual([
      { type: "assistant_message", text: "hel", messageId: "response-1" },
      { type: "assistant_message", text: "lo", messageId: "response-1" },
      { type: "reasoning", text: "thinking" },
      {
        type: "tool_call",
        callId: "tool-1",
        name: "bash",
        status: "running",
        detail: { type: "shell", command: "echo hi" },
        error: null,
      },
      {
        type: "tool_call",
        callId: "tool-1",
        name: "bash",
        status: "completed",
        detail: { type: "shell", command: "echo hi", output: "hi\n", exitCode: 0 },
        error: null,
      },
    ]);
  });

  test("keeps one generated message id when Pi omits message start and response id", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "message_update",
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "text_delta", delta: "hel" },
    });
    fakeSession.emit({
      type: "message_update",
      message: { role: "assistant", content: [] },
      assistantMessageEvent: { type: "text_delta", delta: "lo" },
    });

    const [firstChunk, secondChunk] = events.timelineItems();
    expect(firstChunk).toMatchObject({
      type: "assistant_message",
      text: "hel",
      messageId: expect.any(String),
    });
    const firstMessageId = (firstChunk as { messageId: string }).messageId;
    expect(secondChunk).toEqual({
      type: "assistant_message",
      text: "lo",
      messageId: firstMessageId,
    });
  });

  test("uses a response id that first appears on the assistant update", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "message_start",
      message: { role: "assistant", content: [] },
    });
    fakeSession.emit({
      type: "message_update",
      message: { role: "assistant", content: [], responseId: "late-response-id" },
      assistantMessageEvent: { type: "text_delta", delta: "hello" },
    });

    expect(events.timelineItems()).toEqual([
      {
        type: "assistant_message",
        text: "hello",
        messageId: "late-response-id",
      },
    ]);
  });

  test("streams assistant text and reasoning when Pi omits the cumulative message", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "message_start",
      message: { role: "assistant", content: [], responseId: "response-1" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "hel" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "lo" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "thinking" },
    });

    expect(events.timelineItems()).toEqual([
      { type: "assistant_message", text: "hel", messageId: "response-1" },
      { type: "assistant_message", text: "lo", messageId: "response-1" },
      { type: "reasoning", text: "thinking" },
    ]);
  });

  test("generates one message id when Pi omits both message start and the cumulative message", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "hel" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "lo" },
    });

    const [firstChunk, secondChunk] = events.timelineItems();
    expect(firstChunk).toMatchObject({
      type: "assistant_message",
      text: "hel",
      messageId: expect.any(String),
    });
    const firstMessageId = (firstChunk as { messageId: string }).messageId;
    expect(secondChunk).toEqual({
      type: "assistant_message",
      text: "lo",
      messageId: firstMessageId,
    });
  });

  test("streams Pi content blocks by content index when an earlier thinking delta arrives late", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "message_start",
      message: {
        role: "assistant",
        responseId: "response-1",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "" },
        ],
      },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "verify" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: 1 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Answer" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "." },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end", contentIndex: 0 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: " complete." },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_end", contentIndex: 1 },
    });

    expect(events.timelineItems()).toEqual([
      { type: "reasoning", text: "verify" },
      { type: "reasoning", text: "." },
      { type: "assistant_message", text: "Answer", messageId: "response-1" },
      { type: "assistant_message", text: " complete.", messageId: "response-1" },
    ]);
  });

  test("keeps Pi answer text and fenced code blocks intact when thinking interleaves mid-word", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("show code");
    fakeSession.emit({
      type: "message_start",
      message: { role: "assistant", responseId: "response-1", content: [] },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: '```ts\nconst msg = "Validation makes that fail lou',
      },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 1 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: {
        type: "thinking_delta",
        contentIndex: 1,
        delta: "All green. Note: the broker caches this value.",
      },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_end", contentIndex: 1 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: 'dly instead of silently";\n```',
      },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_end", contentIndex: 0 },
    });

    expect(events.timelineItems()).toEqual([
      {
        type: "assistant_message",
        text: '```ts\nconst msg = "Validation makes that fail lou',
        messageId: "response-1",
      },
      {
        type: "assistant_message",
        text: 'dly instead of silently";\n```',
        messageId: "response-1",
      },
      {
        type: "reasoning",
        text: "All green. Note: the broker caches this value.",
      },
    ]);
  });

  test("flushes indexed Pi blocks under the previous message id when its end event is missing", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "message_start",
      message: {
        role: "assistant",
        responseId: "response-1",
        content: [],
      },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "think" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "answer" },
    });
    fakeSession.emit({
      type: "message_start",
      message: { role: "assistant", responseId: "response-2", content: [] },
    });

    expect(events.timelineItems()).toEqual([
      { type: "reasoning", text: "think" },
      { type: "assistant_message", text: "answer", messageId: "response-1" },
    ]);
  });

  test("flushes buffered Pi content when Stop interrupts a turn mid-stream", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.abort = async () => {
      // Pi emits an aborted terminal response before acknowledging abort (interruptingTurn path).
      fakeSession.finishTurn({
        role: "assistant",
        responseId: "response-1",
        stopReason: "aborted",
        errorMessage: "Interrupted by user",
        content: [],
      });
    };

    const { turnId } = await session.startTurn("hello");
    fakeSession.emit({
      type: "message_start",
      message: { role: "assistant", responseId: "response-1", content: [] },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: 1 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "partial answer" },
    });

    // Block 1 is still buffered behind unfinished block 0 before Stop.
    expect(events.timelineItems()).toEqual([{ type: "reasoning", text: "plan" }]);

    await session.interrupt();

    expect(events.timelineItems()).toEqual([
      { type: "reasoning", text: "plan" },
      { type: "assistant_message", text: "partial answer", messageId: "response-1" },
    ]);
    await expect(events.nextTurnCancellation()).resolves.toEqual({
      type: "turn_canceled",
      provider: "pi",
      reason: "interrupted",
      turnId,
    });
  });

  test("flushes buffered Pi content when Stop resolves without an agent_end frame", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    const { turnId } = await session.startTurn("hello");
    fakeSession.emit({
      type: "message_start",
      message: { role: "assistant", responseId: "response-1", content: [] },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: 1 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "partial answer" },
    });

    await session.interrupt();

    expect(events.timelineItems()).toEqual([
      { type: "reasoning", text: "plan" },
      { type: "assistant_message", text: "partial answer", messageId: "response-1" },
    ]);
    await expect(events.nextTurnCancellation()).resolves.toEqual({
      type: "turn_canceled",
      provider: "pi",
      reason: "interrupted",
      turnId,
    });
  });

  test("does not stall later Pi text blocks behind a non-streamed or toolCall entry at index 0", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "message_start",
      message: {
        role: "assistant",
        responseId: "response-1",
        content: [
          { type: "toolCall", id: "tc-1", name: "bash", arguments: {} },
          { type: "text", text: "" },
        ],
      },
    });
    fakeSession.emit({
      type: "message_update",
      message: {
        role: "assistant",
        responseId: "response-1",
        content: [
          { type: "toolCall", id: "tc-1", name: "bash", arguments: {} },
          { type: "text", text: "" },
        ],
      },
      assistantMessageEvent: { type: "toolcall_start", contentIndex: 0 },
    });
    fakeSession.emit({
      type: "message_update",
      message: {
        role: "assistant",
        responseId: "response-1",
        content: [
          { type: "toolCall", id: "tc-1", name: "bash", arguments: {} },
          { type: "text", text: "Immediate" },
        ],
      },
      assistantMessageEvent: { type: "text_start", contentIndex: 1 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Immediate" },
    });

    // Must stream immediately without waiting for toolcall_end(0) or message_end.
    expect(events.timelineItems()).toEqual([
      { type: "assistant_message", text: "Immediate", messageId: "response-1" },
    ]);
  });

  test("does not stall later Pi text blocks behind an unstreamed empty placeholder at index 0", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({
      type: "message_start",
      message: {
        role: "assistant",
        responseId: "response-1",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "" },
        ],
      },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_start", contentIndex: 1 },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Direct answer" },
    });

    expect(events.timelineItems()).toEqual([
      { type: "assistant_message", text: "Direct answer", messageId: "response-1" },
    ]);
  });

  test("emits live user messages with submitted Pi tree entry ids", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("hello");
    fakeSession.emit({ type: "turn_start" });
    fakeSession.finishSubmittedUserMessage({
      id: "entry-user-1",
      parentId: null,
      text: "hello",
    });

    await events.nextTimelineEvent();

    expect(events.timelineItems()).toEqual([
      { type: "user_message", text: "hello", messageId: "entry-user-1" },
    ]);
    expect(events.eventTypes().slice(0, 2)).toEqual(["turn_started", "timeline"]);
  });

  test("uses the Pi entry attached to a submitted prompt after resuming old history", async () => {
    const pi = new FakePi();
    const client = createClient(pi);
    const session = (await client.resumeSession(
      {
        provider: "pi",
        sessionId: "pi-session-1",
        nativeHandle: "/tmp/native-pi-session",
        metadata: { cwd: "/workspace/project" },
      },
      undefined,
      { approveProjectResources: true },
    )) as PiRpcAgentSession;
    const events = new SessionEvents(session);
    const fakeSession = pi.latestSession();
    fakeSession.treeUserEntries = [{ id: "entry-old", parentId: null, text: "old prompt" }];
    fakeSession.historyUserEntries = fakeSession.treeUserEntries;

    await session.startTurn("new prompt", { clientMessageId: "client-new" });
    fakeSession.finishSubmittedUserMessage({
      id: "entry-new",
      parentId: "entry-old-assistant",
      text: "new prompt",
    });

    await events.nextTimelineEvent();

    expect(events.timelineItems()).toEqual([
      {
        type: "user_message",
        text: "new prompt",
        messageId: "entry-new",
        clientMessageId: "client-new",
      },
    ]);
  });

  test("keeps custom context in separate tools while a turn continues", async () => {
    const { pi, session, events } = await createSession();
    const runtime = pi.latestSession();
    await session.startTurn("Explain the project");
    runtime.emit({ type: "agent_start" });
    runtime.emit({ type: "turn_start" });
    for (const display of [true, false, true]) {
      runtime.emit({
        type: "message_end",
        message: {
          role: "custom",
          customType: "project-context",
          content: [{ type: "text", text: "Project instructions" }],
          details: { project: "example" },
          display,
        },
      });
    }
    const items = events.timelineItems();
    expect(items).toEqual(
      [1, 2].map(() => ({
        type: "tool_call",
        callId: expect.stringMatching(/^pi-custom-/),
        name: "project-context",
        status: "completed",
        detail: { type: "plain_text", text: "Project instructions" },
        metadata: {
          synthetic: true,
          customType: "project-context",
          details: { project: "example" },
        },
        error: null,
      })),
    );
    expect(new Set(items.map((item) => item.type === "tool_call" && item.callId)).size).toBe(2);
    expect(events.turnCompletedEvents()).toHaveLength(0);
    runtime.finishTurn();
    await events.nextTurnCompletion();
    await session.close();
  });

  test("surfaces Pi extension command messages and completes when no agent turn starts", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("/show-status");
    fakeSession.emit({
      type: "message_end",
      message: {
        role: "custom",
        content: [{ type: "text", text: "Extension command output" }],
      },
    });

    expect(events.timelineAndCompletionEvents()).toEqual([
      {
        type: "timeline",
        item: {
          type: "tool_call",
          callId: expect.stringMatching(/^pi-custom-/),
          name: "custom-message",
          status: "completed",
          detail: { type: "plain_text", text: "Extension command output" },
          metadata: { synthetic: true, customType: "custom-message" },
          error: null,
        },
      },
      { type: "turn_completed" },
    ]);
  });

  test("keeps the turn open when an extension sends context before Pi answers the prompt", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    // Pi answers `prompt` after before_agent_start, where extensions inject hidden context.
    fakeSession.holdNextPrompt();
    const { turnId } = await session.startTurn("hello", { clientMessageId: "client-hello" });
    fakeSession.emit({
      type: "message_end",
      message: {
        role: "custom",
        customType: "project-context",
        content: [{ type: "text", text: "Hidden context" }],
        display: false,
      },
    });
    // Pi writes its answer and agent_start back to back.
    const answered = fakeSession.answerHeldPrompt();
    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    await answered;
    fakeSession.finishSubmittedUserMessage({ id: "entry-hello", parentId: null, text: "hello" });

    expect(events.turnCompletedEvents()).toHaveLength(0);
    expect(events.timelineItems()).toEqual([
      {
        type: "user_message",
        text: "hello",
        messageId: "entry-hello",
        clientMessageId: "client-hello",
      },
    ]);

    fakeSession.finishTurn();
    expect(await events.nextTurnCompletion()).toMatchObject({ type: "turn_completed", turnId });
    expect(events.turnCompletedEvents()).toHaveLength(1);
    await session.close();
  });

  test("keeps the turn open when Pi has answered the prompt and is still starting the run", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.holdNextPrompt();
    const { turnId } = await session.startTurn("hello");
    fakeSession.emit({
      type: "message_end",
      message: {
        role: "custom",
        content: [{ type: "text", text: "Hidden context" }],
        display: false,
      },
    });
    fakeSession.state = { ...fakeSession.state, isStreaming: true };
    await fakeSession.answerHeldPrompt();
    await flushTurnScheduling();
    expect(events.turnCompletedEvents()).toHaveLength(0);

    fakeSession.emit({ type: "agent_start" });
    fakeSession.finishTurn();
    expect(await events.nextTurnCompletion()).toMatchObject({ type: "turn_completed", turnId });
    await session.close();
  });

  test("completes a prompt an extension handled with a custom message once Pi answers it", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.holdNextPrompt();
    const { turnId } = await session.startTurn("show status");
    fakeSession.emit({
      type: "message_end",
      message: { role: "custom", content: [{ type: "text", text: "Extension output" }] },
    });
    expect(events.turnCompletedEvents()).toHaveLength(0);

    await fakeSession.answerHeldPrompt();
    expect(await events.nextTurnCompletion()).toMatchObject({ type: "turn_completed", turnId });
    await session.close();
  });

  test("settles an autonomous turn triggered by a Pi extension custom message", async () => {
    const { pi, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    fakeSession.emit({
      type: "message_end",
      message: {
        role: "custom",
        content: [{ type: "text", text: "Background process completed" }],
      },
    });
    fakeSession.finishAgentRun({
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Continuation finished" }],
      },
      willRetry: false,
    });

    expect(events.timelineItems()).toEqual([
      {
        type: "tool_call",
        callId: expect.stringMatching(/^pi-custom-/),
        name: "custom-message",
        status: "completed",
        detail: {
          type: "plain_text",
          text: "Background process completed",
        },
        metadata: { synthetic: true, customType: "custom-message" },
        error: null,
      },
    ]);
    expect(events.turnLifecycleEvents()).toEqual([
      { type: "turn_started", turnId: AUTONOMOUS_TURN_ID },
    ]);

    fakeSession.settleTurn();

    expect(events.turnLifecycleEvents()).toEqual([
      { type: "turn_started", turnId: AUTONOMOUS_TURN_ID },
      { type: "turn_completed", turnId: AUTONOMOUS_TURN_ID },
    ]);
  });

  test("canceling a silent Pi extension command leaves the session usable", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.holdNextPrompt();
    const firstTurn = await session.startTurn("/silent-search");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "notify-1",
      method: "notify",
      message: "Search finished",
    });
    await session.interrupt();
    const cancellation = await events.nextTurnCancellation();
    await session.startTurn("next request");
    await fakeSession.failHeldPrompt(new Error("Canceled prompt timed out"));

    expect(cancellation).toEqual({
      type: "turn_canceled",
      provider: "pi",
      reason: "interrupted",
      turnId: firstTurn.turnId,
    });
    expect(fakeSession.prompts).toEqual([
      { message: "/silent-search", imageCount: 0 },
      { message: "next request", imageCount: 0 },
    ]);
    await expect(session.startTurn("overlapping request")).rejects.toThrow(
      "A Pi turn is already active",
    );
  });

  test("treats Pi's aborted terminal response as cancellation after an interrupt", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.abort = async () => {
      fakeSession.finishTurn({
        role: "assistant",
        provider: "openai-responses",
        model: "gpt-5.6-terra",
        responseId: "resp-aborted",
        stopReason: "aborted",
        errorMessage: "OpenAI Responses stream ended before a terminal response event",
        content: [],
      });
    };

    const { turnId } = await session.startTurn("stop this turn");
    await session.interrupt();

    await expect(events.nextTurnCancellation()).resolves.toEqual({
      type: "turn_canceled",
      provider: "pi",
      reason: "interrupted",
      turnId,
    });
  });

  test.each(["aborted", "error"])(
    "canceling autonomous work with Pi stopReason=%s waits for abort and allows a follow-up",
    async (stopReason) => {
      const { pi, session, events } = await createSession();
      const fakeSession = pi.latestSession();
      const abortFinished = Promise.withResolvers<void>();
      const turnFinished = Promise.withResolvers<void>();
      fakeSession.abort = async () => {
        fakeSession.finishTurn({
          role: "assistant",
          stopReason,
          errorMessage: "This operation was aborted",
          content: [],
        });
        turnFinished.resolve();
        await abortFinished.promise;
      };
      fakeSession.emit({ type: "agent_start" });
      fakeSession.emit({ type: "turn_start" });

      const stopping = session.interrupt();
      await turnFinished.promise;
      expect(events.turnLifecycleEvents()).toEqual([
        { type: "turn_started", turnId: AUTONOMOUS_TURN_ID },
      ]);
      abortFinished.resolve();
      await stopping;
      expect(events.turnLifecycleEvents()).toEqual([
        { type: "turn_started", turnId: AUTONOMOUS_TURN_ID },
        { type: "turn_canceled", turnId: AUTONOMOUS_TURN_ID },
      ]);

      const { turnId } = await session.startTurn("follow-up");
      fakeSession.finishTurn({ role: "assistant", stopReason: "stop", content: [] });
      expect(events.turnLifecycleEvents().at(-1)).toEqual({ type: "turn_completed", turnId });
    },
  );

  test("a natural completion during Stop does not cancel the next autonomous run", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const abortFinished = Promise.withResolvers<void>();
    const turnFinished = Promise.withResolvers<void>();
    fakeSession.abort = async () => {
      fakeSession.finishTurn({ role: "assistant", stopReason: "stop", content: [] });
      turnFinished.resolve();
      await abortFinished.promise;
    };
    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    const stopping = session.interrupt();
    await turnFinished.promise;
    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    abortFinished.resolve();
    await stopping;
    fakeSession.finishTurn({ role: "assistant", stopReason: "stop", content: [] });

    expect(events.turnLifecycleEvents()).toEqual([
      { type: "turn_started", turnId: AUTONOMOUS_TURN_ID },
      { type: "turn_completed", turnId: AUTONOMOUS_TURN_ID },
      { type: "turn_started", turnId: AUTONOMOUS_TURN_ID },
      { type: "turn_completed", turnId: AUTONOMOUS_TURN_ID },
    ]);
  });

  test("a completed foreground Stop does not suppress a later autonomous abort", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.abort = async () => {
      fakeSession.finishTurn({ role: "assistant", stopReason: "stop", content: [] });
    };
    const { turnId } = await session.startTurn("finish while stopping");
    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    await session.interrupt();
    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    fakeSession.finishTurn({
      role: "assistant",
      stopReason: "aborted",
      errorMessage: "Autonomous run aborted",
      content: [],
    });

    expect(events.turnLifecycleEvents()).toEqual([
      { type: "turn_started", turnId },
      { type: "turn_completed", turnId },
      { type: "turn_started", turnId: AUTONOMOUS_TURN_ID },
      { type: "turn_failed", turnId: AUTONOMOUS_TURN_ID },
    ]);
  });

  test("Pi process exit during Stop emits one autonomous failure", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.abort = async () => {
      fakeSession.finishTurn({
        role: "assistant",
        stopReason: "error",
        errorMessage: "This operation was aborted",
        content: [],
      });
      fakeSession.emit({ type: "process_exit", error: "Pi process exited" });
      throw new Error("Pi process exited");
    };
    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });

    await expect(session.interrupt()).rejects.toThrow("Pi process exited");
    expect(events.turnLifecycleEvents()).toEqual([
      { type: "turn_started", turnId: AUTONOMOUS_TURN_ID },
      { type: "turn_failed", turnId: AUTONOMOUS_TURN_ID },
    ]);
    await expect(events.nextTurnFailure()).resolves.toMatchObject({ error: "Pi process exited" });
  });

  test("preserves the autonomous terminal error when abort rejects", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.abort = async () => {
      fakeSession.finishTurn({
        role: "assistant",
        stopReason: "error",
        errorMessage: "Provider disconnected",
        content: [],
      });
      throw new Error("Abort failed");
    };
    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });

    await expect(session.interrupt()).rejects.toThrow("Abort failed");
    await expect(events.nextTurnFailure()).resolves.toMatchObject({
      turnId: AUTONOMOUS_TURN_ID,
      error: expect.stringContaining("Provider disconnected"),
    });
  });

  test("suppresses late aborted terminal response arriving after interrupt resolves", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.abort = async () => {};

    const { turnId } = await session.startTurn("stop this turn");
    await session.interrupt();

    await expect(events.nextTurnCancellation()).resolves.toEqual({
      type: "turn_canceled",
      provider: "pi",
      reason: "interrupted",
      turnId,
    });

    fakeSession.finishTurn({
      role: "assistant",
      provider: "openai-responses",
      model: "gpt-5.6-terra",
      responseId: "resp-aborted",
      stopReason: "aborted",
      errorMessage: "OpenAI Responses stream ended before a terminal response event",
      content: [],
    });

    expect(
      (events as unknown as { events: AgentStreamEvent[] }).events.map((e) => e.type),
    ).not.toContain("turn_failed");
  });

  test("clears queued Pi messages before interrupting", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn("work");
    await session.interrupt();

    expect(fakeSession.controlRequests).toEqual(["clear_queue", "abort"]);
  });

  test("still interrupts when an older Pi binary lacks clear_queue", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.clearQueueError = new Error("Unknown command: clear_queue");

    await session.startTurn("work");
    await session.interrupt();

    expect(fakeSession.controlRequests).toEqual(["clear_queue", "abort"]);
  });

  test("adds Pi assistant context to generic provider finish errors", async () => {
    const { pi, session, events } = await createSession();

    await session.startTurn("write qa");
    pi.latestSession().finishTurn({
      role: "assistant",
      provider: "openrouter",
      model: "google/gemini-2.5-flash-lite",
      responseId: "gen-test",
      stopReason: "error",
      errorMessage: "Provider finish_reason: error",
      content: [
        {
          type: "thinking",
          thinking: "I will use the write tool for qa.txt.",
        },
      ],
    });

    await expect(events.nextTurnFailure()).resolves.toMatchObject({
      error: expect.stringContaining(
        'Provider finish_reason: error (stopReason=error, model=openrouter/google/gemini-2.5-flash-lite, responseId=gen-test, partial="I will use the write tool for qa.txt.")',
      ),
    });
  });

  test("shows retry activity while keeping the original Pi turn active through recovery", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("hello");

    fakeSession.emit({ type: "turn_start" });
    fakeSession.finishAgentRun({
      message: {
        role: "assistant",
        provider: "test-provider",
        model: "test-model",
        stopReason: "error",
        errorMessage: "Request timed out.",
        content: [],
      },
      willRetry: true,
    });
    fakeSession.emit({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2000,
      errorMessage: "Request timed out.",
    });
    fakeSession.emit({
      type: "auto_retry_start",
      attempt: 2,
      maxAttempts: 3,
      delayMs: 4000,
      errorMessage: "Still timing out.",
    });

    const retryItems = events
      .timelineItems()
      .filter((item) => item.type === "tool_call" && item.name === "pi_retry");
    expect(retryItems).toHaveLength(2);
    expect(events.timelineItems().filter((item) => item.type === "error")).toEqual([]);
    const [firstRetry, secondRetry] = retryItems;
    expect(secondRetry.callId).toBe(firstRetry.callId);
    expect(firstRetry).toMatchObject({
      status: "running",
      error: null,
      detail: {
        type: "plain_text",
        label: "Provider retry (attempt 1): Request timed out.",
        icon: "sparkles",
      },
      metadata: { synthetic: true, source: "pi_stream_retry" },
    });
    expect(secondRetry).toMatchObject({
      status: "running",
      error: null,
      detail: {
        type: "plain_text",
        label: "Provider retry (attempt 2): Still timing out.",
        icon: "sparkles",
      },
    });
    expect(events.turnLifecycleEvents()).toEqual([{ type: "turn_started", turnId }]);

    fakeSession.emit({ type: "turn_start" });
    fakeSession.finishAgentRun({
      message: {
        role: "assistant",
        provider: "test-provider",
        model: "test-model",
        stopReason: "stop",
        content: [{ type: "text", text: "Recovered response" }],
      },
      willRetry: false,
    });
    fakeSession.emit({ type: "auto_retry_end", success: true, attempt: 2 });
    fakeSession.settleTurn();

    expect(
      events
        .timelineItems()
        .findLast((item) => item.type === "tool_call" && item.callId === firstRetry.callId),
    ).toMatchObject({
      type: "tool_call",
      callId: firstRetry.callId,
      name: "pi_retry",
      status: "completed",
      error: null,
      detail: { type: "plain_text", label: "Reconnected", icon: "sparkles" },
    });
    expect(events.turnLifecycleEvents()).toEqual([
      { type: "turn_started", turnId },
      { type: "turn_completed", turnId },
    ]);
  });

  test("fails an exhausted Pi recovery only after settlement", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("hello");

    fakeSession.emit({ type: "turn_start" });
    fakeSession.finishAgentRun({
      message: {
        role: "assistant",
        provider: "test-provider",
        model: "test-model",
        stopReason: "error",
        errorMessage: "Request timed out.",
        content: [],
      },
      willRetry: true,
    });
    fakeSession.emit({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 1,
      delayMs: 2000,
      errorMessage: "Request timed out.",
    });
    fakeSession.emit({ type: "turn_start" });
    fakeSession.finishAgentRun({
      message: {
        role: "assistant",
        provider: "test-provider",
        model: "test-model",
        stopReason: "error",
        errorMessage: "Insufficient quota.",
        content: [],
      },
      willRetry: false,
    });
    fakeSession.emit({
      type: "auto_retry_end",
      success: false,
      attempt: 1,
      finalError: "Insufficient quota.",
    });

    expect(events.turnLifecycleEvents()).toEqual([{ type: "turn_started", turnId }]);
    const retryRows = events
      .timelineItems()
      .filter((item) => item.type === "tool_call" && item.name === "pi_retry");
    expect(retryRows).toHaveLength(2);
    expect(retryRows[1].callId).toBe(retryRows[0].callId);
    expect(retryRows[1]).toMatchObject({
      status: "failed",
      error: "Insufficient quota.",
    });

    fakeSession.settleTurn();

    expect(events.turnLifecycleEvents()).toEqual([
      { type: "turn_started", turnId },
      { type: "turn_failed", turnId },
    ]);
  });

  test("flushing pre-retry buffered content on interrupt does not mark an active retry reconnected", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    await session.startTurn("hello");

    fakeSession.emit({ type: "turn_start" });
    // Keep contentIndex 0 open so contentIndex 1 stays buffered inside MessageContentStream
    // until interrupt() flushes it via finish().
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
      message: { role: "assistant", responseId: "resp-1" },
    });
    fakeSession.emit({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "buffered partial" },
      message: { role: "assistant", responseId: "resp-1" },
    });
    expect(events.timelineItems().filter((item) => item.type === "assistant_message")).toHaveLength(
      0,
    );

    fakeSession.emit({
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 1000,
      errorMessage: "Stream interrupted",
    });

    await session.interrupt();

    expect(events.timelineItems().filter((item) => item.type === "assistant_message")).toEqual([
      expect.objectContaining({ type: "assistant_message", text: "buffered partial" }),
    ]);
    const retryRows = events
      .timelineItems()
      .filter((item) => item.type === "tool_call" && item.name === "pi_retry");
    expect(retryRows).toHaveLength(2);
    expect(retryRows[1]).toMatchObject({
      callId: retryRows[0].callId,
      status: "canceled",
      error: null,
      detail: { type: "plain_text", label: "Provider retry (attempt 1): Stream interrupted" },
    });
  });

  test("completes legacy Pi turns that have no settlement metadata", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("hello");

    fakeSession.emit({ type: "turn_start" });
    fakeSession.finishLegacyTurn({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Legacy response" }],
    });

    expect(events.turnLifecycleEvents()).toEqual([
      { type: "turn_started", turnId },
      { type: "turn_completed", turnId },
    ]);
  });

  test("resumes by launching Pi with the persisted session file and cwd metadata", async () => {
    const pi = new FakePi();
    const client = createClient(pi);

    const session = await client.resumeSession(
      {
        provider: "pi",
        sessionId: "pi-session-1",
        nativeHandle: "/tmp/native-pi-session",
        metadata: {
          cwd: "/workspace/project",
          model: "openrouter/model-a",
          thinkingOptionId: "high",
        },
      },
      {},
      { env: { RESUME_PROBE: "expected" }, approveProjectResources: true },
    );

    expect(session.usageSession?.()).toMatchObject({
      provider: "pi",
      sessionKey: expect.any(String),
    });
    await session.close();
    expect(session.usageSession?.()).toBeNull();
    expect(pi.recordedLaunches).toHaveLength(1);
    const actualLaunch = pi.recordedLaunches[0]!;
    expect(actualLaunch).toMatchObject({
      cwd: "/workspace/project",
      env: { RESUME_PROBE: "expected" },
      session: "/tmp/native-pi-session",
    });
    expect(actualLaunch.extensionPaths).toHaveLength(1);
    expect(actualLaunch.argv).toEqual([
      "pi",
      "--mode",
      "rpc",
      "--approve",
      "--thinking",
      "high",
      "--session",
      "/tmp/native-pi-session",
      "--extension",
      actualLaunch.extensionPaths[0],
    ]);
  });

  test("closes a history-only Pi runtime after replaying its timeline", async () => {
    const pi = new FakePi();
    pi.queueSessionSetup((runtimeSession) => {
      runtimeSession.messages = [
        { role: "user", content: "Old question" },
        { role: "assistant", content: [{ type: "text", text: "Old answer" }] },
      ];
    });

    const client: import("../../agent-sdk-types.js").AgentClient = createClient(pi);
    const session = await client.resumeSession(
      {
        provider: "pi",
        sessionId: "pi-session-1",
        nativeHandle: "/tmp/native-pi-session",
        metadata: { cwd: tmpdir() },
      },
      {},
      undefined,
      { purpose: "history" },
    );

    onTestFinished(() => session.close());
    const history: AgentStreamEvent[] = [];
    for await (const event of session.streamHistory()) history.push(event);

    expect(history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "timeline",
          provider: "pi",
          item: expect.objectContaining({ type: "assistant_message", text: "Old answer" }),
        }),
      ]),
    );
    expect(pi.latestSession().closeCalls).toBe(1);

    await session.close();
    expect(pi.latestSession().closeCalls).toBe(1);
  });

  test("closes a history-only Pi runtime when replay is stopped", async () => {
    const pi = new FakePi();
    pi.queueSessionSetup((runtimeSession) => {
      runtimeSession.messages = [
        { role: "user", content: "Old question" },
        { role: "assistant", content: [{ type: "text", text: "Old answer" }] },
      ];
    });
    const session = await createClient(pi).resumeSession(
      {
        provider: "pi",
        sessionId: "pi-session-1",
        nativeHandle: "/tmp/native-pi-session",
        metadata: { cwd: tmpdir() },
      },
      {},
      undefined,
      { purpose: "history" },
    );
    onTestFinished(() => session.close());
    const history = session.streamHistory();
    expect((await history.next()).done).toBe(false);
    await history.return();
    expect(pi.latestSession().closeCalls).toBe(1);
  });

  test("closes a history-only Pi runtime when replay fails", async () => {
    const pi = new FakePi();
    pi.queueSessionSetup((runtimeSession) => {
      runtimeSession.getHistoryError = new Error("History unavailable");
    });
    const session = await createClient(pi).resumeSession(
      {
        provider: "pi",
        sessionId: "pi-session-1",
        nativeHandle: "/tmp/native-pi-session",
        metadata: { cwd: tmpdir() },
      },
      {},
      undefined,
      { purpose: "history" },
    );
    onTestFinished(() => session.close());
    const history = session.streamHistory();
    await expect(history.next()).rejects.toThrow("History unavailable");
    expect(pi.latestSession().closeCalls).toBe(1);
  });

  test("reports a rejected Pi capture prompt without an unhandled rejection", async () => {
    const pi = new FakePi();
    const session = await createClient(pi).resumeSession(
      {
        provider: "pi",
        sessionId: "pi-session-1",
        nativeHandle: "/tmp/native-pi-session",
        metadata: { cwd: tmpdir() },
      },
      {},
      undefined,
      { purpose: "history" },
    );
    onTestFinished(() => session.close());
    const runtime = pi.latestSession();
    const error = new Error("Capture prompt rejected");

    runtime.holdNextPrompt();
    const assertion = expect(session.streamHistory().next()).rejects.toThrow(error);
    await runtime.failHeldPrompt(error);
    await assertion;
    expect(runtime.closeCalls).toBe(1);
  });

  test("keeps an interactive Pi runtime open after replaying history", async () => {
    const pi = new FakePi();
    const session = await createClient(pi).resumeSession({
      provider: "pi",
      sessionId: "pi-session-1",
      nativeHandle: "/tmp/native-pi-session",
      metadata: { cwd: tmpdir() },
    });
    onTestFinished(() => session.close());
    for await (const _event of session.streamHistory()) {
      // Hydrate the session before its next interactive prompt.
    }
    expect(pi.latestSession().closeCalls).toBe(0);
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ provider: "pi" });
  });

  test("resumes a session whose model was removed on the model Pi falls back to", async () => {
    const pi = new FakePi();
    pi.removeModel("9router/deepseek-v4-flash");
    pi.queueSessionSetup((session) => {
      session.state = { ...session.state, model: RESTRICTED_THINKING_MODEL };
    });

    const session = await createClient(pi).resumeSession({
      provider: "pi",
      sessionId: "pi-session-1",
      nativeHandle: "/tmp/native-pi-session",
      metadata: { cwd: "/workspace/project", model: "9router/deepseek-v4-flash" },
    });
    onTestFinished(() => session.close());

    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "kimi-coding/kimi-k3",
    });
    expect(session.describePersistence()?.metadata?.model).toBe("kimi-coding/kimi-k3");
  });

  test("resumes a session on the requested model when it differs from the session's", async () => {
    const pi = new FakePi();
    const requestedModel = { ...RESTRICTED_THINKING_MODEL, provider: "openrouter", id: "a" };
    pi.queueSessionSetup((session) => {
      session.state = { ...session.state, model: RESTRICTED_THINKING_MODEL };
      session.models = [RESTRICTED_THINKING_MODEL, requestedModel];
      session.setModelResult = requestedModel;
    });

    const session = await createClient(pi).resumeSession({
      provider: "pi",
      sessionId: "pi-session-1",
      nativeHandle: "/tmp/native-pi-session",
      metadata: { cwd: "/workspace/project", model: "openrouter/a" },
    });
    onTestFinished(() => session.close());

    expect(pi.latestSession().setModelRequests).toEqual([{ provider: "openrouter", modelId: "a" }]);
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ model: "openrouter/a" });
    expect(session.describePersistence()?.metadata?.model).toBe("openrouter/a");
  });

  test("resumes on a requested model written as provider:id", async () => {
    const pi = new FakePi();
    const requestedModel = { ...RESTRICTED_THINKING_MODEL, provider: "openrouter", id: "a" };
    pi.queueSessionSetup((session) => {
      session.state = { ...session.state, model: RESTRICTED_THINKING_MODEL };
      session.models = [RESTRICTED_THINKING_MODEL, requestedModel];
      session.setModelResult = requestedModel;
    });

    const session = await createClient(pi).resumeSession({
      provider: "pi",
      sessionId: "pi-session-1",
      nativeHandle: "/tmp/native-pi-session",
      metadata: { cwd: "/workspace/project", model: "openrouter:a" },
    });
    onTestFinished(() => session.close());

    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ model: "openrouter/a" });
  });

  test("fails the resume when switching to an available model fails", async () => {
    const pi = new FakePi();
    const requestedModel = { ...RESTRICTED_THINKING_MODEL, provider: "openrouter", id: "a" };
    pi.queueSessionSetup((session) => {
      session.state = { ...session.state, model: RESTRICTED_THINKING_MODEL };
      session.models = [RESTRICTED_THINKING_MODEL, requestedModel];
    });

    await expect(
      createClient(pi).resumeSession({
        provider: "pi",
        sessionId: "pi-session-1",
        nativeHandle: "/tmp/native-pi-session",
        metadata: { cwd: "/workspace/project", model: "openrouter/a" },
      }),
    ).rejects.toThrow("FakePi setModel requires setModelResult to be scripted");
  });

  test("adopts Pi's clamped thinking level when resuming a session", async () => {
    const pi = new FakePi();
    pi.queueSessionSetup((session) => {
      session.state = {
        ...session.state,
        model: RESTRICTED_THINKING_MODEL,
        thinkingLevel: "high",
      };
    });
    const session = await createClient(pi).resumeSession({
      provider: "pi",
      sessionId: "pi-session-1",
      nativeHandle: "/tmp/native-pi-session",
      metadata: {
        cwd: "/workspace/project",
        model: "kimi-coding/kimi-k3",
        thinkingOptionId: "medium",
      },
    });
    onTestFinished(() => session.close());

    expect(pi.recordedLaunches[0]?.thinkingOptionId).toBe("medium");
    expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe("high");
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ thinkingOptionId: "high" });
  });

  test("does not approve persisted Pi sessions when the workspace is untrusted", async () => {
    const pi = new FakePi();
    const client = createClient(pi);

    await client.resumeSession(
      {
        provider: "pi",
        sessionId: "pi-session-untrusted",
        nativeHandle: "/tmp/native-pi-untrusted",
        metadata: { cwd: "/workspace/untrusted" },
      },
      undefined,
      { approveProjectResources: false },
    );

    expect(pi.recordedLaunches[0]?.argv).not.toContain("--approve");
  });

  test("reports the persisted Pi entry attached to the submitted message", async () => {
    const pi = new FakePi();
    const client = createClient(pi);
    const session = await client.createSession(createConfig());
    const extensionPath = pi.recordedLaunches[0]?.extensionPaths[0];
    expect(extensionPath).toBeDefined();
    const { listeners } = await loadPaseoExtensionListeners(extensionPath!);
    const submittedMessage = { role: "user", content: "new prompt" };
    const entries: Array<{
      type: string;
      id: string;
      parentId: string | null;
      message: { role: string; content: string };
    }> = [
      {
        type: "message",
        id: "entry-old",
        parentId: null,
        message: { role: "user", content: "old prompt" },
      },
    ];
    const notifications: string[] = [];
    const context = {
      sessionManager: { getEntries: () => entries },
      ui: { notify: (message: string) => notifications.push(message) },
    };

    await listeners.get("message_end")?.({ message: submittedMessage }, context);
    entries.push({
      type: "message",
      id: "entry-new",
      parentId: "entry-old-assistant",
      message: submittedMessage,
    });
    await listeners.get("message_start")?.(
      { message: { role: "assistant", content: [] } },
      context,
    );

    expect(notifications).toEqual([
      'PASEO_SUBMITTED_USER_ENTRY {"entry":{"id":"entry-new","parentId":"entry-old-assistant","text":"new prompt"}}',
    ]);

    await session.close();
  });

  test("captures all session user entries as rewind targets, including abandoned branches", async () => {
    const pi = new FakePi();
    const session = await createClient(pi).createSession(createConfig());
    onTestFinished(() => session.close());
    const { listeners } = await loadPaseoExtensionListeners(
      pi.recordedLaunches[0]!.extensionPaths[0]!,
    );
    // "abandoned" was rewound; "two" was sent from the same parent afterwards.
    const entries = [
      piUserEntry({ id: "one", parentId: null, text: "first" }),
      piAssistantEntry("one-reply", "one"),
      piUserEntry({ id: "abandoned", parentId: "one-reply", text: "rewound away" }),
      piAssistantEntry("abandoned-reply", "abandoned"),
      piUserEntry({ id: "two", parentId: "one-reply", text: "second" }),
      piAssistantEntry("two-reply", "two"),
    ];
    const notifications: string[] = [];
    const context = {
      sessionManager: {
        getEntries: () => entries,
      },
      ui: { notify: (message: string) => notifications.push(message) },
    };

    await listeners.get("session_start")?.({}, context);

    expect(notifications.map(parseEntryCapture)).toEqual([
      {
        reason: "session_start",
        treeEntries: [
          { id: "one", parentId: null, text: "first" },
          { id: "abandoned", parentId: "one-reply", text: "rewound away" },
          { id: "two", parentId: "one-reply", text: "second" },
        ],
      },
    ]);
  });

  test("appends agent and daemon prompts after Pi's discovered system prompt", async () => {
    const pi = new FakePi();
    const client = createClient(pi);

    const session = await client.createSession(
      createConfig({
        systemPrompt: "Agent prompt",
        daemonAppendSystemPrompt: "Daemon prompt",
        pluginAppendSystemPrompt: ["Plugin one", "Plugin two"],
      }),
      { approveProjectResources: true },
    );

    const actualLaunch = pi.recordedLaunches[0]!;
    expect(actualLaunch).toMatchObject({
      cwd: "/tmp/paseo-pi-rpc-test",
    });
    expect(actualLaunch.extensionPaths).toHaveLength(1);
    expect(actualLaunch.argv).toEqual([
      "pi",
      "--mode",
      "rpc",
      "--approve",
      "--extension",
      actualLaunch.extensionPaths[0],
    ]);

    await expect(
      runPaseoExtensionBeforeAgentStart(actualLaunch.extensionPaths[0]!, "Pi project prompt"),
    ).resolves.toEqual({
      forcedSystemPrompt: undefined,
      sections: {
        cwd: "<cwd>\n/workspace\n</cwd>",
        paseo_system_prompt: "Agent prompt\n\nDaemon prompt\n\nPlugin one\n\nPlugin two",
      },
    });
    await expect(
      applyPaseoExtensionSystemPromptToLegacyPi(
        actualLaunch.extensionPaths[0]!,
        "Pi project prompt",
      ),
    ).resolves.toBe(
      "Pi project prompt\n\nAgent prompt\n\nDaemon prompt\n\nPlugin one\n\nPlugin two",
    );

    await session.close();
  });

  test("resumes Pi sessions with daemon system prompts appended", async () => {
    const pi = new FakePi();
    const client = createClient(pi);

    await client.resumeSession(
      {
        provider: "pi",
        sessionId: "pi-session-1",
        nativeHandle: "/tmp/native-pi-session",
        metadata: {
          cwd: "/workspace/project",
          model: "openrouter/model-a",
          thinkingOptionId: "high",
          systemPrompt: "Agent prompt",
        },
      },
      {
        daemonAppendSystemPrompt: "Daemon prompt",
        pluginAppendSystemPrompt: ["Plugin one", "Plugin two"],
      },
      { approveProjectResources: true },
    );

    expect(pi.recordedLaunches).toHaveLength(1);
    const actualLaunch = pi.recordedLaunches[0]!;
    expect(actualLaunch).toMatchObject({
      cwd: "/workspace/project",
      session: "/tmp/native-pi-session",
    });
    expect(actualLaunch.extensionPaths).toHaveLength(1);
    expect(actualLaunch.argv).toEqual([
      "pi",
      "--mode",
      "rpc",
      "--approve",
      "--thinking",
      "high",
      "--session",
      "/tmp/native-pi-session",
      "--extension",
      actualLaunch.extensionPaths[0],
    ]);
    await expect(
      runPaseoExtensionBeforeAgentStart(actualLaunch.extensionPaths[0]!, "Pi project prompt"),
    ).resolves.toMatchObject({
      forcedSystemPrompt: undefined,
      sections: {
        paseo_system_prompt: "Agent prompt\n\nDaemon prompt\n\nPlugin one\n\nPlugin two",
      },
    });
  });

  test("updates model and thinking through Pi runtime commands", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.setModelResult = { provider: "openrouter", id: "model-a", name: "Model A" };

    await session.setModel("openrouter/model-a");
    await session.setThinkingOption("high");

    expect(fakeSession.setModelRequests).toEqual([{ provider: "openrouter", modelId: "model-a" }]);
    expect(fakeSession.setThinkingLevelRequests).toEqual(["high"]);
  });

  test.each([
    { requested: "medium", effective: "high", rpcRequest: "medium" },
    { requested: "xhigh", effective: "max", rpcRequest: "xhigh" },
    { requested: null, effective: "high", rpcRequest: "medium" },
  ] as const)(
    "stores Pi's $effective thinking level after requesting $requested",
    async ({ requested, effective, rpcRequest }) => {
      const pi = new FakePi();
      pi.queueSessionSetup((session) => {
        session.state = {
          ...session.state,
          model: RESTRICTED_THINKING_MODEL,
          thinkingLevel: "low",
        };
      });
      const { session } = await createSession(pi);
      onTestFinished(() => session.close());
      const fakeSession = pi.latestSession();
      fakeSession.state = { ...fakeSession.state, thinkingLevel: effective };

      await session.setThinkingOption(requested);

      expect(fakeSession.setThinkingLevelRequests).toEqual([rpcRequest]);
      expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe(effective);
      await expect(session.getRuntimeInfo()).resolves.toEqual({
        provider: "pi",
        sessionId: "pi-session-1",
        model: "kimi-coding/kimi-k3",
        thinkingOptionId: effective,
        modeId: null,
      });
    },
  );

  test("refreshes Pi's thinking level after changing models", async () => {
    const { pi, session } = await createSession();
    onTestFinished(() => session.close());
    const fakeSession = pi.latestSession();
    fakeSession.setModelResult = RESTRICTED_THINKING_MODEL;
    fakeSession.state = { ...fakeSession.state, thinkingLevel: "high" };

    await session.setModel("kimi-coding/kimi-k3");

    expect(fakeSession.setModelRequests).toEqual([{ provider: "kimi-coding", modelId: "kimi-k3" }]);
    expect(session.describePersistence()?.metadata).toEqual({
      cwd: "/tmp/paseo-pi-rpc-test",
      model: "kimi-coding/kimi-k3",
      thinkingOptionId: "high",
    });
    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      model: "kimi-coding/kimi-k3",
      thinkingOptionId: "high",
    });
  });

  test("reports updated Pi thinking state instead of a cached selection", async () => {
    const { pi, session } = await createSession();
    onTestFinished(() => session.close());
    const fakeSession = pi.latestSession();
    fakeSession.state = { ...fakeSession.state, thinkingLevel: "off" };

    await expect(session.getRuntimeInfo()).resolves.toMatchObject({ thinkingOptionId: "off" });
    expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe("off");
  });

  test.each(["high", "off", "max"] as const)(
    "publishes an extension's thinking change to %s before refreshing state",
    async (level) => {
      const { pi, session } = await createSession();
      onTestFinished(() => session.close());
      const changes: AgentStreamEvent[] = [];
      session.subscribe((event) => {
        if (event.type === "thinking_option_changed") {
          expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe(level);
          changes.push(event);
        }
      });
      const runtime = pi.latestSession();
      runtime.state = { ...runtime.state, thinkingLevel: level };
      runtime.emit({ type: "thinking_level_changed", level });

      expect(changes).toEqual([
        { type: "thinking_option_changed", provider: "pi", thinkingOptionId: level },
      ]);
      expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe(level);
      await expect(session.getRuntimeInfo()).resolves.toMatchObject({ thinkingOptionId: level });
    },
  );

  test.each([undefined, null, "invalid", 123])(
    "ignores a thinking change with invalid level %s",
    async (level) => {
      const { pi, session } = await createSession();
      onTestFinished(() => session.close());
      const initialThinking = session.describePersistence()?.metadata?.thinkingOptionId;
      const changes: AgentStreamEvent[] = [];
      session.subscribe((event) => {
        if (event.type === "thinking_option_changed") changes.push(event);
      });

      pi.latestSession().emit({ type: "thinking_level_changed", level });

      expect(changes).toEqual([]);
      expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe(initialThinking);
    },
  );

  test("surfaces state refresh failures after a Pi thinking update", async () => {
    const { pi, session } = await createSession();
    onTestFinished(() => session.close());
    pi.latestSession().getStateError = new Error("Pi state unavailable");

    await expect(session.setThinkingOption("high")).rejects.toThrow("Pi state unavailable");
    expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe("medium");
  });

  test("surfaces state refresh failures after a Pi model update", async () => {
    const { pi, session } = await createSession();
    onTestFinished(() => session.close());
    const fakeSession = pi.latestSession();
    fakeSession.setModelResult = RESTRICTED_THINKING_MODEL;
    fakeSession.getStateError = new Error("Pi state unavailable");

    await expect(session.setModel("kimi-coding/kimi-k3")).rejects.toThrow("Pi state unavailable");
    expect(session.describePersistence()?.metadata?.thinkingOptionId).toBe("medium");
  });

  test("materializes image prompts as text hints for text-only Pi models", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.setModelResult = {
      provider: "openrouter",
      id: "openai/gpt-oss-20b:free",
      name: "OpenAI: gpt-oss-20b (free)",
      input: ["text"],
    };

    await session.setModel("openrouter/openai/gpt-oss-20b:free");
    await session.startTurn([
      { type: "text", text: "Describe this image." },
      { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
    ]);

    let imagePath: string | undefined;
    try {
      expect(fakeSession.prompts).toHaveLength(1);
      const prompt = fakeSession.prompts[0]!;
      expect(prompt.imageCount).toBe(0);
      expect(prompt.message).toContain("Describe this image.");
      expect(prompt.message).not.toContain(ONE_BY_ONE_PNG_BASE64);
      imagePath = prompt.message.match(/\[Image available at: (.+)\]/)?.[1];
      expect(imagePath).toBeTypeOf("string");
      expect(imagePath).toMatch(
        /paseo-attachments(?:-[^\\/]+)?[\\/](?:[^\\/]+[\\/])?[0-9a-f]{64}\.png$/,
      );
      expect(existsSync(imagePath!)).toBe(true);
    } finally {
      if (imagePath) {
        rmSync(imagePath, { force: true });
      }
    }
  });

  test("materializes image prompts when Pi model capabilities are unknown", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();

    await session.startTurn([
      { type: "text", text: "Describe this image." },
      { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
    ]);

    let imagePath: string | undefined;
    try {
      expect(fakeSession.prompts).toHaveLength(1);
      const prompt = fakeSession.prompts[0]!;
      expect(prompt.imageCount).toBe(0);
      expect(prompt.message).toContain("Describe this image.");
      imagePath = prompt.message.match(/\[Image available at: (.+)\]/)?.[1];
      expect(imagePath).toBeTypeOf("string");
      expect(existsSync(imagePath!)).toBe(true);
    } finally {
      if (imagePath) {
        rmSync(imagePath, { force: true });
      }
    }
  });

  test("forwards raw image prompts for vision-capable Pi models", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.setModelResult = {
      provider: "openai",
      id: "gpt-4o",
      name: "GPT-4o",
      input: ["text", "image"],
    };

    await session.setModel("openai/gpt-4o");
    await session.startTurn([
      { type: "text", text: "Describe this image." },
      { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
    ]);

    expect(fakeSession.prompts).toEqual([
      {
        message: "Describe this image.",
        imageCount: 1,
      },
    ]);
  });

  test.each([false, true])(
    "skips redundant text-only materialization when daemon image_paths are present on Pi (vision: %s)",
    async (vision) => {
      const { pi, session } = await createSession();
      const fakeSession = pi.latestSession();
      fakeSession.setModelResult = {
        provider: "test",
        id: vision ? "vision-model" : "text-only-model",
        name: vision ? "Vision" : "Text Only",
        input: vision ? ["text", "image"] : ["text"],
      };
      await session.setModel(`test/${fakeSession.setModelResult.id}`);

      const imagePath = "/uploads/u1/original.png";
      const imagePaths = createImagePathsAttachment([
        { id: "u1", fileName: "original.png", mimeType: "image/png", size: 16, path: imagePath },
      ])!;

      await session.startTurn([
        { type: "text", text: "Inspect original" },
        { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
        imagePaths,
      ]);
      fakeSession.emit({ type: "agent_end", messages: [] });

      const enveloped = envelopeMessage(
        [
          { type: "text", text: "Peer inspect" },
          { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
          imagePaths,
        ],
        { kind: "agent-message", agentId: "peer-1", title: "Peer" },
        "pi-peer-img",
      );
      await session.startTurn(enveloped.prompt);

      const [unwrappedPrompt, envelopedPrompt] = fakeSession.prompts;
      expect(unwrappedPrompt!.imageCount).toBe(vision ? 1 : 0);
      expect(unwrappedPrompt!.message).toContain(imagePaths.text);
      expect(unwrappedPrompt!.message).not.toContain("[Image available at:");

      expect(envelopedPrompt!.imageCount).toBe(vision ? 1 : 0);
      expect(envelopedPrompt!.message).toContain(imagePaths.text);
      expect(envelopedPrompt!.message).not.toContain("[Image available at:");
    },
  );

  test("requests session reload when settings change after Stop retires Pi", async () => {
    const { pi, session } = await createSession();
    try {
      await session.startTurn("hello");
      pi.latestSession().emit({ type: "process_exit", error: "Pi stopped", stopTimedOut: true });

      await expect(session.setModel("openai/gpt-4o")).rejects.toThrow(
        /after its process was stopped/,
      );
      await expect(session.setThinkingOption("high")).rejects.toThrow(
        /after its process was stopped/,
      );
    } finally {
      await session.close();
    }
  });

  test.each([false, true])(
    "closing Pi releases an active turn without publishing a terminal outcome (autonomous=%s)",
    async (autonomous) => {
      const { pi, session, events } = await createSession();
      if (autonomous) {
        pi.latestSession().emit({ type: "agent_start" });
        pi.latestSession().emit({ type: "turn_start" });
      } else {
        await session.startTurn("keep working");
      }
      const before = events.turnLifecycleEvents();

      await session.close();

      expect(pi.latestSession().closeCalls).toBe(1);
      expect(events.turnLifecycleEvents()).toEqual(before);
    },
  );

  test("Pi reports cancellation when shutdown joins a timed-out Stop", async () => {
    const { pi, session, events } = await createSession();
    const { turnId } = await session.startTurn("stop working");
    pi.latestSession().closeOutcome = "stopped";

    await session.close();

    expect(events.turnLifecycleEvents().at(-1)).toEqual({ type: "turn_canceled", turnId });
  });

  test("Pi reports a turn that finishes during shutdown", async () => {
    const { pi, session, events } = await createSession();
    const { turnId } = await session.startTurn("finish working");
    pi.latestSession().closeOutcome = "completed";

    await session.close();

    expect(events.turnLifecycleEvents().at(-1)).toEqual({ type: "turn_completed", turnId });
  });

  test("closing Pi before prompt acknowledgement preserves the unfinished turn", async () => {
    const { pi, session, events } = await createSession();
    pi.latestSession().holdNextPrompt();
    await session.startTurn("keep working");
    expect(pi.latestSession().prompts).toHaveLength(1);
    const before = events.turnLifecycleEvents();

    await session.close();

    expect(events.turnLifecycleEvents()).toEqual(before);
  });

  test("a rejected prompt still fails an open Pi session", async () => {
    const { pi, session, events } = await createSession();
    pi.latestSession().holdNextPrompt();
    await session.startTurn("keep working");

    await pi.latestSession().failHeldPrompt(new Error("Prompt rejected"));

    await expect(events.nextTurnFailure()).resolves.toMatchObject({ error: "Prompt rejected" });
    await session.close();
  });

  test("fails the active turn when the Pi process exits mid-turn", async () => {
    const { pi, session, events } = await createSession();

    await session.startTurn("hello");
    pi.latestSession().emit({ type: "process_exit", error: "Pi exited" });

    await expect(events.nextTurnFailure()).resolves.toMatchObject({
      error: "Pi exited",
    });
  });

  test.each([false, true])(
    "rejects new turns with Reload guidance after the Pi process exits (active: %s)",
    async (active) => {
      const { pi, session, events } = await createSession();
      try {
        if (active) {
          await session.startTurn("before crash");
        }
        const runtime = pi.latestSession();
        runtime.emit({ type: "process_exit", error: "Pi exited" });
        if (active) {
          await expect(events.nextTurnFailure()).resolves.toMatchObject({ error: "Pi exited" });
        }
        const promptCount = runtime.prompts.length;

        for (let attempt = 0; attempt < 2; attempt += 1) {
          await expect(session.startTurn("after crash")).rejects.toThrow(
            "Pi process exited. Reload agent before sending another message.",
          );
        }
        expect(runtime.prompts).toHaveLength(promptCount);
      } finally {
        await session.close();
      }
    },
  );

  test("fails an autonomous turn when the Pi process exits before settlement", async () => {
    const { pi, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    fakeSession.emit({ type: "process_exit", error: "Pi exited" });

    await expect(events.nextTurnFailure()).resolves.toMatchObject({
      error: "Pi exited",
      turnId: AUTONOMOUS_TURN_ID,
    });
    expect(events.turnLifecycleEvents()).toEqual([
      { type: "turn_started", turnId: AUTONOMOUS_TURN_ID },
      { type: "turn_failed", turnId: AUTONOMOUS_TURN_ID },
    ]);
  });

  test("completes locally handled slash commands when agentInvoked is false", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.promptAck = { agentInvoked: false };

    const { turnId: usageTurnId } = await session.startTurn("/usage");
    fakeSession.emit({
      type: "command_output",
      text: "\u001b[38;2;138;138;138mUsage 12%\u001b[39m",
    });

    await flushTurnScheduling();
    const usageCompletion = await events.nextTurnCompletion();
    expect(usageCompletion).toMatchObject({ type: "turn_completed", turnId: usageTurnId });
    expect(events.timelineAndCompletionEvents()).toEqual([
      { type: "timeline", item: { type: "user_message", text: "/usage" } },
      { type: "timeline", item: { type: "assistant_message", text: "Usage 12%" } },
      { type: "turn_completed" },
    ]);

    const { turnId: helloTurnId } = await session.startTurn("hello");
    fakeSession.finishTurn();
    await flushTurnScheduling();
    expect(events.turnCompletedEvents()).toHaveLength(2);
    expect(events.turnCompletedEvents()[1]).toMatchObject({
      type: "turn_completed",
      turnId: helloTurnId,
    });
  });

  test("does not synthesize completion when agentInvoked is true for slash prompts", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.promptAck = { agentInvoked: true };

    const { turnId } = await session.startTurn("/usage");
    await flushTurnScheduling();
    expect(events.turnCompletedEvents()).toHaveLength(0);

    fakeSession.emit({ type: "agent_start" });
    fakeSession.finishTurn();
    await flushTurnScheduling();

    const completion = await events.nextTurnCompletion();
    expect(completion).toMatchObject({ type: "turn_completed", turnId });
    expect(events.turnCompletedEvents()).toHaveLength(1);
  });

  test("probes slash prompts without agentInvoked and surfaces notify output immediately", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    const { turnId } = await session.startTurn("/plan on");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "notify-plan",
      method: "notify",
      message: "Plan mode enabled",
    });

    await flushTurnScheduling();
    const completion = await events.nextTurnCompletion();
    expect(completion).toMatchObject({ type: "turn_completed", turnId });
    expect(events.timelineAndCompletionEvents()).toEqual([
      {
        type: "timeline",
        item: { type: "notification", level: "info", message: "Plan mode enabled" },
      },
      { type: "timeline", item: { type: "user_message", text: "/plan on" } },
      { type: "turn_completed" },
    ]);
  });

  test("surfaces notify requests immediately even when the turn has started", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    const { turnId } = await session.startTurn("/custom-template-cmd");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "notify-buffered",
      method: "notify",
      message: "Shown despite turn start",
    });
    fakeSession.emit({ type: "agent_start" });

    await flushTurnScheduling();
    expect(events.turnCompletedEvents()).toHaveLength(0);
    expect(events.timelineItems()).toEqual([
      { type: "notification", level: "info", message: "Shown despite turn start" },
    ]);

    fakeSession.finishTurn();
    await flushTurnScheduling();
    const completion = await events.nextTurnCompletion();
    expect(completion).toMatchObject({ type: "turn_completed", turnId });
    expect(events.turnCompletedEvents()).toHaveLength(1);
  });

  test("fails slash turns when the no-turn getState barrier errors", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.getStateError = new Error("get_state timed out");

    const { turnId } = await session.startTurn("/local-command on");
    await flushTurnScheduling();

    await expect(events.nextTurnFailure()).resolves.toMatchObject({
      turnId,
      error: "get_state timed out",
    });

    fakeSession.getStateError = null;
    const { turnId: recoveryTurnId } = await session.startTurn("hello");
    fakeSession.finishTurn();
    await flushTurnScheduling();
    await expect(events.nextTurnCompletion()).resolves.toMatchObject({
      type: "turn_completed",
      turnId: recoveryTurnId,
    });
  });

  test("does not probe non-slash prompts when agentInvoked is missing", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    const { turnId } = await session.startTurn("hello");
    await flushTurnScheduling();
    expect(events.turnCompletedEvents()).toHaveLength(0);

    fakeSession.finishTurn();
    await flushTurnScheduling();
    const completion = await events.nextTurnCompletion();
    expect(completion).toMatchObject({ type: "turn_completed", turnId });
    expect(events.turnCompletedEvents()).toHaveLength(1);
  });

  test("emits usage_updated during an active turn and with the turn id at completion", async () => {
    const scheduler = new ManualUsagePollScheduler();
    const { pi, session, events } = await createSession(new FakePi(), scheduler);
    const fakeSession = pi.latestSession();
    fakeSession.stats = {
      tokens: { input: 100, cacheRead: 10, output: 20 },
      cost: 0.01,
      contextUsage: { contextWindow: 200_000, tokens: 130 },
    };

    const { turnId } = await session.startTurn("hello");
    scheduler.poll();
    await flushTurnScheduling();

    expect(events.usageUpdatedEvents()).toHaveLength(1);
    expect(events.usageUpdatedEvents()[0]).not.toHaveProperty("turnId");
    expect(events.usageUpdatedEvents()[0]).toMatchObject({
      type: "usage_updated",
      provider: "pi",
      usage: {
        inputTokens: 100,
        cachedInputTokens: 10,
        outputTokens: 20,
        totalCostUsd: 0.01,
        contextWindowMaxTokens: 200_000,
        contextWindowUsedTokens: 130,
      },
    });

    fakeSession.stats = {
      ...fakeSession.stats,
      contextUsage: { contextWindow: 200_000, tokens: 150 },
    };
    fakeSession.finishTurn();
    await flushTurnScheduling();

    expect(events.usageUpdatedEvents()).toHaveLength(2);
    expect(events.usageUpdatedEvents()[1]).toMatchObject({
      type: "usage_updated",
      provider: "pi",
      turnId,
      usage: expect.objectContaining({ contextWindowUsedTokens: 150 }),
    });
    expect(events.turnCompletedEvents()).toHaveLength(1);
  });

  test("does not re-emit unchanged usage during a turn or at completion", async () => {
    const scheduler = new ManualUsagePollScheduler();
    const { pi, session, events } = await createSession(new FakePi(), scheduler);
    const fakeSession = pi.latestSession();
    fakeSession.stats = { contextUsage: { contextWindow: 200_000, tokens: 130 } };

    await session.startTurn("hello");
    scheduler.poll();
    await flushTurnScheduling();
    scheduler.poll();
    await flushTurnScheduling();
    expect(events.usageUpdatedEvents()).toHaveLength(1);

    fakeSession.finishTurn();
    await flushTurnScheduling();
    expect(events.usageUpdatedEvents()).toHaveLength(1);
    expect(events.turnCompletedEvents()).toHaveLength(1);
  });

  test("poll errors do not fail the turn and final usage still emits", async () => {
    const scheduler = new ManualUsagePollScheduler();
    const { pi, session, events } = await createSession(new FakePi(), scheduler);
    const fakeSession = pi.latestSession();
    fakeSession.stats = { contextUsage: { contextWindow: 200_000, tokens: 130 } };
    fakeSession.getSessionStatsError = new Error("stats unavailable");

    const { turnId } = await session.startTurn("hello");
    scheduler.poll();
    await flushTurnScheduling();
    expect(events.turnCompletedEvents()).toHaveLength(0);
    expect(events.usageUpdatedEvents()).toHaveLength(0);

    fakeSession.getSessionStatsError = null;
    fakeSession.finishTurn();
    await flushTurnScheduling();
    expect(events.turnCompletedEvents()).toHaveLength(1);
    expect(events.usageUpdatedEvents()).toHaveLength(1);
    expect(events.usageUpdatedEvents()[0]).toMatchObject({
      turnId,
      usage: { contextWindowUsedTokens: 130 },
    });
  });

  test("stops scheduling polls after turn completion and close", async () => {
    const scheduler = new ManualUsagePollScheduler();
    const { pi, session } = await createSession(new FakePi(), scheduler);
    const fakeSession = pi.latestSession();
    fakeSession.stats = { contextUsage: { contextWindow: 200_000, tokens: 130 } };

    await session.startTurn("hello");
    expect(scheduler.activePollCount()).toBe(1);
    fakeSession.finishTurn();
    await flushTurnScheduling();
    expect(scheduler.activePollCount()).toBe(0);

    await session.startTurn("second");
    expect(scheduler.activePollCount()).toBe(1);
    await session.close();
    expect(scheduler.activePollCount()).toBe(0);
  });

  test("dedupes unchanged usage across turns and emits when it changes", async () => {
    const scheduler = new ManualUsagePollScheduler();
    const { pi, session, events } = await createSession(new FakePi(), scheduler);
    const fakeSession = pi.latestSession();
    fakeSession.stats = { contextUsage: { contextWindow: 200_000, tokens: 130 } };

    const first = await session.startTurn("first");
    fakeSession.finishTurn();
    await flushTurnScheduling();
    expect(events.usageUpdatedEvents()).toHaveLength(1);
    expect(events.usageUpdatedEvents()[0]).toMatchObject({
      turnId: first.turnId,
      usage: { contextWindowUsedTokens: 130 },
    });

    await session.startTurn("second");
    fakeSession.finishTurn();
    await flushTurnScheduling();
    expect(events.usageUpdatedEvents()).toHaveLength(1);
    expect(events.turnCompletedEvents()).toHaveLength(2);

    fakeSession.stats = { contextUsage: { contextWindow: 200_000, tokens: 160 } };
    const third = await session.startTurn("third");
    fakeSession.finishTurn();
    await flushTurnScheduling();
    expect(events.usageUpdatedEvents()).toHaveLength(2);
    expect(events.usageUpdatedEvents()[1]).toMatchObject({
      turnId: third.turnId,
      usage: { contextWindowUsedTokens: 160 },
    });
  });
});

describe("PiRpcAgentSession steering", () => {
  test("steers a run Pi started by itself instead of refusing it", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    const [started] = events.turnLifecycleEvents();
    // The manager keeps a provider turn id and steers with it.
    const result = await session.steerActiveTurn("join the running work", {
      expectedTurnId: started?.turnId ?? "autonomous-assigned-by-manager",
    });

    expect(started?.turnId).toEqual(expect.any(String));
    expect(result).toEqual({ status: "accepted" });
    expect(fakeSession.steerCalls).toEqual([{ message: "join the running work", imageCount: 0 }]);

    fakeSession.finishAgentRun({
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
      willRetry: false,
    });
    fakeSession.settleTurn();
    await flushTurnScheduling();
    expect(events.turnCompletedEvents()).toEqual([
      expect.objectContaining({ turnId: started?.turnId }),
    ]);
    const idle = await session.steerActiveTurn("after the run", {
      expectedTurnId: started?.turnId ?? "autonomous-assigned-by-manager",
    });
    expect(idle).toEqual({ status: "unavailable" });
  });

  test("steers the active Pi turn and correlates the echoed user message", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();

    const { turnId } = await session.startTurn("fix the tests", {
      clientMessageId: "client-prompt-1",
    });
    const result = await session.steerActiveTurn("steer this turn", {
      expectedTurnId: turnId,
      clientMessageId: "client-steer-1",
    });

    expect(result).toEqual({ status: "accepted" });
    expect(fakeSession.steerCalls).toEqual([{ message: "steer this turn", imageCount: 0 }]);

    fakeSession.finishSubmittedUserMessage({
      id: "entry-steer-1",
      parentId: null,
      text: "steer this turn",
    });

    const userMessages = events.timelineItems().filter((item) => item.type === "user_message");
    expect(userMessages).toEqual([
      {
        type: "user_message",
        text: "steer this turn",
        messageId: "entry-steer-1",
        clientMessageId: "client-steer-1",
      },
    ]);
  });

  test("does not reuse the foreground client ID for a steer without one", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("work", { clientMessageId: "client-prompt-1" });

    await session.steerActiveTurn("steer without a client ID", { expectedTurnId: turnId });
    fakeSession.finishSubmittedUserMessage({
      id: "entry-steer-1",
      parentId: null,
      text: "steer without a client ID",
    });

    expect(events.timelineItems()).toContainEqual({
      type: "user_message",
      text: "steer without a client ID",
      messageId: "entry-steer-1",
    });
  });

  test("keeps multiple steers correlated in admission order", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("work");

    await session.steerActiveTurn("steer one", {
      expectedTurnId: turnId,
      clientMessageId: "client-steer-1",
    });
    await session.steerActiveTurn("steer two", {
      expectedTurnId: turnId,
      clientMessageId: "client-steer-2",
    });

    fakeSession.finishSubmittedUserMessage({ id: "entry-1", parentId: null, text: "steer one" });
    fakeSession.finishSubmittedUserMessage({ id: "entry-2", parentId: null, text: "steer two" });

    const userMessages = events.timelineItems().filter((item) => item.type === "user_message");
    expect(userMessages).toEqual([
      {
        type: "user_message",
        text: "steer one",
        messageId: "entry-1",
        clientMessageId: "client-steer-1",
      },
      {
        type: "user_message",
        text: "steer two",
        messageId: "entry-2",
        clientMessageId: "client-steer-2",
      },
    ]);
  });

  test("reports unavailable when the expected turn is not the active one", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("run");

    const stale = await session.steerActiveTurn("steer", {
      expectedTurnId: "turn-that-ended",
    });
    expect(stale).toEqual({ status: "unavailable" });

    fakeSession.finishTurn();
    await flushTurnScheduling();
    const idle = await session.steerActiveTurn("steer", { expectedTurnId: turnId });
    expect(idle).toEqual({ status: "unavailable" });
    expect(fakeSession.steerCalls).toEqual([]);
  });

  test("keeps slash-command steers on the interrupt fallback", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("run");

    const result = await session.steerActiveTurn("/model", { expectedTurnId: turnId });

    expect(result).toEqual({ status: "unavailable" });
    expect(fakeSession.steerCalls).toEqual([]);
  });

  test("runs a Pi extension command sent mid-turn without interrupting the turn", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.commands = [
      { name: "keepwarm", description: "Keep the cache warm", source: "extension" },
      { name: "skill:review", description: "Review", source: "skill" },
      { name: "fix-tests", description: "Fix tests", source: "prompt" },
    ];
    const { turnId } = await session.startTurn("run");
    await flushTurnScheduling();

    const handler = session.tryHandleOutOfBand("  /keepwarm on 3h ");
    expect(handler).not.toBeNull();
    await handler?.run({ emit: () => {} });
    await flushTurnScheduling();

    expect(fakeSession.prompts).toEqual([
      { message: "run", imageCount: 0 },
      { message: "/keepwarm on 3h", imageCount: 0 },
    ]);
    expect(fakeSession.controlRequests).toEqual([]);
    // Skills, prompt templates and commands Pi doesn't list keep the normal path.
    for (const input of ["/skill:review", "/fix-tests", "/model", "/keepwarmer"]) {
      expect(session.tryHandleOutOfBand(input)).toBeNull();
    }

    fakeSession.finishTurn();
    await events.nextTurnCompletion();
    expect(events.turnLifecycleEvents()).toContainEqual({ type: "turn_completed", turnId });
    expect(session.tryHandleOutOfBand("/keepwarm off")).toBeNull();
  });

  test("reports a mid-turn extension command failure without waiting for its ack", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.commands = [{ name: "keepwarm", description: "Keep warm", source: "extension" }];
    await session.startTurn("run");
    await flushTurnScheduling();
    fakeSession.holdNextPrompt();
    const emitted: AgentStreamEvent[] = [];

    // The handler returns while Pi still runs the command, so Stop stays available.
    await session.tryHandleOutOfBand("/keepwarm on")?.run({ emit: (event) => emitted.push(event) });
    expect(emitted).toEqual([]);
    await fakeSession.failHeldPrompt(new Error("keepwarm exploded"));

    expect(emitted).toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: { type: "assistant_message", text: "[Error] keepwarm exploded" },
      },
    ]);
    expect(fakeSession.controlRequests).toEqual([]);
  });

  test("falls back when the Pi binary lacks the steer RPC", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("run");
    fakeSession.steerError = new Error("Unknown command: steer");

    const result = await session.steerActiveTurn("steer", { expectedTurnId: turnId });

    expect(result).toEqual({ status: "unavailable" });
    expect(fakeSession.steerCalls).toEqual([{ message: "steer", imageCount: 0 }]);
  });

  test("surfaces an ambiguous steer failure without interrupting", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("run");
    fakeSession.steerError = new Error("Pi RPC socket closed");

    await expect(session.steerActiveTurn("steer", { expectedTurnId: turnId })).rejects.toThrow(
      "Pi RPC socket closed",
    );
  });

  test("keeps pending extension UI dialogs open when a steer is accepted", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("work");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "perm-1",
      method: "confirm",
      title: "Allow command?",
    });
    await events.nextPermissionRequest();
    expect(session.getPendingPermissions()).toHaveLength(1);

    const result = await session.steerActiveTurn("answer instead", {
      expectedTurnId: turnId,
      clearPendingPermissions: true,
    });

    expect(result).toEqual({ status: "accepted" });
    expect(fakeSession.extensionUiResponses).toEqual([]);
    expect(session.getPendingPermissions()).toHaveLength(1);

    await session.respondToPermission("perm-1", {
      behavior: "allow",
      selectedActionId: "Yes",
    });
    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "perm-1", response: { confirmed: true } },
    ]);
    expect(session.getPendingPermissions()).toEqual([]);
  });

  test("cancels pending extension UI dialogs on interrupt so abort does not hang or leak", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("work");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-dialog-1",
      method: "editor",
      title: "Edit notes",
    });
    await events.nextPermissionRequest();

    const dialogCancelled = Promise.withResolvers<void>();
    const originalRespond = fakeSession.respondToExtensionUiRequest.bind(fakeSession);
    fakeSession.respondToExtensionUiRequest = (id, response) => {
      originalRespond(id, response);
      if (id === "ui-dialog-1" && response.cancelled === true) {
        dialogCancelled.resolve();
      }
    };
    fakeSession.abort = async () => {
      await dialogCancelled.promise;
    };

    await session.interrupt();

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "ui-dialog-1", response: { cancelled: true } },
    ]);
    expect(session.getPendingPermissions()).toEqual([]);
    await expect(events.nextPermissionResolution()).resolves.toEqual({
      type: "permission_resolved",
      provider: "pi",
      requestId: "ui-dialog-1",
      resolution: { behavior: "deny", message: "Interrupted" },
      turnId,
    });
    await expect(events.nextTurnCancellation()).resolves.toEqual({
      type: "turn_canceled",
      provider: "pi",
      reason: "interrupted",
      turnId,
    });
    expect(await session.canStopRuntime!()).toBe(true);
  });

  test("cancels a dialog that opens while abort is pending without cancelling a subsequent autonomous turn", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("work");

    const lateDialogCancelled = Promise.withResolvers<void>();
    const originalRespond = fakeSession.respondToExtensionUiRequest.bind(fakeSession);
    fakeSession.respondToExtensionUiRequest = (id, response) => {
      originalRespond(id, response);
      if (id === "late-editor" && response.cancelled === true) {
        lateDialogCancelled.resolve();
      }
    };
    fakeSession.abort = async () => {
      fakeSession.emit({
        type: "extension_ui_request",
        id: "late-editor",
        method: "editor",
        title: "Opened during abort",
      });
      await lateDialogCancelled.promise;
    };

    await session.interrupt();

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "late-editor", response: { cancelled: true } },
    ]);
    expect(session.getPendingPermissions()).toEqual([]);
    expect(events.eventTypes()).not.toContain("permission_requested");
    expect(events.eventTypes()).not.toContain("permission_resolved");
    await expect(events.nextTurnCancellation()).resolves.toEqual({
      type: "turn_canceled",
      provider: "pi",
      reason: "interrupted",
      turnId,
    });

    // If a turn finishes naturally during Stop and a fresh autonomous run opens a dialog,
    // that dialog belongs to the new run and must stay open and answerable.
    const abortRelease = Promise.withResolvers<void>();
    const autonomousStarted = Promise.withResolvers<void>();
    fakeSession.abort = async () => {
      fakeSession.finishTurn({ role: "assistant", stopReason: "stop", content: [] });
      fakeSession.emit({ type: "agent_start" });
      fakeSession.emit({ type: "turn_start" });
      fakeSession.emit({
        type: "extension_ui_request",
        id: "next-run-dialog",
        method: "select",
        title: "Next turn choice",
        options: ["Keep"],
      });
      autonomousStarted.resolve();
      await abortRelease.promise;
    };

    await session.startTurn("finishes naturally");
    fakeSession.emit({ type: "agent_start" });
    fakeSession.emit({ type: "turn_start" });
    const stopping = session.interrupt();
    await autonomousStarted.promise;
    abortRelease.resolve();
    await stopping;

    expect(session.getPendingPermissions().map((request) => request.id)).toEqual([
      "next-run-dialog",
    ]);
    await session.respondToPermission("next-run-dialog", {
      behavior: "allow",
      selectedActionId: "Keep",
    });
    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "late-editor", response: { cancelled: true } },
      { id: "next-run-dialog", response: { value: "Keep" } },
    ]);
    expect(session.getPendingPermissions()).toEqual([]);
  });

  test("clears pending extension UI dialogs on unexpected process exit so runtime can be collected", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("work");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-dialog-exit",
      method: "select",
      title: "Choose option",
      options: ["A", "B"],
    });
    await events.nextPermissionRequest();
    fakeSession.getStateError = new Error("Pi RPC process is closed");

    fakeSession.emit({ type: "process_exit", error: "Pi exited unexpectedly" });

    expect(fakeSession.extensionUiResponses).toEqual([]);
    expect(session.getPendingPermissions()).toEqual([]);
    await expect(events.nextPermissionResolution()).resolves.toEqual({
      type: "permission_resolved",
      provider: "pi",
      requestId: "ui-dialog-exit",
      resolution: { behavior: "deny", message: "Pi exited unexpectedly" },
      turnId,
    });
    expect(await session.canStopRuntime!()).toBe(true);
  });

  test("clears pending extension UI dialogs on close without sending cancellation frames", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    await session.startTurn("work");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "ui-dialog-close",
      method: "input",
      title: "Enter value",
    });
    await events.nextPermissionRequest();

    await session.close();

    expect(fakeSession.extensionUiResponses).toEqual([]);
    expect(session.getPendingPermissions()).toEqual([]);
    expect(events.eventTypes()).not.toContain("permission_resolved");
  });

  test("keeps bridged ask_user_question dialog open on steer and cancels it cleanly on interrupt", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("ask me");
    fakeSession.emit({
      type: "tool_execution_start",
      toolCallId: "call-q-1",
      toolName: "ask_user_question",
      args: {
        questions: [
          {
            question: "Pick a color",
            header: "Color",
            options: [
              { label: "Blue", description: "Cool tone" },
              { label: "Red", description: "Warm tone" },
            ],
          },
        ],
      },
    });
    const requested = await events.nextPermissionRequest();
    fakeSession.emit({
      type: "extension_ui_request",
      id: "select-q-1",
      method: "select",
      title: "Pick a color",
      options: ["Blue", "Red", "Other"],
    });

    const steerResult = await session.steerActiveTurn("wait a second", {
      expectedTurnId: turnId,
      clearPendingPermissions: true,
    });
    expect(steerResult).toEqual({ status: "accepted" });
    expect(fakeSession.extensionUiResponses).toEqual([]);
    expect(session.getPendingPermissions().map((request) => request.id)).toEqual([
      requested.request.id,
    ]);

    await session.interrupt();

    expect(fakeSession.extensionUiResponses).toEqual([
      { id: "select-q-1", response: { cancelled: true } },
    ]);
    expect(session.getPendingPermissions()).toEqual([]);
    await expect(events.nextPermissionResolution()).resolves.toEqual({
      type: "permission_resolved",
      provider: "pi",
      requestId: requested.request.id,
      resolution: { behavior: "deny", message: "Interrupted" },
      turnId,
    });
    expect(await session.canStopRuntime!()).toBe(true);
  });

  test("leaves permissions open for a steer without the clearing flag", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const { turnId } = await session.startTurn("work");
    fakeSession.emit({
      type: "extension_ui_request",
      id: "perm-1",
      method: "confirm",
      title: "Allow command?",
    });
    await events.nextPermissionRequest();

    const result = await session.steerActiveTurn("answer instead", { expectedTurnId: turnId });

    expect(result).toEqual({ status: "accepted" });
    expect(fakeSession.extensionUiResponses).toEqual([]);
    expect(session.getPendingPermissions()).toHaveLength(1);
  });

  test("drops pending steer correlation once the turn completes", async () => {
    const { pi, session, events } = await createSession();
    const fakeSession = pi.latestSession();
    const first = await session.startTurn("work");
    await session.steerActiveTurn("stale steer", {
      expectedTurnId: first.turnId,
      clientMessageId: "client-steer-1",
    });
    fakeSession.finishTurn();
    await flushTurnScheduling();

    const second = await session.startTurn("next");
    await session.steerActiveTurn("fresh steer", { expectedTurnId: second.turnId });
    fakeSession.finishSubmittedUserMessage({
      id: "entry-late",
      parentId: null,
      text: "stale steer",
    });

    const userMessages = events.timelineItems().filter((item) => item.type === "user_message");
    expect(userMessages).toEqual([
      { type: "user_message", text: "stale steer", messageId: "entry-late" },
    ]);
  });
});

describe("PiRpcAgentClient", () => {
  test("lists JSONL persisted sessions from configured provider params", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "paseo-pi-sessions-"));
    const cwd = path.join(root, "workspace");
    const otherCwd = path.join(root, "other");
    const sessionsDir = path.join(root, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const sessionFile = path.join(sessionsDir, "20260101_session.jsonl");
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "pi-session-jsonl",
          timestamp: "2026-01-01T00:00:00.000Z",
          cwd,
        }),
        JSON.stringify({
          type: "message",
          id: "entry-1",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: { role: "user", content: "first prompt" },
        }),
        JSON.stringify({
          type: "session_info",
          id: "info-1",
          timestamp: "2026-01-01T00:00:02.000Z",
          name: "Imported Pi session",
        }),
        JSON.stringify({
          type: "message",
          id: "entry-2",
          timestamp: "2026-01-01T00:00:03.000Z",
          message: { role: "user", content: [{ type: "text", text: "last prompt" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      path.join(sessionsDir, "other.jsonl"),
      `${JSON.stringify({ type: "session", version: 3, id: "other", cwd: otherCwd })}\n`,
      "utf8",
    );
    const client = new PiRpcAgentClient({
      logger: pino({ level: "silent" }),
      runtime: new FakePi(),
    });

    await expect(
      client.listImportableSessions({ cwd, providerOptions: { sessionDir: sessionsDir } }),
    ).resolves.toEqual([
      {
        providerHandleId: sessionFile,
        cwd,
        title: "Imported Pi session",
        firstPromptPreview: "first prompt",
        lastPromptPreview: "last prompt",
        lastActivityAt: new Date("2026-01-01T00:00:03.000Z"),
      },
    ]);
  });

  test("lists JSONL persisted sessions from Pi's configured agent directory", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "paseo-pi-default-sessions-"));
    const cwd = path.join(root, "workspace");
    const agentDir = path.join(root, ".pi", "agent");
    const sessionsDir = path.join(agentDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const sessionFile = path.join(sessionsDir, "20260102_session.jsonl");
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "pi-default-session",
          timestamp: "2026-01-02T00:00:00.000Z",
          cwd,
        }),
        JSON.stringify({
          type: "message",
          id: "entry-1",
          timestamp: "2026-01-02T00:00:01.000Z",
          message: { role: "user", content: "default dir prompt" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const client = new PiRpcAgentClient({
      logger: pino({ level: "silent" }),
      runtime: new FakePi(),
      runtimeSettings: {
        env: {
          PI_CODING_AGENT_DIR: agentDir,
        },
      },
    });

    await expect(
      client.listImportableSessions({ cwd, providerOptions: { sessionDir: sessionsDir } }),
    ).resolves.toMatchObject([
      {
        providerHandleId: sessionFile,
        cwd,
        title: "default dir prompt",
        firstPromptPreview: "default dir prompt",
        lastPromptPreview: "default dir prompt",
      },
    ]);
  });

  test.each([
    { name: "Final session name", expectedTitle: "Final session name" },
    { name: "  重构登录模块  ", expectedTitle: "重构登录模块" },
    { name: undefined, expectedTitle: undefined },
    { name: "   ", expectedTitle: undefined },
  ])("imports the native Pi session name: $name", async ({ name, expectedTitle }) => {
    const root = mkdtempSync(path.join(tmpdir(), "paseo-pi-import-name-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const cwd = path.join(root, "workspace");
    mkdirSync(cwd);
    const sessionFile = path.join(root, "session.jsonl");
    const firstPrompt = "The first prompt is not the session name";
    const transcript = `${[
      { type: "session", version: 3, id: "named-session", cwd },
      ...(name?.trim() ? [{ type: "session_info", name: "Older name" }] : []),
      { type: "message", message: { role: "user", content: firstPrompt } },
      { type: "custom", customType: "padding", data: "a".repeat(70 * 1024) },
      { type: "session_info", name },
      { type: "session_info", name: "Generated", autoTitle: true },
      { type: "custom", customType: "padding", data: "b".repeat(270 * 1024) },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n")}\n`;
    writeFileSync(sessionFile, transcript);
    const pi = new FakePi();
    pi.queueSessionSetup((session) => {
      session.state.sessionName = "Generated";
      session.messages = [{ role: "user", content: firstPrompt }];
    });
    const client = new PiRpcAgentClient({ logger: pino({ level: "silent" }), runtime: pi });
    const imported = await client.importSession(
      { providerHandleId: sessionFile, cwd },
      { config: createConfig({ cwd }), storedConfig: createConfig({ cwd }) },
    );
    onTestFinished(() => imported.session.close());

    expect(imported.config.title).toBe(expectedTitle);
    expect(imported.timeline).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ type: "user_message", text: firstPrompt }),
      }),
    ]);
    expect(pi.recordedLaunches).toHaveLength(1);
    expect(pi.latestSession().sessionNameRequests).toEqual([]);
    expect(readFileSync(sessionFile, "utf8")).toBe(transcript);
  });

  test("imports JSONL sessions with the recorded model and thinking level", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "paseo-pi-import-config-"));
    const cwd = path.join(root, "workspace");
    const sessionsDir = path.join(root, "sessions");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    const sessionFile = path.join(sessionsDir, "20260103_session.jsonl");
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "pi-import-session",
          timestamp: "2026-01-03T00:00:00.000Z",
          cwd,
        }),
        JSON.stringify({
          type: "message",
          id: "entry-1",
          timestamp: "2026-01-03T00:00:01.000Z",
          message: { role: "user", content: "first prompt" },
        }),
        JSON.stringify({
          type: "model_change",
          id: "model-1",
          timestamp: "2026-01-03T00:00:02.000Z",
          provider: "openrouter",
          modelId: "anthropic/claude-sonnet-4.5",
        }),
        JSON.stringify({
          type: "thinking_level_change",
          id: "thinking-1",
          timestamp: "2026-01-03T00:00:03.000Z",
          thinkingLevel: "high",
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const pi = new FakePi();
    pi.queueSessionSetup((session) => {
      session.state.model = {
        ...RESTRICTED_THINKING_MODEL,
        provider: "openrouter",
        id: "anthropic/claude-sonnet-4.5",
      };
      session.state.thinkingLevel = "high";
    });
    const client = new PiRpcAgentClient({
      logger: pino({ level: "silent" }),
      runtime: pi,
    });

    const imported = await client.importSession(
      { providerHandleId: sessionFile, cwd },
      {
        config: createConfig({ cwd }),
        storedConfig: createConfig({ cwd }),
        launchContext: { approveProjectResources: true },
      },
    );

    const actualLaunch = pi.recordedLaunches[0]!;
    expect(actualLaunch.extensionPaths).toHaveLength(1);
    expect(actualLaunch.argv).toEqual([
      "pi",
      "--mode",
      "rpc",
      "--approve",
      "--thinking",
      "high",
      "--session",
      sessionFile,
      "--extension",
      actualLaunch.extensionPaths[0],
    ]);
    expect(imported.config).toMatchObject({
      provider: "pi",
      cwd,
      model: "openrouter/anthropic/claude-sonnet-4.5",
      thinkingOptionId: "high",
    });
    expect(imported.persistence.metadata).toMatchObject({
      provider: "pi",
      cwd,
      model: "openrouter/anthropic/claude-sonnet-4.5",
      thinkingOptionId: "high",
    });
  });

  test("discovers models from a short-lived Pi session in the requested cwd", async () => {
    const pi = new FakePi();
    const client = createClient(pi);
    const catalogPromise = client.fetchCatalog({
      scope: "workspace",
      cwd: "/workspace/with-extension",
      force: false,
    });
    pi.latestSession().models = [
      {
        provider: "openrouter",
        id: "google/gemini-2.5-flash-lite",
        name: "google/gemini-2.5-flash-lite",
        reasoning: true,
      },
    ];

    await expect(catalogPromise).resolves.toMatchObject({
      models: [
        {
          provider: "pi",
          id: "openrouter/google/gemini-2.5-flash-lite",
          label: "gemini-2.5-flash-lite",
          defaultThinkingOptionId: "medium",
        },
      ],
      modes: [],
    });
    expect(pi.recordedLaunches[0]).toMatchObject({ cwd: "/workspace/with-extension" });
    expect(pi.recordedLaunches[0]?.argv).not.toContain("--approve");
  });

  test("marks the model Pi resolves from its own settings as the catalog default", async () => {
    const pi = new FakePi();
    const unconfigured = { provider: "openai", id: "gpt-4", name: "GPT-4", reasoning: false };
    const configured = { provider: "zai", id: "glm-5.3", name: "GLM-5.3", reasoning: true };
    pi.queueSessionSetup((session) => {
      session.models = [unconfigured, configured];
      session.state = { ...session.state, model: configured };
    });

    const catalog = await createClient(pi).fetchCatalog({
      scope: "workspace",
      cwd: "/workspace/project",
      force: false,
    });

    expect(catalog.models.filter((model) => model.isDefault).map((model) => model.id)).toEqual([
      "zai/glm-5.3",
    ]);
  });

  test("honors per-model Pi thinking maps and clamps the catalog default upward", async () => {
    const pi = new FakePi();
    pi.queueSessionSetup((session) => {
      session.models = [RESTRICTED_THINKING_MODEL];
    });
    const client = createClient(pi);

    const catalog = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/workspace/project",
      force: false,
    });

    expect(catalog.models).toEqual([
      {
        provider: "pi",
        id: "kimi-coding/kimi-k3",
        label: "Kimi K3",
        description: "kimi-coding/kimi-k3",
        metadata: { provider: "kimi-coding", modelId: "kimi-k3" },
        thinkingOptions: [
          { id: "low", label: "Low", description: "Faster reasoning" },
          { id: "high", label: "High", description: "Deeper reasoning", isDefault: true },
          { id: "max", label: "Max", description: "Extreme reasoning" },
        ],
        defaultThinkingOptionId: "high",
      },
    ]);
  });

  test.each<PiThinkingCatalogCase>([
    {
      name: "no thinking map",
      model: { ...RESTRICTED_THINKING_MODEL, thinkingLevelMap: undefined },
      optionIds: ["off", "minimal", "low", "medium", "high"],
      defaultThinkingOptionId: "medium",
    },
    {
      name: "a partial thinking map",
      model: {
        ...RESTRICTED_THINKING_MODEL,
        thinkingLevelMap: { minimal: null, medium: null, xhigh: "extra-high", max: null },
      },
      optionIds: ["off", "low", "high", "xhigh"],
      defaultThinkingOptionId: "high",
    },
    {
      name: "explicitly mapped extended levels",
      model: {
        ...RESTRICTED_THINKING_MODEL,
        thinkingLevelMap: { xhigh: "extra-high", max: "maximum" },
      },
      optionIds: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      defaultThinkingOptionId: "medium",
    },
    {
      name: "only lower thinking levels",
      model: {
        ...RESTRICTED_THINKING_MODEL,
        thinkingLevelMap: { medium: null, high: null },
      },
      optionIds: ["off", "minimal", "low"],
      defaultThinkingOptionId: "low",
    },
    {
      name: "a non-reasoning model",
      model: { ...RESTRICTED_THINKING_MODEL, reasoning: false },
      optionIds: undefined,
      defaultThinkingOptionId: undefined,
    },
    {
      name: "no supported thinking levels",
      model: {
        ...RESTRICTED_THINKING_MODEL,
        thinkingLevelMap: {
          ...RESTRICTED_THINKING_MODEL.thinkingLevelMap,
          low: null,
          high: null,
          max: null,
        },
      },
      optionIds: [],
      defaultThinkingOptionId: "off",
    },
  ])(
    "resolves Pi thinking options for $name",
    async ({ model, optionIds, defaultThinkingOptionId }) => {
      const pi = new FakePi();
      pi.queueSessionSetup((session) => {
        session.models = [model];
      });
      const catalog = await createClient(pi).fetchCatalog({
        scope: "workspace",
        cwd: "/workspace/project",
        force: false,
      });

      expect(catalog.models).toHaveLength(1);
      const thinkingOptions = catalog.models[0]?.thinkingOptions;
      expect(thinkingOptions?.map((option) => option.id)).toEqual(optionIds);
      expect(catalog.models[0]?.defaultThinkingOptionId).toBe(defaultThinkingOptionId);
      expect(
        thinkingOptions?.filter((option) => option.isDefault).map((option) => option.id),
      ).toEqual(optionIds?.filter((id) => id === defaultThinkingOptionId));
    },
  );

  test("lists no draft controls without starting a Pi session", async () => {
    const pi = new FakePi();
    const client = createClient(pi);

    await expect(
      client.listControls(createConfig({ model: "openrouter/test/model" })),
    ).resolves.toEqual({ controls: [], options: {} });

    expect(pi.recordedLaunches).toHaveLength(0);
  });

  test("maps extension, prompt, and skill commands to Paseo slash commands", async () => {
    const { pi, session } = await createSession();
    pi.latestSession().commands = [
      { name: "review", description: "Review changes", source: "extension" },
      { name: "fix-tests", description: "Fix tests", source: "prompt" },
      { name: "skill:docs", description: "Read docs", source: "skill" },
    ];

    await expect(session.listCommands()).resolves.toEqual([
      {
        name: "compact",
        description: "Manually compact the session context",
        argumentHint: "[instructions]",
        kind: "command",
      },
      {
        name: "autocompact",
        description: "Toggle automatic context compaction",
        argumentHint: "[on|off|toggle]",
        kind: "command",
      },
      { name: "review", description: "Review changes", argumentHint: "", kind: "command" },
      { name: "fix-tests", description: "Fix tests", argumentHint: "", kind: "command" },
      { name: "skill:docs", description: "Read docs", argumentHint: "", kind: "skill" },
    ]);
  });

  test("hides internal Paseo extension commands from Paseo slash commands", async () => {
    const { pi, session } = await createSession();
    const extensionPath = pi.recordedLaunches[0]!.extensionPaths![0]!;
    const loaded = await loadPaseoExtensionListeners(extensionPath, null);
    expect(loaded.commands.length).toBeGreaterThan(0);

    pi.latestSession().commands = [
      ...loaded.commands.map((name) => ({
        name,
        description: `Internal Paseo ${name} bridge`,
        source: "extension" as const,
      })),
      { name: "review", description: "Review changes", source: "extension" },
      { name: "fix-tests", description: "Fix tests", source: "prompt" },
      { name: "skill:docs", description: "Read docs", source: "skill" },
    ];

    const commands = await session.listCommands();
    const names = commands.map((command) => command.name);
    expect(names).toEqual(["compact", "autocompact", "review", "fix-tests", "skill:docs"]);
    for (const internalCommand of loaded.commands) {
      expect(names).not.toContain(internalCommand);
    }
  });

  test("keeps user prompt commands whose name matches an internal Paseo extension command", async () => {
    const { pi, session } = await createSession();
    pi.latestSession().commands = [
      {
        name: "paseo_tree",
        description: "Internal Paseo tree navigation bridge",
        source: "extension",
      },
      { name: "paseo_tree", description: "User tree prompt", source: "prompt" },
    ];

    await expect(session.listCommands()).resolves.toContainEqual({
      name: "paseo_tree",
      description: "User tree prompt",
      argumentHint: "",
      kind: "command",
    });
  });

  test("lists Pi compact even when RPC get_commands omits built-in slash commands", async () => {
    const { pi, session } = await createSession();
    pi.latestSession().commands = [
      { name: "review", description: "Review changes", source: "extension" },
    ];

    await expect(session.listCommands()).resolves.toContainEqual({
      name: "compact",
      description: "Manually compact the session context",
      argumentHint: "[instructions]",
      kind: "command",
    });
    await expect(session.listCommands()).resolves.toContainEqual({
      name: "autocompact",
      description: "Toggle automatic context compaction",
      argumentHint: "[on|off|toggle]",
      kind: "command",
    });
  });

  test("preserves known argument hints when RPC get_commands returns built-in slash commands", async () => {
    const { pi, session } = await createSession();
    pi.latestSession().commands = [
      { name: "compact", description: "Compact from RPC", source: "extension" },
      { name: "autocompact", description: "Auto compact from RPC", source: "extension" },
    ];

    await expect(session.listCommands()).resolves.toEqual([
      {
        name: "compact",
        description: "Compact from RPC",
        argumentHint: "[instructions]",
        kind: "command",
      },
      {
        name: "autocompact",
        description: "Auto compact from RPC",
        argumentHint: "[on|off|toggle]",
        kind: "command",
      },
    ]);
  });

  test("executes Pi compact through RPC instead of prompt text", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    const handler = (session as AgentSession).tryHandleOutOfBand?.("/compact focus on tests");
    expect(handler?.settlesOnReturn).toBe(true);
    const events: AgentStreamEvent[] = [];

    expect(handler).not.toBeNull();
    await handler?.run({ emit: (event) => events.push(event) });

    expect(fakeSession.compactRequests).toEqual([{ customInstructions: "focus on tests" }]);
    expect(fakeSession.prompts).toEqual([]);
    expect(events).toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: { type: "compaction", status: "loading", trigger: "manual" },
      },
      {
        type: "timeline",
        provider: "pi",
        item: { type: "compaction", status: "completed", trigger: "manual" },
      },
    ]);
  });

  test.each([
    { outcome: "successful", error: null },
    { outcome: "failed", error: new Error("summarizer failed") },
  ])("waits for $outcome manual compaction before sending a new prompt", async ({ error }) => {
    const { pi, session, events } = await createSession();
    onTestFinished(() => session.close());
    const fakeSession = pi.latestSession();
    fakeSession.compactError = error;
    const compactionFinished = Promise.withResolvers<void>();
    fakeSession.compactCompletion = compactionFinished.promise;
    const handler = session.tryHandleOutOfBand("/compact");
    const compaction = handler!.run({ emit: () => {} });

    const { turnId } = await session.startTurn("continue after compaction");
    await flushTurnScheduling();
    expect(fakeSession.compactRequests).toEqual([{}]);
    expect(fakeSession.prompts).toEqual([]);

    compactionFinished.resolve();
    await compaction;
    await flushTurnScheduling();
    expect(fakeSession.prompts).toEqual([{ message: "continue after compaction", imageCount: 0 }]);

    fakeSession.finishTurn();
    await events.nextTurnCompletion();
    expect(events.turnLifecycleEvents()).toContainEqual({ type: "turn_completed", turnId });
    expect(events.eventTypes()).not.toContain("turn_failed");
  });

  test("sends a prompt waiting on compaction when an extension adds context as compaction ends", async () => {
    const { pi, session, events } = await createSession();
    onTestFinished(() => session.close());
    const fakeSession = pi.latestSession();
    const compactionFinished = Promise.withResolvers<void>();
    fakeSession.compactCompletion = compactionFinished.promise;
    const handler = session.tryHandleOutOfBand("/compact");
    const compaction = handler!.run({ emit: () => {} });
    const { turnId } = await session.startTurn("continue after compaction");
    await flushTurnScheduling();

    // A session_compact handler calling pi.sendMessage() while Pi is idle appends the message
    // before Pi answers the compact request.
    fakeSession.emit({
      type: "message_end",
      message: { role: "custom", display: false, content: [{ type: "text", text: "Context" }] },
    });
    compactionFinished.resolve();
    await compaction;
    await flushTurnScheduling();
    expect(fakeSession.prompts).toEqual([{ message: "continue after compaction", imageCount: 0 }]);
    expect(events.turnLifecycleEvents()).toEqual([]);

    fakeSession.finishTurn();
    expect(await events.nextTurnCompletion()).toMatchObject({ type: "turn_completed", turnId });
  });

  test.each(["interrupt", "close"] as const)(
    "does not send a prompt waiting on compaction after %s",
    async (action) => {
      const { pi, session } = await createSession();
      onTestFinished(() => session.close());
      const fakeSession = pi.latestSession();
      const compactionFinished = Promise.withResolvers<void>();
      fakeSession.compactCompletion = compactionFinished.promise;
      const handler = session.tryHandleOutOfBand("/compact");
      const compaction = handler!.run({ emit: () => {} });

      await session.startTurn("do not send this prompt");
      await session[action]();
      compactionFinished.resolve();
      await compaction;
      await flushTurnScheduling();

      expect(fakeSession.prompts).toEqual([]);
    },
  );

  test("does not send a prompt when compaction finishes during interruption", async () => {
    const { pi, session, events } = await createSession();
    onTestFinished(() => session.close());
    const fakeSession = pi.latestSession();
    const compactionFinished = Promise.withResolvers<void>();
    fakeSession.compactCompletion = compactionFinished.promise;
    const clearQueueFinished = Promise.withResolvers<void>();
    fakeSession.clearQueueCompletion = clearQueueFinished.promise;
    const handler = session.tryHandleOutOfBand("/compact");
    const compaction = handler!.run({ emit: () => {} });
    const { turnId } = await session.startTurn("do not send this prompt");

    const interruption = session.interrupt();
    compactionFinished.resolve();
    await compaction;
    await flushTurnScheduling();
    expect(fakeSession.controlRequests).toEqual(["clear_queue"]);
    expect(fakeSession.prompts).toEqual([]);

    clearQueueFinished.resolve();
    await interruption;
    expect(events.turnLifecycleEvents()).toEqual([{ type: "turn_canceled", turnId }]);
    expect(fakeSession.prompts).toEqual([]);
  });

  test("closes Pi compact loading marker when RPC rejects after compaction starts", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.emitCompactEnd = false;
    fakeSession.compactError = new Error("summarizer failed");
    const handler = (session as AgentSession).tryHandleOutOfBand?.("/compact");
    const events: AgentStreamEvent[] = [];

    expect(handler).not.toBeNull();
    await handler?.run({ emit: (event) => events.push(event) });

    expect(events).toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: { type: "compaction", status: "loading", trigger: "manual" },
      },
      {
        type: "timeline",
        provider: "pi",
        item: { type: "compaction", status: "completed", trigger: "manual" },
      },
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "assistant_message",
          text: "[Error] Failed to compact context: summarizer failed",
        },
      },
    ]);
  });

  test("executes Pi autocompact through RPC instead of prompt text", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    const handler = (session as AgentSession).tryHandleOutOfBand?.("/autocompact off");
    const events: AgentStreamEvent[] = [];

    expect(handler).not.toBeNull();
    await handler?.run({ emit: (event) => events.push(event) });

    expect(fakeSession.setAutoCompactionRequests).toEqual([false]);
    expect(fakeSession.prompts).toEqual([]);
    expect(events).toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: { type: "assistant_message", text: "Auto-compaction disabled." },
      },
    ]);
  });

  test("rejects unknown Pi autocompact mode instead of toggling", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    const handler = (session as AgentSession).tryHandleOutOfBand?.("/autocompact banana");
    const events: AgentStreamEvent[] = [];

    expect(handler).not.toBeNull();
    await handler?.run({ emit: (event) => events.push(event) });

    expect(fakeSession.setAutoCompactionRequests).toEqual([]);
    expect(events).toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "assistant_message",
          text: "[Error] Usage: /autocompact [on|off|toggle]",
        },
      },
    ]);
  });

  test("toggles Pi autocompact through current RPC state", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    fakeSession.state.autoCompactionEnabled = false;
    const handler = (session as AgentSession).tryHandleOutOfBand?.("/autocompact");
    const events: AgentStreamEvent[] = [];

    expect(handler).not.toBeNull();
    await handler?.run({ emit: (event) => events.push(event) });

    expect(fakeSession.setAutoCompactionRequests).toEqual([true]);
    expect(events).toContainEqual({
      type: "timeline",
      provider: "pi",
      item: { type: "assistant_message", text: "Auto-compaction enabled." },
    });
  });

  test("rejects Pi autocompact toggle when current RPC state is unavailable", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    delete fakeSession.state.autoCompactionEnabled;
    const handler = (session as AgentSession).tryHandleOutOfBand?.("/autocompact");
    const events: AgentStreamEvent[] = [];

    expect(handler).not.toBeNull();
    await handler?.run({ emit: (event) => events.push(event) });

    expect(fakeSession.setAutoCompactionRequests).toEqual([]);
    expect(events).toEqual([
      {
        type: "timeline",
        provider: "pi",
        item: {
          type: "assistant_message",
          text: "[Error] Auto-compaction state is unavailable. Use /autocompact on or /autocompact off.",
        },
      },
    ]);
  });

  test("rewinds conversation through the Pi tree navigation bridge", async () => {
    const { pi, session, events } = await createSession();
    pi.latestSession().treeUserEntries = [
      { id: "entry-1", parentId: null, text: "first prompt" },
      { id: "entry-3", parentId: "entry-2", text: "second prompt" },
    ];
    pi.latestSession().historyUserEntries = pi.latestSession().treeUserEntries;

    await session.startTurn("first prompt");
    pi.latestSession().finishTurn({ role: "assistant", content: [] });
    await events.nextTurnCompletion();

    await session.revertConversation?.({ messageId: "entry-1" });

    expect(rewindCapabilities(session.capabilities)).toEqual({
      supportsRewindConversation: true,
      supportsRewindFiles: false,
      supportsRewindBoth: false,
    });
    expect(pi.latestSession().treeNavigationRequests).toEqual(["entry-1"]);
  });

  test("rewinds a row whose Pi entry compaction summarized away", async () => {
    const { pi, session } = await createSession();
    const fakeSession = pi.latestSession();
    // Compaction summarized entry-1, so the replayed branch starts at entry-3.
    fakeSession.treeUserEntries = [
      { id: "entry-1", parentId: null, text: "first prompt" },
      { id: "entry-3", parentId: "entry-2", text: "second prompt" },
    ];
    fakeSession.historyUserEntries = [
      { id: "entry-3", parentId: "entry-2", text: "second prompt" },
    ];

    await session.revertConversation?.({ messageId: "entry-1" });

    expect(fakeSession.treeNavigationRequests).toEqual(["entry-1"]);
  });

  test("injects MCP servers without replacing the Pi global MCP config", async () => {
    const agentDir = mkdtempSync(path.join(tmpdir(), "paseo-pi-agent-"));
    onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
    writeFileSync(
      path.join(agentDir, "mcp.json"),
      JSON.stringify({
        settings: { toolPrefix: "none", disableProxyTool: true },
        "mcp-servers": {
          "brave-search": {
            url: "https://example.com/mcp/brave",
            directTools: ["brave_llm_context"],
          },
        },
      }),
    );
    const pi = new FakePi();
    pi.queueCommands([
      {
        name: "mcp",
        description: "Show MCP server status",
        source: "extension",
        sourceInfo: { source: "npm:pi-mcp-adapter" },
      },
    ]);
    const client = createClient(pi);

    const session = await client.createSession(
      createConfig({
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          },
          localSecret: {
            type: "stdio",
            command: "node",
            args: ["secret-server.js"],
            env: { SECRET_NUMBER: "314159" },
          },
        },
      }),
      { env: { PI_CODING_AGENT_DIR: agentDir } },
    );

    expect(pi.recordedLaunches).toHaveLength(2);
    expect(pi.recordedLaunches[0]).toMatchObject({
      cwd: "/tmp/paseo-pi-rpc-test",
      mcpConfigPath: undefined,
    });
    expect(pi.recordedLaunches[0]!.extensionPaths).toHaveLength(1);
    const actualLaunch = pi.recordedLaunches[1]!;
    expect(actualLaunch.extensionPaths).toHaveLength(1);
    expect(actualLaunch.argv).toEqual([
      "pi",
      "--mode",
      "rpc",
      "--mcp-config",
      actualLaunch.mcpConfigPath,
      "--extension",
      actualLaunch.extensionPaths[0],
    ]);
    expect(session.capabilities.supportsMcpServers).toBe(true);

    const configPath = actualLaunch.mcpConfigPath;
    expect(configPath).toEqual(expect.any(String));
    const injectedConfig = JSON.parse(readUtf8File(configPath!)) as {
      mcpServers: Record<string, unknown>;
    };
    expect(injectedConfig).toEqual({
      settings: { toolPrefix: "none", disableProxyTool: true },
      mcpServers: {
        "brave-search": {
          url: "https://example.com/mcp/brave",
          directTools: ["brave_llm_context"],
        },
        paseo: {
          url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          auth: false,
          oauth: false,
        },
        localSecret: {
          command: "node",
          args: ["secret-server.js"],
          env: { SECRET_NUMBER: "314159" },
        },
      },
    });

    await session.close();
    expect(existsSync(configPath!)).toBe(false);
  });

  test("reports the path of a malformed Pi global MCP config", async () => {
    const agentDir = mkdtempSync(path.join(tmpdir(), "paseo-pi-agent-"));
    onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
    const configPath = path.join(agentDir, "mcp.json");
    writeFileSync(configPath, "{ invalid");
    const pi = new FakePi();
    pi.queueCommands([{ name: "mcp", source: "extension" }]);
    const client = createClient(pi);

    await expect(
      client.createSession(
        createConfig({
          mcpServers: {
            paseo: { type: "http", url: "http://127.0.0.1:6767/_internal/mcp/agents" },
          },
        }),
        { env: { PI_CODING_AGENT_DIR: agentDir } },
      ),
    ).rejects.toThrow(`Failed to parse Pi MCP config: ${configPath}`);
  });

  test("registers MCP servers through Pi's built-in MCP when pi-mcp-adapter is not loaded", async () => {
    const pi = new FakePi();
    pi.queueCommands([
      {
        name: "mcp",
        source: "extension",
        sourceInfo: { path: "builtin:mcp", source: "builtin" },
      },
    ]);
    const session = await createClient(pi).createSession(
      createConfig({
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
            headers: { Authorization: "Bearer token" },
          },
          local: { type: "stdio", command: "node", args: ["server.js"], env: { KEY: "`${x}`" } },
        },
      }),
    );

    expect(session.capabilities.supportsMcpServers).toBe(true);
    expect(pi.recordedLaunches).toHaveLength(1);
    const actualLaunch = pi.recordedLaunches[0]!;
    expect(actualLaunch.argv).not.toContain("--mcp-config");
    const extensionPath = actualLaunch.extensionPaths[0]!;
    expect(await readRegisteredMcpServers(extensionPath)).toEqual({
      paseo: {
        url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
        headers: { Authorization: "Bearer token" },
      },
      local: { command: "node", args: ["server.js"], env: { KEY: "`${x}`" } },
    });

    await session.close();
    expect(existsSync(extensionPath)).toBe(false);
  });

  test("registers the resumed session's MCP servers through Pi's built-in MCP", async () => {
    const pi = new FakePi();
    const client = createClient(pi);
    const original = await client.createSession(createConfig());
    const persistence = original.describePersistence()!;
    await original.close();

    pi.queueCommands([{ name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp" } }]);
    const session = await client.resumeSession(persistence, {
      mcpServers: {
        paseo: {
          type: "http",
          url: "http://127.0.0.1:7777/_internal/mcp/agents?callerAgentId=agent-2",
        },
      },
    });
    onTestFinished(() => session.close());

    expect(session.capabilities.supportsMcpServers).toBe(true);
    expect(pi.recordedLaunches).toHaveLength(2);
    const actualLaunch = pi.recordedLaunches[1]!;
    expect(actualLaunch.session).toBe(persistence.nativeHandle);
    expect(actualLaunch.argv).not.toContain("--mcp-config");
    expect(await readRegisteredMcpServers(actualLaunch.extensionPaths[0]!)).toEqual({
      paseo: {
        url: "http://127.0.0.1:7777/_internal/mcp/agents?callerAgentId=agent-2",
      },
    });
  });

  test("uses pi-mcp-adapter when it replaces Pi's built-in MCP", async () => {
    const agentDir = mkdtempSync(path.join(tmpdir(), "paseo-pi-agent-"));
    onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
    const pi = new FakePi();
    pi.queueCommands([
      { name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp" } },
      { name: "mcp:1", source: "extension", sourceInfo: { source: "npm:pi-mcp-adapter" } },
    ]);
    const session = await createClient(pi).createSession(
      createConfig({
        mcpServers: { paseo: { type: "http", url: "http://127.0.0.1:6767/_internal/mcp/agents" } },
      }),
      { env: { PI_CODING_AGENT_DIR: agentDir } },
    );
    onTestFinished(() => session.close());

    const actualLaunch = pi.recordedLaunches[1]!;
    expect(actualLaunch.argv).toContain("--mcp-config");
    expect(await readRegisteredMcpServers(actualLaunch.extensionPaths[0]!)).toEqual({});
  });

  test.each([
    { name: "legacy", config: { type: "sse" as const, url: "https://example.com/sse" } },
    { name: "foo.bar", config: { type: "http" as const, url: "https://example.com/mcp" } },
  ])("rejects $name, which Pi's built-in MCP cannot register", async ({ name, config }) => {
    const pi = new FakePi();
    pi.queueCommands([{ name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp" } }]);

    await expect(
      createClient(pi).createSession(createConfig({ mcpServers: { [name]: config } })),
    ).rejects.toThrow(name);
    expect(pi.recordedLaunches).toHaveLength(1);
    expect(pi.latestSession().closeCalls).toBe(1);
    expect(existsSync(pi.recordedLaunches[0]!.extensionPaths![0]!)).toBe(false);
  });

  test("does not pass MCP config when pi-mcp-adapter is not loaded", async () => {
    const pi = new FakePi();
    pi.queueCommands([]);
    const client = createClient(pi);

    const session = await client.createSession(
      createConfig({
        mcpServers: {
          paseo: {
            type: "http",
            url: "http://127.0.0.1:6767/_internal/mcp/agents?callerAgentId=agent-1",
          },
        },
      }),
    );

    expect(pi.recordedLaunches).toHaveLength(1);
    expect(pi.recordedLaunches[0]?.argv).not.toContain("--approve");
    const actualLaunch = pi.recordedLaunches[0]!;
    expect(actualLaunch.extensionPaths).toHaveLength(1);
    expect(actualLaunch.argv).toEqual([
      "pi",
      "--mode",
      "rpc",
      "--extension",
      actualLaunch.extensionPaths[0],
    ]);
    expect(actualLaunch.mcpConfigPath).toBeUndefined();
    expect(session.capabilities.supportsMcpServers).toBe(false);
  });

  test("skips registerMcpServer cleanly in paseo-integration.mjs when absent on older Pi", async () => {
    const pi = new FakePi();
    pi.queueCommands([
      {
        name: "mcp",
        source: "extension",
        sourceInfo: { path: "builtin:mcp", source: "builtin" },
      },
    ]);
    const session = await createClient(pi).createSession(
      createConfig({
        mcpServers: {
          paseo: { type: "http", url: "http://127.0.0.1:6767/mcp/agents?callerAgentId=agent-1" },
        },
      }),
    );
    onTestFinished(() => session.close());

    const extensionPath = pi.recordedLaunches[0]!.extensionPaths![0]!;
    const loaded = await loadPaseoExtensionListeners(extensionPath, null);
    expect(loaded.listeners.has("session_start")).toBe(true);
    expect(loaded.commands).toEqual(["paseo_capture_entries", "paseo_tree"]);
  });

  test("launches built-in MCP sessions in one process across create, resume, and distinct worktrees", async () => {
    const pi = new FakePi();
    const builtinCommands = [
      { name: "mcp", source: "extension" as const, sourceInfo: { path: "builtin:mcp" } },
    ];
    pi.queueCommands(builtinCommands);
    pi.queueCommands(builtinCommands);
    pi.queueCommands(builtinCommands);
    const client = createClient(pi);
    const mcpServers = {
      paseo: { type: "http" as const, url: "http://127.0.0.1:6767/mcp/agents" },
    };

    const first = await client.createSession(createConfig({ cwd: "/tmp/paseo-wt-1", mcpServers }), {
      env: { PASEO_AGENT_ID: "agent-1", PASEO_WORKSPACE_ID: "ws-1" },
    });
    onTestFinished(() => first.close());
    const persistence = first.describePersistence()!;
    const resumed = await client.resumeSession(
      persistence,
      { mcpServers },
      { env: { PASEO_AGENT_ID: "agent-1", PASEO_WORKSPACE_ID: "ws-1" } },
    );
    onTestFinished(() => resumed.close());
    const second = await client.createSession(
      createConfig({ cwd: "/tmp/paseo-wt-2", mcpServers }),
      { env: { PASEO_AGENT_ID: "agent-2", PASEO_WORKSPACE_ID: "ws-2" } },
    );
    onTestFinished(() => second.close());

    expect(pi.recordedLaunches).toHaveLength(3);
    expect(first.capabilities.supportsMcpServers).toBe(true);
    expect(resumed.capabilities.supportsMcpServers).toBe(true);
    expect(second.capabilities.supportsMcpServers).toBe(true);
    for (const launch of pi.recordedLaunches) {
      expect(launch.mcpConfigPath).toBeUndefined();
    }
  });

  test.each([
    { name: "legacy", config: { type: "sse" as const, url: "https://example.com/sse" } },
    { name: "foo.bar", config: { type: "http" as const, url: "https://example.com/mcp" } },
  ])(
    "allows $name when pi-mcp-adapter is active after deferred built-in validation",
    async ({ name, config }) => {
      const agentDir = mkdtempSync(path.join(tmpdir(), "paseo-pi-agent-"));
      onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
      const pi = new FakePi();
      pi.queueCommands([
        { name: "mcp", source: "extension", sourceInfo: { source: "npm:pi-mcp-adapter" } },
      ]);
      const launchExtensionContents: Array<Record<string, unknown>> = [];
      const trackingRuntime = {
        startSession: async (input: Parameters<FakePi["startSession"]>[0]) => {
          if (input.extensionPaths?.[0]) {
            launchExtensionContents.push(await readRegisteredMcpServers(input.extensionPaths[0]));
          }
          return pi.startSession(input);
        },
      };

      const session = await new PiRpcAgentClient({
        logger: pino({ level: "silent" }),
        runtime: trackingRuntime,
      }).createSession(createConfig({ mcpServers: { [name]: config } }), {
        env: { PI_CODING_AGENT_DIR: agentDir },
      });
      onTestFinished(() => session.close());

      expect(pi.recordedLaunches).toHaveLength(2);
      expect(launchExtensionContents).toEqual([{}, {}]);
      expect(existsSync(pi.recordedLaunches[0]!.extensionPaths![0]!)).toBe(false);
      expect(pi.recordedLaunches[1]!.mcpConfigPath).toEqual(expect.any(String));
      expect(session.capabilities.supportsMcpServers).toBe(true);
    },
  );

  test("reuses the pi-mcp-adapter hint across create and resume despite per-agent env changes", async () => {
    const agentDir = mkdtempSync(path.join(tmpdir(), "paseo-pi-agent-"));
    onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
    const pi = new FakePi();
    pi.queueCommands([
      { name: "mcp", source: "extension", sourceInfo: { source: "npm:pi-mcp-adapter" } },
    ]);
    const client = createClient(pi);
    const mcpServers = {
      paseo: { type: "http" as const, url: "http://127.0.0.1:6767/mcp/agents" },
    };

    const first = await client.createSession(createConfig({ mcpServers }), {
      env: {
        PI_CODING_AGENT_DIR: agentDir,
        PASEO_AGENT_ID: "agent-1",
        PASEO_AGENT_CWD: "/tmp/paseo-pi-rpc-test",
        PASEO_WORKSPACE_ID: "ws-1",
      },
    });
    onTestFinished(() => first.close());
    expect(pi.recordedLaunches).toHaveLength(2);
    const persistence = first.describePersistence()!;

    const second = await client.createSession(createConfig({ mcpServers }), {
      env: {
        PI_CODING_AGENT_DIR: agentDir,
        PASEO_AGENT_ID: "agent-2",
        PASEO_AGENT_CWD: "/tmp/other-agent-cwd-value",
        PASEO_WORKSPACE_ID: "ws-2",
      },
    });
    onTestFinished(() => second.close());
    expect(pi.recordedLaunches).toHaveLength(3);
    expect(pi.recordedLaunches[2]!.mcpConfigPath).toEqual(expect.any(String));
    expect(await readRegisteredMcpServers(pi.recordedLaunches[2]!.extensionPaths![0]!)).toEqual({});
    expect(second.capabilities.supportsMcpServers).toBe(true);

    const resumed = await client.resumeSession(
      persistence,
      { mcpServers },
      {
        env: {
          PI_CODING_AGENT_DIR: agentDir,
          PASEO_AGENT_ID: "agent-3",
          PASEO_AGENT_CWD: "/tmp/paseo-pi-rpc-test",
          PASEO_WORKSPACE_ID: "ws-3",
        },
      },
    );
    onTestFinished(() => resumed.close());
    expect(pi.recordedLaunches).toHaveLength(4);
    expect(pi.recordedLaunches[3]!.mcpConfigPath).toEqual(expect.any(String));
    expect(resumed.capabilities.supportsMcpServers).toBe(true);
  });

  test("isolates adapter hints by cwd, wrap, approveProjectResources, and non-volatile env and bounds cache size", async () => {
    const agentDirA = mkdtempSync(path.join(tmpdir(), "paseo-pi-agent-a-"));
    const agentDirB = mkdtempSync(path.join(tmpdir(), "paseo-pi-agent-b-"));
    onTestFinished(() => {
      rmSync(agentDirA, { recursive: true, force: true });
      rmSync(agentDirB, { recursive: true, force: true });
    });
    const adapterCommands = [
      { name: "mcp", source: "extension" as const, sourceInfo: { source: "npm:pi-mcp-adapter" } },
    ];
    const builtinCommands = [
      { name: "mcp", source: "extension" as const, sourceInfo: { path: "builtin:mcp" } },
    ];
    const pi = new FakePi();
    const client = createClient(pi);
    const mcpServers = {
      paseo: { type: "http" as const, url: "http://127.0.0.1:6767/mcp/agents" },
    };

    // Seed adapter hint for (cwd1, agentDirA, wrap=none, approve=false).
    pi.queueCommands(adapterCommands);
    const seeded = await client.createSession(createConfig({ cwd: "/tmp/pi-cwd-1", mcpServers }), {
      env: { PI_CODING_AGENT_DIR: agentDirA },
    });
    await seeded.close();
    expect(pi.recordedLaunches).toHaveLength(2);

    // Different cwd -> must not use adapter hint.
    pi.queueCommands(builtinCommands);
    const diffCwd = await client.createSession(createConfig({ cwd: "/tmp/pi-cwd-2", mcpServers }), {
      env: { PI_CODING_AGENT_DIR: agentDirA },
    });
    await diffCwd.close();
    expect(pi.recordedLaunches).toHaveLength(3);
    expect(pi.recordedLaunches[2]!.mcpConfigPath).toBeUndefined();

    // Different wrap -> must not use adapter hint.
    pi.queueCommands(builtinCommands);
    const diffWrap = await client.createSession(
      createConfig({ cwd: "/tmp/pi-cwd-1", mcpServers }),
      {
        env: { PI_CODING_AGENT_DIR: agentDirA },
        wrap: ["env", "FOO=1"],
      },
    );
    await diffWrap.close();
    expect(pi.recordedLaunches).toHaveLength(4);
    expect(pi.recordedLaunches[3]!.mcpConfigPath).toBeUndefined();

    // Different approveProjectResources -> must not use adapter hint.
    pi.queueCommands(builtinCommands);
    const diffApprove = await client.createSession(
      createConfig({ cwd: "/tmp/pi-cwd-1", mcpServers }),
      {
        env: { PI_CODING_AGENT_DIR: agentDirA },
        approveProjectResources: true,
      },
    );
    await diffApprove.close();
    expect(pi.recordedLaunches).toHaveLength(5);
    expect(pi.recordedLaunches[4]!.mcpConfigPath).toBeUndefined();

    // Different non-volatile env -> must not use adapter hint.
    pi.queueCommands(builtinCommands);
    const diffEnv = await client.createSession(createConfig({ cwd: "/tmp/pi-cwd-1", mcpServers }), {
      env: { PI_CODING_AGENT_DIR: agentDirB },
    });
    await diffEnv.close();
    expect(pi.recordedLaunches).toHaveLength(6);
    expect(pi.recordedLaunches[5]!.mcpConfigPath).toBeUndefined();

    // Fill cache past bound so the seeded entry is evicted.
    for (let index = 0; index < 70; index += 1) {
      pi.queueCommands(adapterCommands);
      pi.queueCommands([]);
      const session = await client.createSession(
        createConfig({ cwd: `/tmp/pi-evict-${index}`, mcpServers }),
        { env: { PI_CODING_AGENT_DIR: agentDirA } },
      );
      await session.close();
    }

    const launchesBeforeEvictedRetry = pi.recordedLaunches.length;
    pi.queueCommands(builtinCommands);
    const afterEviction = await client.createSession(
      createConfig({ cwd: "/tmp/pi-cwd-1", mcpServers }),
      { env: { PI_CODING_AGENT_DIR: agentDirA } },
    );
    await afterEviction.close();
    expect(pi.recordedLaunches).toHaveLength(launchesBeforeEvictedRetry + 1);
    expect(pi.recordedLaunches.at(-1)!.mcpConfigPath).toBeUndefined();
  });

  test("self-heals when a hinted pi-mcp-adapter is removed and Pi rejects --mcp-config", async () => {
    const agentDir = mkdtempSync(path.join(tmpdir(), "paseo-pi-agent-"));
    onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
    const pi = new FakePi();
    const client = createClient(pi);
    const mcpServers = {
      paseo: { type: "http" as const, url: "http://127.0.0.1:6767/mcp/agents" },
    };

    // Cold launch learns adapter hint.
    pi.queueCommands([
      { name: "mcp", source: "extension", sourceInfo: { source: "npm:pi-mcp-adapter" } },
    ]);
    const initial = await client.createSession(createConfig({ mcpServers }), {
      env: { PI_CODING_AGENT_DIR: agentDir },
    });
    await initial.close();
    expect(pi.recordedLaunches).toHaveLength(2);

    // Adapter is uninstalled: hinted launch fails with Unknown option: --mcp-config,
    // evicts the hint, cleans up temp files, and retries once on builtin MCP.
    pi.queueCommands([]);
    pi.queueSessionSetup((session) => {
      session.getStateError = new Error(
        "Pi RPC process exited with code 1 and signal null\nError: Unknown option: --mcp-config",
      );
    });
    pi.queueCommands([{ name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp" } }]);
    const healed = await client.createSession(createConfig({ mcpServers }), {
      env: { PI_CODING_AGENT_DIR: agentDir },
    });
    onTestFinished(() => healed.close());

    expect(pi.recordedLaunches).toHaveLength(4);
    const failedHintedLaunch = pi.recordedLaunches[2]!;
    const recoveredLaunch = pi.recordedLaunches[3]!;
    expect(failedHintedLaunch.mcpConfigPath).toEqual(expect.any(String));
    expect(existsSync(failedHintedLaunch.mcpConfigPath!)).toBe(false);
    expect(existsSync(failedHintedLaunch.extensionPaths![0]!)).toBe(false);
    expect(recoveredLaunch.mcpConfigPath).toBeUndefined();
    expect(await readRegisteredMcpServers(recoveredLaunch.extensionPaths![0]!)).toEqual({
      paseo: {
        url: "http://127.0.0.1:6767/mcp/agents",
      },
    });
    expect(healed.capabilities.supportsMcpServers).toBe(true);

    // Next launch stays on the 1-launch builtin path because the hint was evicted.
    pi.queueCommands([{ name: "mcp", source: "extension", sourceInfo: { path: "builtin:mcp" } }]);
    const next = await client.createSession(createConfig({ mcpServers }), {
      env: { PI_CODING_AGENT_DIR: agentDir },
    });
    onTestFinished(() => next.close());
    expect(pi.recordedLaunches).toHaveLength(5);
    expect(pi.recordedLaunches[4]!.mcpConfigPath).toBeUndefined();
  });

  test("self-heals hinted adapter resume on Unknown option: --mcp-config and preserves hint on unrelated errors", async () => {
    const agentDir = mkdtempSync(path.join(tmpdir(), "paseo-pi-agent-"));
    onTestFinished(() => rmSync(agentDir, { recursive: true, force: true }));
    const pi = new FakePi();
    const client = createClient(pi);
    const mcpServers = {
      paseo: { type: "http" as const, url: "http://127.0.0.1:6767/mcp/agents" },
    };

    pi.queueCommands([
      { name: "mcp", source: "extension", sourceInfo: { source: "npm:pi-mcp-adapter" } },
    ]);
    const initial = await client.createSession(createConfig({ mcpServers }), {
      env: { PI_CODING_AGENT_DIR: agentDir },
    });
    const persistence = initial.describePersistence()!;
    await initial.close();

    // Unrelated startup failure must not evict the adapter hint or retry.
    pi.queueCommands([]);
    pi.queueSessionSetup((session) => {
      session.getStateError = new Error("Pi RPC process exited with code 1 and signal null\nBoom");
    });
    await expect(
      client.resumeSession(persistence, { mcpServers }, { env: { PI_CODING_AGENT_DIR: agentDir } }),
    ).rejects.toThrow("Boom");
    expect(pi.recordedLaunches).toHaveLength(3);
    expect(existsSync(pi.recordedLaunches[2]!.mcpConfigPath!)).toBe(false);

    // Hint is still active, then Unknown option: --mcp-config triggers self-heal on resume.
    pi.queueCommands([]);
    pi.queueSessionSetup((session) => {
      session.getStateError = new Error(
        "Pi RPC process exited with code 1 and signal null\nError: Unknown option: --mcp-config",
      );
    });
    pi.queueCommands([]);
    const resumed = await client.resumeSession(
      persistence,
      { mcpServers },
      { env: { PI_CODING_AGENT_DIR: agentDir } },
    );
    onTestFinished(() => resumed.close());

    expect(pi.recordedLaunches).toHaveLength(5);
    expect(pi.recordedLaunches[3]!.mcpConfigPath).toEqual(expect.any(String));
    expect(existsSync(pi.recordedLaunches[3]!.mcpConfigPath!)).toBe(false);
    expect(pi.recordedLaunches[4]!.mcpConfigPath).toBeUndefined();
    expect(resumed.capabilities.supportsMcpServers).toBe(false);
  });
});

describe("PiRpcAgentClient history resume", () => {
  const BUILTIN_MCP_COMMAND = {
    name: "mcp",
    source: "extension",
    sourceInfo: { path: "builtin:mcp" },
  } as const;
  const PASEO_MCP_SERVERS = {
    paseo: { type: "http", url: "http://127.0.0.1:6767/_internal/mcp/agents" },
  } as const;

  interface ArchivedPiSession {
    handle: {
      provider: string;
      sessionId: string;
      nativeHandle: string;
      metadata: { cwd: string; model?: string };
    };
    sessionFile: string;
    header: Record<string, unknown>;
    body: string;
    originalBytes: Buffer;
  }

  function createDeletedFolder(): string {
    const folder = mkdtempSync(path.join(tmpdir(), "paseo-pi-deleted-cwd-"));
    rmSync(folder, { recursive: true, force: true });
    return folder;
  }

  function createFileWhereFolderWas(): string {
    const folder = createDeletedFolder();
    writeFileSync(folder, "not a directory");
    onTestFinished(() => rmSync(folder, { force: true }));
    return folder;
  }

  function createExistingFolder(): string {
    const folder = mkdtempSync(path.join(tmpdir(), "paseo-pi-existing-cwd-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    return folder;
  }

  function writeArchivedSession(cwd: string, metadata: { model?: string } = {}): ArchivedPiSession {
    const dir = mkdtempSync(path.join(tmpdir(), "paseo-pi-archived-session-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const sessionFile = path.join(dir, "2026-01-01_pi-session-1.jsonl");
    const header = {
      type: "session",
      version: 3,
      id: "pi-session-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd,
    };
    const body = [
      JSON.stringify({
        type: "message",
        id: "entry-1",
        parentId: null,
        message: { role: "user", content: "Où est le café ☕ ?" },
      }),
      JSON.stringify({
        type: "message",
        id: "entry-2",
        parentId: "entry-1",
        message: { role: "assistant", content: [{ type: "text", text: "Dans la cuisine." }] },
      }),
    ]
      .map((line) => `${line}\n`)
      .join("");
    writeFileSync(sessionFile, `${JSON.stringify(header)}\n${body}`);
    return {
      handle: {
        provider: "pi",
        sessionId: "pi-session-1",
        nativeHandle: sessionFile,
        metadata: { cwd, ...metadata },
      },
      sessionFile,
      header,
      body,
      originalBytes: readFileSync(sessionFile),
    };
  }

  function readSessionCopy(sessionFile: string): { header: unknown; body: string } {
    const content = readUtf8File(sessionFile);
    const headerEnd = content.indexOf("\n");
    return {
      header: JSON.parse(content.slice(0, headerEnd)),
      body: content.slice(headerEnd + 1),
    };
  }

  function resumeArchived(
    client: PiRpcAgentClient,
    archived: ArchivedPiSession,
    purpose: "history" | "interactive",
    overrides: Partial<AgentSessionConfig> = {},
  ): Promise<AgentSession> {
    return client.resumeSession(archived.handle, overrides, undefined, { purpose });
  }

  function writeFakePiProcess(): {
    command: [string, ...string[]];
    readLaunches: () => Array<{ cwd: string; session: string | null }>;
  } {
    const dir = mkdtempSync(path.join(tmpdir(), "paseo-pi-process-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const scriptPath = path.join(dir, "fake-pi.cjs");
    const launchesPath = path.join(dir, "launches.jsonl");
    writeFileSync(
      scriptPath,
      `
const fs = require("node:fs");
const readline = require("node:readline");
const [launchesPath, ...piArgs] = process.argv.slice(2);
const sessionFlag = piArgs.indexOf("--session");
const sessionFile = sessionFlag === -1 ? null : piArgs[sessionFlag + 1];
fs.appendFileSync(launchesPath, JSON.stringify({ cwd: process.cwd(), session: sessionFile }) + "\\n");
if (sessionFile) {
  const header = JSON.parse(fs.readFileSync(sessionFile, "utf8").split("\\n", 1)[0]);
  if (header.cwd && !fs.existsSync(header.cwd)) {
    fs.writeSync(
      2,
      "Stored session working directory does not exist: " + header.cwd + "\\nSession file: " + sessionFile + "\\nCurrent working directory: " + process.cwd() + "\\n",
    );
    process.exit(1);
  }
}
const models = [
  { provider: "openrouter", id: "a" },
  { provider: "openrouter", id: "b" },
];
const state = {
  sessionId: "pi-session-1",
  sessionFile,
  model: models[0],
  thinkingLevel: "medium",
  isStreaming: false,
  isCompacting: false,
  messageCount: 0,
  pendingMessageCount: 0,
};
const commands = [${JSON.stringify(BUILTIN_MCP_COMMAND)}];
function handle(request) {
  switch (request.type) {
    case "get_state":
      return state;
    case "get_commands":
      return { commands };
    case "get_available_models":
      return { models };
    case "set_model":
      fs.appendFileSync(
        sessionFile,
        JSON.stringify({ type: "model_change", id: "model-1", provider: request.provider, modelId: request.modelId }) + "\\n",
      );
      state.model = models.find((model) => model.id === request.modelId);
      return state.model;
    default:
      return {};
  }
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  process.stdout.write(
    JSON.stringify({ id: request.id, type: "response", command: request.type, success: true, data: handle(request) }) + "\\n",
  );
});
`,
    );
    return {
      command: [process.execPath, scriptPath, launchesPath],
      readLaunches: () =>
        readUtf8File(launchesPath)
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { cwd: string; session: string | null }),
    };
  }

  test.each([
    ["is gone", createDeletedFolder],
    ["is now a file", createFileWhereFolderWas],
  ])(
    "a history resume of an agent whose folder %s starts Pi from the home directory on a copy of its session",
    async (_folderState, createFolder) => {
      const archived = writeArchivedSession(createFolder());
      const pi = new FakePi();

      const session = await resumeArchived(createClient(pi), archived, "history");
      onTestFinished(() => session.close());

      expect(pi.recordedLaunches).toHaveLength(1);
      const launch = pi.recordedLaunches[0]!;
      expect(launch.cwd).toBe(homedir());
      expect(launch.session).not.toBe(archived.sessionFile);
      expect(readSessionCopy(launch.session!)).toEqual({
        header: { ...archived.header, cwd: homedir() },
        body: archived.body,
      });
    },
  );

  test("a history resume of an agent whose folder is gone removes its session copy after replay and leaves the original unchanged", async () => {
    const archived = writeArchivedSession(createDeletedFolder());
    const pi = new FakePi();

    const session = await resumeArchived(createClient(pi), archived, "history");
    const sessionCopy = pi.recordedLaunches[0]!.session!;
    expect(existsSync(sessionCopy)).toBe(true);
    for await (const _event of session.streamHistory()) {
      // Completion releases both the runtime and its temporary session copy.
    }
    expect(pi.latestSession().closeCalls).toBe(1);

    expect(existsSync(path.dirname(sessionCopy))).toBe(false);
    expect(readFileSync(archived.sessionFile)).toEqual(archived.originalBytes);
  });

  test("a history resume of an agent whose folder is gone persists the original session file while Pi reports the copy", async () => {
    const storedCwd = createDeletedFolder();
    const archived = writeArchivedSession(storedCwd);
    const pi = new FakePi();

    const session = await resumeArchived(createClient(pi), archived, "history");
    onTestFinished(() => session.close());
    await session.getRuntimeInfo();

    expect(pi.latestSession().state.sessionFile).toBe(pi.recordedLaunches[0]!.session);
    expect(session.describePersistence()).toMatchObject({
      nativeHandle: archived.sessionFile,
      metadata: { cwd: storedCwd },
    });
  });

  test("a history resume of an agent whose folder is gone removes its session copy when Pi fails to start", async () => {
    const archived = writeArchivedSession(createDeletedFolder());
    const pi = new FakePi();
    pi.queueSessionSetup((session) => {
      session.getStateError = new Error("Pi RPC process exited with code 1 and signal null");
    });

    await expect(resumeArchived(createClient(pi), archived, "history")).rejects.toThrow(
      "Pi RPC process exited with code 1",
    );

    expect(pi.recordedLaunches).toHaveLength(1);
    expect(pi.recordedLaunches[0]!.session).not.toBe(archived.sessionFile);
    expect(existsSync(path.dirname(pi.recordedLaunches[0]!.session!))).toBe(false);
  });

  test("a history resume of an agent whose folder is gone checks MCP support from the home directory", async () => {
    const archived = writeArchivedSession(createDeletedFolder());
    const pi = new FakePi();
    pi.queueCommands([BUILTIN_MCP_COMMAND]);

    const session = await resumeArchived(createClient(pi), archived, "history", {
      mcpServers: PASEO_MCP_SERVERS,
    });
    onTestFinished(() => session.close());

    expect(pi.recordedLaunches.map((launch) => launch.cwd)).toEqual([homedir()]);
    expect(session.capabilities.supportsMcpServers).toBe(true);
  });

  test("an interactive resume of an agent whose folder is gone still fails in its stored folder", async () => {
    const storedCwd = createDeletedFolder();
    const archived = writeArchivedSession(storedCwd);
    const pi = new FakePi();

    await expect(resumeArchived(createClient(pi), archived, "interactive")).rejects.toThrow(
      `Stored session working directory does not exist: ${storedCwd}`,
    );

    expect(pi.recordedLaunches).toMatchObject([{ cwd: storedCwd, session: archived.sessionFile }]);
  });

  test("a history resume of an agent whose folder exists keeps the stored folder and session file", async () => {
    const storedCwd = createExistingFolder();
    const archived = writeArchivedSession(storedCwd);
    const pi = new FakePi();

    const session = await resumeArchived(createClient(pi), archived, "history");
    onTestFinished(() => session.close());

    expect(pi.recordedLaunches).toMatchObject([{ cwd: storedCwd, session: archived.sessionFile }]);
  });

  test("a history resume of an agent whose folder is gone opens its session in a real Pi process started from the home directory", async () => {
    const archived = writeArchivedSession(createDeletedFolder(), { model: "openrouter/b" });
    const fakePiProcess = writeFakePiProcess();
    const logger = pino({ level: "silent" });
    const client = new PiRpcAgentClient({
      logger,
      runtime: new PiCliRuntime({ logger, command: fakePiProcess.command }),
    });

    const session = await resumeArchived(client, archived, "history", {
      mcpServers: PASEO_MCP_SERVERS,
    });
    onTestFinished(() => session.close());

    const launches = fakePiProcess.readLaunches();
    const home = realpathSync.native(homedir());
    expect(launches.map((launch) => realpathSync.native(launch.cwd))).toEqual([home]);
    expect(session.capabilities.supportsMcpServers).toBe(true);
    const sessionCopy = launches[0]!.session!;
    expect(readUtf8File(sessionCopy)).toContain('"type":"model_change"');
    expect(session.describePersistence()?.nativeHandle).toBe(archived.sessionFile);

    await session.close();
    expect(existsSync(path.dirname(sessionCopy))).toBe(false);
    expect(readFileSync(archived.sessionFile)).toEqual(archived.originalBytes);
  });
});

describe("Pi catalog model labels", () => {
  test.each([
    {
      name: "keeps slashes and underscores inside a free-text model name",
      model: {
        provider: "llama-swap",
        id: "s-q3fn(p-t)",
        name: "Qwen3.8 Flash Next IQ3_S, prior + tail skip (fastest, ~60-70 tok/s on 0.2.10, 52/56)",
      },
      label: "Qwen3.8 Flash Next IQ3_S, prior + tail skip (fastest, ~60-70 tok/s on 0.2.10, 52/56)",
    },
    {
      name: "keeps a free-text name that ends in a slash-separated word",
      model: {
        provider: "llama-swap",
        id: "ds-strata-6",
        name: "DeepSeek V4.1 Flash 2.25bpw via Strata (full 6 experts, untested, ~5-6 tok/s)",
      },
      label: "DeepSeek V4.1 Flash 2.25bpw via Strata (full 6 experts, untested, ~5-6 tok/s)",
    },
    {
      name: "keeps a colon inside a free-text model name",
      model: {
        provider: "llama-swap",
        id: "qwen3-tail",
        name: "Qwen3 IQ3_S (tail skip: on, 52/56)",
      },
      label: "Qwen3 IQ3_S (tail skip: on, 52/56)",
    },
    {
      name: "keeps a colon inside a bracketed model annotation",
      model: {
        provider: "amd-tokenlab",
        id: "Qwen3.8-27B",
        name: "Qwen3.8-27B [CI: 68.1]",
      },
      label: "Qwen3.8-27B [CI: 68.1]",
    },
    {
      name: "drops a vendor prefix that carries a bracketed tag",
      model: {
        provider: "openrouter",
        id: "tokenlab/Qwen3.8-27B",
        name: "[free] TokenLab: Qwen3.8-27B",
      },
      label: "Qwen3.8-27B",
    },
    {
      name: "drops the vendor prefix from an upstream model name",
      model: { provider: "openrouter", id: "openai/gpt-5.5", name: "OpenAI: GPT-5.5" },
      label: "GPT-5.5",
    },
    {
      name: "shortens a path-like name to its last segment",
      model: {
        provider: "openrouter",
        id: "google/gemini-2.5-flash-lite",
        name: "google/gemini-2.5-flash-lite",
      },
      label: "gemini-2.5-flash-lite",
    },
    {
      name: "falls back to the last segment of a path-like id",
      model: { provider: "openrouter", id: "google/gemini_2.5-flash-lite" },
      label: "gemini 2.5-flash-lite",
    },
    {
      name: "falls back to an id with spaces when the name is blank",
      model: { provider: "local", id: "DeepSeek-V4.1-Flash 2.25bpw (Strata)", name: "  " },
      label: "DeepSeek-V4.1-Flash 2.25bpw (Strata)",
    },
  ])("$name", async ({ model, label }) => {
    const pi = new FakePi();
    pi.queueSessionSetup((session) => {
      session.models = [model];
    });

    const catalog = await createClient(pi).fetchCatalog({
      scope: "workspace",
      cwd: "/workspace/project",
      force: false,
    });

    expect(catalog.models.map((entry) => entry.label)).toEqual([label]);
    expect(catalog.models[0]?.id).toBe(`${model.provider}/${model.id}`);
  });
});

test("pi runtime safety protects queued replies and runtime-owned activity", async () => {
  const runtime = new FakePi();
  const session = await createClient(runtime).createSession(createConfig());
  onTestFinished(() => session.close());
  const native = runtime.latestSession();
  expect(await session.canStopRuntime!()).toBe(true);
  native.state.pendingMessageCount = 1;
  expect(await session.canStopRuntime!()).toBe(false);
  native.state.pendingMessageCount = 0;
  native.state.isStreaming = true;
  expect(await session.canStopRuntime!()).toBe(false);
  native.state.isStreaming = false;
  native.state.isCompacting = true;
  expect(await session.canStopRuntime!()).toBe(false);
  native.state.isCompacting = false;
  expect(await session.canStopRuntime!()).toBe(true);
  native.getStateError = new Error("Unable to prove idle");
  await expect(session.canStopRuntime!()).rejects.toThrow("Unable to prove idle");
});

test("pi runtime safety lets idle cleanup collect a runtime whose process exited", async () => {
  const runtime = new FakePi();
  const session = await createClient(runtime).createSession(createConfig());
  onTestFinished(() => session.close());
  const native = runtime.latestSession();
  native.getStateError = new Error("Pi RPC process is closed");
  native.emit({ type: "process_exit", error: "Pi exited" });
  expect(await session.canStopRuntime!()).toBe(true);
});

test("reserves the Pi turn while an image prompt is materialized", async () => {
  const { pi, session } = await createSession();
  onTestFinished(() => session.close());
  const first = session.startTurn([
    { type: "image", data: ONE_BY_ONE_PNG_BASE64, mimeType: "image/png" },
  ]);
  await expect(session.startTurn("overlapping prompt")).rejects.toThrow("already active");
  await first;
  expect(pi.latestSession().prompts).toHaveLength(1);
});

test("interrupting Pi during image conversion cancels the admitted turn and permits a follow-up", async () => {
  const { pi, session } = await createSession();
  onTestFinished(() => session.close());
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  let admitted = false;
  const first = session
    .startTurn([
      {
        type: "image",
        data: Buffer.alloc(16 * 1024 * 1024, 51).toString("base64"),
        mimeType: "image/png",
      },
    ])
    .then((result) => {
      admitted = true;
      return result;
    });
  await waitForImmediate();
  expect(admitted).toBe(false);
  expect(pi.latestSession().prompts).toHaveLength(0);
  await session.interrupt();
  const followup = await session.startTurn("follow-up after image interrupt");
  const original = await first;
  expect(events).toContainEqual(
    expect.objectContaining({ type: "turn_canceled", turnId: original.turnId }),
  );
  expect(followup.turnId).not.toBe(original.turnId);
  expect(pi.latestSession().prompts).toEqual([
    { message: "follow-up after image interrupt", imageCount: 0 },
  ]);
});

test("closing Pi during image conversion rejects its pending start", async () => {
  const { pi, session } = await createSession();
  const first = session.startTurn([
    {
      type: "image",
      data: Buffer.alloc(16 * 1024 * 1024, 52).toString("base64"),
      mimeType: "image/png",
    },
  ]);
  const rejected = expect(first).rejects.toThrow("closed");
  await waitForImmediate();
  expect(pi.latestSession().prompts).toHaveLength(0);
  await session.close();
  await rejected;
});

describe("Pi tool-result images", () => {
  test.each([false, true])(
    "tool-result images precede the reply and completion (isError=%s)",
    async (isError) => {
      const { pi, session, events } = await createSession();
      onTestFinished(() => session.close());
      const fakeSession = pi.latestSession();
      await session.startTurn("run");
      fakeSession.emit({
        type: "tool_execution_start",
        toolCallId: "shot-1",
        toolName: "screenshot",
        args: {},
      });
      fakeSession.emit({
        type: "tool_execution_end",
        toolCallId: "shot-1",
        toolName: "screenshot",
        result: {
          content: [
            { type: "text", text: "captured" },
            { type: "image", data: Buffer.from("hello").toString("base64"), mimeType: "image/png" },
          ],
          structuredContent: {
            type: "image",
            data: Buffer.from("hello").toString("base64"),
            mimeType: "image/png",
            note: "captured",
          },
        },
        isError,
      });
      fakeSession.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Image read complete." },
      });
      fakeSession.finishTurn();
      await events.nextTurnCompletion();

      const items = events.timelineItems();
      const toolIndex = items.findIndex(
        (item) =>
          item.type === "tool_call" &&
          item.callId === "shot-1" &&
          item.status === (isError ? "failed" : "completed"),
      );
      expect(toolIndex).toBeGreaterThanOrEqual(0);
      const settledTool = items[toolIndex];
      // Base64 and synthetic [image] placeholders must not appear in tool output; images attach directly.
      expect(JSON.stringify(settledTool)).not.toContain(Buffer.from("hello").toString("base64"));
      expect(settledTool).toMatchObject({
        type: "tool_call",
        callId: "shot-1",
        status: isError ? "failed" : "completed",
        detail: {
          output: {
            content: [{ type: "text", text: "captured" }],
          },
        },
        images: [
          {
            source: expect.stringMatching(/paseo-attachments[\\/][0-9a-f]{64}\.png$/),
            mimeType: "image/png",
          },
        ],
      });
      expect(items.slice(toolIndex + 1)).toEqual([
        expect.objectContaining({ type: "assistant_message", text: "Image read complete." }),
      ]);
      expect(events.timelineAndCompletionEvents().at(-1)).toEqual({ type: "turn_completed" });
    },
  );
});

test("Pi image rendering preserves turn ownership across an interrupt and follow-up", async () => {
  const { pi, session, events } = await createSession();
  onTestFinished(() => session.close());
  const emitted: AgentStreamEvent[] = [];
  session.subscribe((event) => emitted.push(event));
  const native = pi.latestSession();
  const first = await session.startTurn("read image");
  native.emit({
    type: "tool_execution_end",
    toolCallId: "large-image",
    toolName: "screenshot",
    result: {
      content: [
        {
          type: "image",
          data: Buffer.alloc(8 * 1024 * 1024, 73).toString("base64"),
          mimeType: "image/png",
        },
      ],
    },
    isError: false,
  });
  native.finishTurn();
  await session.interrupt();
  const followup = await session.startTurn("follow-up after image");
  await waitForImmediate();
  await waitForImmediate();
  await expect
    .poll(() =>
      events
        .timelineItems()
        .some(
          (item) =>
            item.type === "tool_call" &&
            item.callId === "large-image" &&
            (item.images?.length ?? 0) === 1,
        ),
    )
    .toBe(true);
  expect(events.turnCompletedEvents().some((event) => event.turnId === followup.turnId)).toBe(
    false,
  );
  const imageEvent = emitted.find(
    (event) =>
      event.type === "timeline" &&
      event.item.type === "tool_call" &&
      event.item.callId === "large-image" &&
      (event.item.images?.length ?? 0) === 1,
  );
  expect(imageEvent).toMatchObject({ turnId: first.turnId });
  native.finishTurn();
  await events.nextTurnCompletion();
});

describe("Pi native Paseo tools", () => {
  test("advertises supportsNativePaseoTools and bridges native tools across create, resume, and close", async () => {
    const pi = new FakePi();
    const client = createClient(pi);
    expect(client.capabilities.supportsNativePaseoTools).toBe(true);

    const executed: Array<{ name: string; input: unknown }> = [];
    const paseoTools = {
      tools: new Map([
        [
          "list_agents",
          {
            name: "list_agents",
            title: "List Agents",
            description: "List running agents",
            group: "agents" as const,
            scope: "agent" as const,
            permission: "agents:read" as const,
            handler: async () => ({ content: [{ type: "text", text: "[]" }] }),
          },
        ],
        [
          "speak",
          {
            name: "speak",
            description: "Speak to user",
            group: "voice" as const,
            scope: "agent" as const,
            permission: "agents:read" as const,
            handler: async () => ({ content: [{ type: "text", text: "spoken" }] }),
          },
        ],
      ]),
      getTool(name: string) {
        return this.tools.get(name);
      },
      async executeTool(name: string, input: unknown) {
        executed.push({ name, input });
        return {
          content: [{ type: "text", text: `ran:${name}` }],
          structuredContent: { ok: true, name },
        };
      },
    };

    const session = await client.createSession(createConfig(), { paseoTools });
    expect(session.capabilities.supportsNativePaseoTools).toBe(true);
    const launch = pi.recordedLaunches[0]!;
    const extensionPath = launch.extensionPaths[0]!;

    // Load the generated paseo-integration.mjs and invoke registered native tools against the live bridge.
    const registered: Array<{
      name: string;
      exposure?: string;
      execute: (id: string, params: unknown) => Promise<Record<string, unknown>>;
    }> = [];
    const extMod = (await import(`${pathToFileURL(extensionPath).href}?t=${Date.now()}`)) as {
      default: (api: Record<string, unknown>) => void;
    };
    extMod.default({
      registerTool: (tool: (typeof registered)[number]) => registered.push(tool),
      on: () => undefined,
      events: { on: () => undefined },
      registerCommand: () => undefined,
      getAllTools: () => [],
      getActiveTools: () => ["read", "bash"],
      setActiveTools: () => undefined,
    });

    expect(registered.map((tool) => ({ name: tool.name, exposure: tool.exposure }))).toEqual([
      { name: "list_agents", exposure: "deferred" },
      { name: "speak", exposure: "direct" },
    ]);

    const result = await registered[0]!.execute("call-1", { includeArchived: true });
    expect(result).toEqual({
      content: [{ type: "text", text: "ran:list_agents" }],
      details: { server: "paseo", tool: "list_agents" },
      structuredContent: { ok: true, name: "list_agents" },
    });
    expect(executed).toEqual([{ name: "list_agents", input: { includeArchived: true } }]);

    // Live tool_execution events attach Paseo MCP identity while keeping bare native tool names.
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    const native = pi.latestSession();
    native.emit({
      type: "tool_execution_start",
      toolCallId: "tc-paseo-1",
      toolName: "list_agents",
      args: {},
    });
    native.emit({
      type: "tool_execution_end",
      toolCallId: "tc-paseo-1",
      toolName: "list_agents",
      result,
      isError: false,
    });
    const toolEvents = events.filter(
      (event): event is Extract<AgentStreamEvent, { type: "timeline" }> =>
        event.type === "timeline" && event.item.type === "tool_call",
    );
    expect(toolEvents).toHaveLength(2);
    expect(toolEvents[0]!.item).toMatchObject({
      type: "tool_call",
      callId: "tc-paseo-1",
      name: "list_agents",
      mcp: { server: "paseo", tool: "list_agents" },
      status: "running",
    });
    expect(toolEvents[1]!.item).toMatchObject({
      type: "tool_call",
      callId: "tc-paseo-1",
      name: "list_agents",
      mcp: { server: "paseo", tool: "list_agents" },
      status: "completed",
    });

    // Closing the session tears down both the temp extension file and the localhost bridge.
    const persistence = session.describePersistence()!;
    await session.close();
    expect(existsSync(extensionPath)).toBe(false);
    await expect(registered[0]!.execute("call-2", {})).rejects.toThrow();

    // Resuming the session spins up a fresh bridge and extension with the resumed catalog.
    const resumed = await client.resumeSession(persistence, undefined, { paseoTools });
    const resumedExtensionPath = pi.recordedLaunches[1]!.extensionPaths[0]!;
    const resumedRegistered: typeof registered = [];
    const resumedMod = (await import(
      `${pathToFileURL(resumedExtensionPath).href}?t=${Date.now()}`
    )) as { default: (api: Record<string, unknown>) => void };
    resumedMod.default({
      registerTool: (tool: (typeof registered)[number]) => resumedRegistered.push(tool),
      on: () => undefined,
      events: { on: () => undefined },
      registerCommand: () => undefined,
      getAllTools: () => [],
      getActiveTools: () => ["read", "bash"],
      setActiveTools: () => undefined,
    });
    const resumedResult = await resumedRegistered[0]!.execute("call-3", {});
    expect(resumedResult).toEqual({
      content: [{ type: "text", text: "ran:list_agents" }],
      details: { server: "paseo", tool: "list_agents" },
      structuredContent: { ok: true, name: "list_agents" },
    });
    await resumed.close();
    expect(existsSync(resumedExtensionPath)).toBe(false);
    await expect(resumedRegistered[0]!.execute("call-4", {})).rejects.toThrow();
  });
});

test("live Pi grep shows a multiline diagnostic once as plain text", async () => {
  const { pi, session, events } = await createSession();
  onTestFinished(() => session.close());
  const native = pi.latestSession();
  await session.startTurn("search");
  native.emit({
    type: "tool_execution_start",
    toolCallId: "missing",
    toolName: "grep",
    args: { pattern: "needle" },
  });
  const result = { content: [{ type: "text" as const, text: "Missing path\nCheck directory" }] };
  native.emit({
    type: "tool_execution_end",
    toolCallId: "missing",
    toolName: "grep",
    result,
    isError: true,
  });
  native.finishTurn();
  await events.nextTurnCompletion();
  expect(
    events.timelineItems().find((item) => item.type === "tool_call" && item.status === "failed"),
  ).toMatchObject({
    error: "Missing path\nCheck directory",
    detail: { type: "search", query: "needle", content: undefined },
  });
});
