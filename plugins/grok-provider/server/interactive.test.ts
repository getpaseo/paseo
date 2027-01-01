import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ProviderEvent,
  ProviderInstallationLaunch,
  ProviderPermissionResponse,
  ProviderPrompt,
} from "@getpaseo/plugin/server/provider";
import { afterEach, describe, expect, it } from "vitest";
import { createGrokProvider } from "./provider.js";
import { stripPlanFrontmatter } from "./requests.js";
import { steerGrokPrompt } from "./steer.js";
import { stripSubagentMachineBlocks } from "./tool-calls.js";

const directories: string[] = [];
const connections: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true, maxRetries: 10 })),
  );
});

interface FakeVendorRequest {
  id: string;
  method: string;
  params: unknown;
}

interface FakeNotification {
  method: string;
  params: unknown;
}

interface FakeGrokScript {
  models?: unknown;
  vendorRequests?: FakeVendorRequest[];
  notifications?: FakeNotification[];
  notificationsAfterPrompt?: FakeNotification[];
  promptResult?: { stopReason: string; _meta?: unknown };
  holdPromptUntilInterject?: boolean;
  interjectResponse?: unknown;
  interjectError?: { code: number; message: string };
  holdPromptForCancel?: boolean;
  cancelResult?: { stopReason: string; _meta?: unknown };
  trailingNotificationsAfterCancel?: FakeNotification[];
  sessionId?: string;
}

function scriptSource(script: FakeGrokScript): string {
  return `
    const fs = require("node:fs");
    const path = require("node:path");
    const script = ${JSON.stringify(script)};
    const sessionId = script.sessionId ?? "parent-session";
    const log = (entry) => fs.appendFileSync(path.join(__dirname, "log.ndjson"), JSON.stringify(entry) + "\\n");
    const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
    let activePromptId = null;
    let remainingVendor = (script.vendorRequests ?? []).length;

    const finishPrompt = (id) => {
      for (const n of script.notificationsAfterPrompt ?? []) send({ method: n.method, params: n.params });
      send({ id, result: script.promptResult ?? { stopReason: "end_turn" } });
      activePromptId = null;
    };

    const session = {
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Agent" },
          { id: "plan", name: "Plan" },
          { id: "ask", name: "Ask" },
        ],
      },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "grok-4.7",
          options: [{ value: "grok-4.7", name: "Grok 4.7" }],
        },
      ],
    };

    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const msg = JSON.parse(line);
      log(msg);
      const { id, method, params } = msg;
      const reply = (result) => send({ id, result });
      const fail = (error) => send({ id, error });

      if (method === undefined) {
        if (activePromptId !== null && remainingVendor > 0) {
          remainingVendor -= 1;
          if (remainingVendor === 0) finishPrompt(activePromptId);
        }
        return;
      }
      if (method === "initialize") {
        reply({
          protocolVersion: params.protocolVersion,
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          authMethods: [{ id: "cached_token", name: "cached_token" }],
        });
      } else if (method === "session/new") {
        reply({ sessionId, ...session });
      } else if (method === "_x.ai/models/list" && script.models) {
        reply({ result: script.models });
      } else if (method === "session/prompt") {
        activePromptId = id;
        for (const n of script.notifications ?? []) send({ method: n.method, params: n.params });
        if (script.vendorRequests && script.vendorRequests.length > 0) {
          for (const req of script.vendorRequests) {
            send({ id: req.id, method: req.method, params: req.params });
          }
          return;
        }
        if (script.holdPromptUntilInterject || script.holdPromptForCancel) {
          return;
        }
        finishPrompt(id);
      } else if (method === "_x.ai/interject") {
        if (script.interjectError) {
          fail(script.interjectError);
        } else {
          reply(script.interjectResponse ?? { result: { status: "queued" } });
        }
        if (script.holdPromptUntilInterject && activePromptId !== null) {
          finishPrompt(activePromptId);
        }
      } else if (method === "session/cancel") {
        if (activePromptId !== null) {
          send({
            id: activePromptId,
            result: script.cancelResult ?? {
              stopReason: "cancelled",
              _meta: { totalTokens: 0, cancellationCategory: "MidTurnAbort" },
            },
          });
          activePromptId = null;
          for (const n of script.trailingNotificationsAfterCancel ?? []) {
            send({ method: n.method, params: n.params });
          }
        }
      } else if (method === "session/close") {
        reply({});
      } else if (id !== undefined) {
        fail({ code: -32601, message: "Method not found" });
      }
    });
  `;
}

async function openSession(script: FakeGrokScript = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-grok-t3-"));
  directories.push(directory);
  const file = path.join(directory, "fake.cjs");
  await writeFile(file, scriptSource(script));
  const launch: ProviderInstallationLaunch = {
    command: process.execPath,
    args: [file, "--no-auto-update", "agent", "--no-leader", "stdio"],
    env: {},
    resolved: true,
  };
  const connection = await createGrokProvider().connect({
    launch,
    versions: [1],
    capabilities: [
      "session.configure",
      "session.persistence",
      "session.subsession",
      "prompt.message",
      "prompt.image",
      "prompt.steer",
      "permission",
    ],
  });
  connections.push(connection);
  const events: ProviderEvent[] = [];
  const waiters: Array<() => void> = [];
  connection.onEvent((event) => {
    events.push(event);
    for (const wake of waiters.splice(0)) wake();
  });

  async function until<Type extends ProviderEvent["type"]>(
    type: Type,
    predicate: (event: Extract<ProviderEvent, { type: Type }>) => boolean = () => true,
  ): Promise<Extract<ProviderEvent, { type: Type }>> {
    for (;;) {
      const found = events.find(
        (event): event is Extract<ProviderEvent, { type: Type }> =>
          event.type === type && predicate(event as Extract<ProviderEvent, { type: Type }>),
      );
      if (found) return found;
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  }

  async function readLog(): Promise<Array<Record<string, unknown>>> {
    const raw = await readFile(path.join(directory, "log.ndjson"), "utf8");
    return raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  async function vendorReplyFor(requestId: string): Promise<unknown> {
    for (;;) {
      const log = await readLog().catch(() => []);
      const match = log.find((entry) => entry.id === requestId && entry.method === undefined);
      if (match) return match.result;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  await connection.send({
    type: "session.open",
    requestId: "open",
    sessionId: "session",
    config: { cwd: directory, env: {}, mcpServers: {}, settings: {}, persist: false },
    history: "skip",
  });
  await until("session.ready");

  async function startPrompt(
    prompt: ProviderPrompt = {
      clientMessageId: "msg-1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "go" }] },
    },
  ) {
    await connection.send({ type: "session.prompt", sessionId: "session", prompt });
  }

  async function respond(permissionId: string, response: ProviderPermissionResponse) {
    await connection.send({
      type: "session.permission",
      sessionId: "session",
      permissionId,
      response,
    });
  }

  return { connection, events, until, readLog, vendorReplyFor, startPrompt, respond };
}

describe("Grok Build interactive questions", () => {
  it("maps single-select question answers keyed by exact question text", async () => {
    const session = await openSession({
      vendorRequests: [
        {
          id: "ask-1",
          method: "_x.ai/ask_user_question",
          params: {
            sessionId: "parent-session",
            toolCallId: "call-ask\nfc_0",
            questions: [
              {
                id: "choice",
                question: "Which option do you want?",
                multiSelect: false,
                options: [
                  { id: "a", label: "Option A", description: "First" },
                  { id: "b", label: "Option B", description: "" },
                ],
              },
            ],
          },
        },
      ],
    });
    await session.startPrompt();
    const { request } = await session.until("session.permission");

    expect(request).toMatchObject({
      name: "AskUserQuestion",
      kind: "question",
      input: {
        questions: [
          {
            question: "Which option do you want?",
            header: "choice",
            multiSelect: false,
            allowOther: true,
            options: [{ label: "Option A", description: "First" }, { label: "Option B" }],
          },
        ],
      },
    });

    await session.respond(request.id, {
      behavior: "allow",
      updatedInput: {
        answers: {
          choice: "Option A",
          "Which option do you want?": "Option A",
        },
      },
    });

    await expect(session.vendorReplyFor("ask-1")).resolves.toEqual({
      outcome: "accepted",
      answers: { "Which option do you want?": "Option A" },
    });
  });

  it("maps multi-select comma-joined answers, comma labels, and custom Other notes", async () => {
    const session = await openSession({
      vendorRequests: [
        {
          id: "ask-multi",
          method: "x.ai/ask_user_question",
          params: {
            questions: [
              {
                id: "colors",
                question: "Pick colors",
                multiSelect: true,
                options: [{ label: "Red, warm" }, { label: "Blue" }],
              },
              {
                id: "note",
                question: "Any note?",
                multiSelect: false,
                options: [{ label: "None" }],
              },
            ],
          },
        },
      ],
    });
    await session.startPrompt();
    const { request } = await session.until("session.permission");

    await session.respond(request.id, {
      behavior: "allow",
      updatedInput: {
        answers: {
          "Pick colors": "Red, warm, Teal",
          "Any note?": "Ship Friday",
        },
      },
    });

    await expect(session.vendorReplyFor("ask-multi")).resolves.toEqual({
      outcome: "accepted",
      answers: {
        "Pick colors": ["Red, warm", "Other"],
        "Any note?": "Other",
      },
      annotations: {
        "Pick colors": { notes: "Teal" },
        "Any note?": { notes: "Ship Friday" },
      },
    });
  });

  it("cancels when the user denies an ask_user_question prompt", async () => {
    const session = await openSession({
      vendorRequests: [
        {
          id: "ask-deny",
          method: "_x.ai/ask_user_question",
          params: {
            questions: [{ question: "Continue?", options: [{ label: "Yes" }] }],
          },
        },
      ],
    });
    await session.startPrompt();
    const { request } = await session.until("session.permission");
    await session.respond(request.id, { behavior: "deny", message: "Cancelled" });

    await expect(session.vendorReplyFor("ask-deny")).resolves.toEqual({ outcome: "cancelled" });
  });
});

describe("Grok Build plan approval", () => {
  const planWithFrontmatter = [
    "---",
    "name: Create hello.txt",
    "overview: Add a hello.txt file.",
    "---",
    "",
    "# Create hello.txt",
    "",
    "- Write `hello` to `hello.txt`.",
  ].join("\n");

  it("strips YAML frontmatter while keeping horizontal rules and non-empty fallback", () => {
    expect(stripPlanFrontmatter(planWithFrontmatter)).toBe(
      "# Create hello.txt\n\n- Write `hello` to `hello.txt`.",
    );
    expect(stripPlanFrontmatter("---\nname: Empty\n---\n")).toBe("---\nname: Empty\n---");
    expect(stripPlanFrontmatter("---\n\n# Heading\n\n---")).toBe("---\n\n# Heading\n\n---");
  });

  it("emits a plan timeline item and approves with { outcome: 'approved' }", async () => {
    const session = await openSession({
      vendorRequests: [
        {
          id: "plan-ok",
          method: "_x.ai/exit_plan_mode",
          params: {
            sessionId: "parent-session",
            toolCallId: "call-plan\nfc_0",
            planContent: planWithFrontmatter,
          },
        },
      ],
    });
    await session.startPrompt();
    const { request } = await session.until("session.permission");
    const expectedPlan = "# Create hello.txt\n\n- Write `hello` to `hello.txt`.";

    expect(request).toMatchObject({
      name: "ExitPlanMode",
      kind: "plan",
      input: { plan: expectedPlan },
      metadata: { planText: expectedPlan },
      actions: [
        { id: "dismiss", behavior: "deny", intent: "dismiss" },
        { id: "implement", behavior: "allow", intent: "implement" },
      ],
    });

    const planRow = await session.until(
      "timeline.item",
      (event) => event.item.type === "tool_call" && event.item.detail.type === "plan",
    );
    expect(planRow.item).toMatchObject({
      status: "running",
      detail: { type: "plan", text: expectedPlan },
    });

    await session.respond(request.id, { behavior: "allow", selectedActionId: "implement" });
    await expect(session.vendorReplyFor("plan-ok")).resolves.toEqual({ outcome: "approved" });

    const completed = await session.until(
      "timeline.item",
      (event) =>
        event.item.type === "tool_call" &&
        event.item.detail.type === "plan" &&
        event.item.status === "completed",
    );
    expect(completed.item).toMatchObject({ metadata: { approved: true } });
  });

  it("replies with revise when denied with custom feedback and abandoned on Dismiss", async () => {
    const revise = await openSession({
      vendorRequests: [
        {
          id: "plan-revise",
          method: "x.ai/exit_plan_mode",
          params: { toolCallId: "p1", planContent: "# Plan" },
        },
      ],
    });
    await revise.startPrompt();
    const reviseReq = await revise.until("session.permission");
    await revise.respond(reviseReq.request.id, { behavior: "deny", message: "Add 1 line" });
    await expect(revise.vendorReplyFor("plan-revise")).resolves.toEqual({
      outcome: "revise",
      feedback: "Add 1 line",
    });

    const abandon = await openSession({
      vendorRequests: [
        {
          id: "plan-abandon",
          method: "_x.ai/exit_plan_mode",
          params: { toolCallId: "p2", planContent: "# Plan" },
        },
      ],
    });
    await abandon.startPrompt();
    const abandonReq = await abandon.until("session.permission");
    await abandon.respond(abandonReq.request.id, {
      behavior: "deny",
      selectedActionId: "dismiss",
      message: "Denied by user",
    });
    await expect(abandon.vendorReplyFor("plan-abandon")).resolves.toEqual({
      outcome: "abandoned",
    });
  });
});

describe("Grok Build MCP elicitation", () => {
  it("bridges supported form elicitations and declines url or complex schemas", async () => {
    const form = await openSession({
      vendorRequests: [
        {
          id: "elicit-form",
          method: "_x.ai/mcp/elicit",
          params: {
            serverName: "github",
            message: "Configure deploy",
            mode: "form",
            requestedSchema: {
              type: "object",
              required: ["env", "confirm"],
              properties: {
                env: {
                  type: "string",
                  title: "Environment",
                  oneOf: [{ const: "prod", title: "Production" }],
                },
                confirm: { type: "boolean", title: "Confirm" },
                retries: { type: "integer", title: "Retries" },
              },
            },
          },
        },
      ],
    });
    await form.startPrompt();
    const { request } = await form.until("session.permission");
    expect(request.description).toBe("github: Configure deploy");
    await form.respond(request.id, {
      behavior: "allow",
      updatedInput: { answers: { Environment: "Production", Confirm: "Yes", Retries: "3" } },
    });
    await expect(form.vendorReplyFor("elicit-form")).resolves.toEqual({
      outcome: "accept",
      content: { env: "prod", confirm: true, retries: 3 },
    });

    const url = await openSession({
      vendorRequests: [
        {
          id: "elicit-url",
          method: "x.ai/mcp/elicit",
          params: {
            serverName: "oauth",
            message: "Sign in",
            mode: "url",
            url: "https://example.com",
          },
        },
      ],
    });
    await url.startPrompt();
    await expect(url.vendorReplyFor("elicit-url")).resolves.toEqual({ outcome: "decline" });

    const complex = await openSession({
      vendorRequests: [
        {
          id: "elicit-complex",
          method: "_x.ai/mcp/elicit",
          params: {
            serverName: "tools",
            message: "Nested",
            mode: "form",
            requestedSchema: {
              type: "object",
              properties: { nested: { type: "object", properties: { a: { type: "string" } } } },
            },
          },
        },
      ],
    });
    await complex.startPrompt();
    await expect(complex.vendorReplyFor("elicit-complex")).resolves.toEqual({ outcome: "decline" });
  });
});

describe("Grok Build mid-turn steering", () => {
  it("steers text-only follow-ups through _x.ai/interject without sending a second prompt", async () => {
    const session = await openSession({ holdPromptUntilInterject: true });
    await session.startPrompt();
    await session.until("session.turn", (event) => event.state === "started");

    await session.connection.send({
      type: "session.prompt",
      sessionId: "session",
      prompt: {
        clientMessageId: "steer-1",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Actually say INTERJECT_OK" }] },
      },
    });
    await session.until("session.turn", (event) => event.state === "completed");

    const log = await session.readLog();
    expect(log.filter((entry) => entry.method === "_x.ai/interject")).toEqual([
      expect.objectContaining({
        params: { sessionId: "parent-session", text: "Actually say INTERJECT_OK" },
      }),
    ]);
    expect(log.filter((entry) => entry.method === "session/prompt")).toHaveLength(1);
  });

  it("falls back when prompt contains images or _x.ai/interject fails or returns non-queued", async () => {
    const imageSession = await openSession({ holdPromptForCancel: true });
    await imageSession.startPrompt();
    await imageSession.until("session.turn", (event) => event.state === "started");
    await imageSession.connection.send({
      type: "session.prompt",
      sessionId: "session",
      prompt: {
        clientMessageId: "img-steer",
        delivery: "steer",
        input: {
          type: "message",
          content: [
            { type: "text", text: "Look at this" },
            { type: "image", mimeType: "image/png", data: "AAAA" },
          ],
        },
      },
    });
    await imageSession.connection.send({
      type: "session.interrupt",
      requestId: "stop-img",
      sessionId: "session",
    });
    await imageSession.until("session.turn", (event) => event.state !== "started");
    const log = await imageSession.readLog();
    expect(log.filter((entry) => entry.method === "_x.ai/interject")).toEqual([]);

    const textPrompt: ProviderPrompt = {
      clientMessageId: "text-steer",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Follow up" }] },
    };
    const baseCtx = {
      sessionId: "session",
      nativeSessionId: "parent-session",
      emit: () => undefined,
      agentMetadata: null,
    };
    await expect(
      steerGrokPrompt(textPrompt, {
        ...baseCtx,
        request: async () => {
          throw new Error("Method not found");
        },
      }),
    ).resolves.toBe("pass");
    await expect(
      steerGrokPrompt(textPrompt, {
        ...baseCtx,
        request: async () => ({ status: "queued" }),
      }),
    ).resolves.toBe("steered");
    await expect(
      steerGrokPrompt(textPrompt, {
        ...baseCtx,
        request: async () => ({ result: { status: "rejected" } }),
      }),
    ).resolves.toBe("pass");
  });
});

describe("Grok Build usage, HookDenied, retry notices, and background tasks", () => {
  it("ignores all-zero response_completed usage and reports real context + cumulative tokens", async () => {
    const session = await openSession({
      models: {
        currentModelId: "grok-4.7",
        availableModels: [
          { modelId: "grok-4.7", name: "Grok 4.7", _meta: { totalContextTokens: 256000 } },
        ],
      },
      notifications: [
        {
          method: "_x.ai/session_notification",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "response_completed",
              usage: {
                input_tokens: 0,
                output_tokens: 0,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
                reasoning_tokens: 0,
              },
            },
          },
        },
        {
          method: "_x.ai/session_notification",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "turn_completed",
              prompt_id: "p1",
              stop_reason: "end_turn",
              usage: {
                inputTokens: 91317,
                outputTokens: 361,
                totalTokens: 91678,
                cachedReadTokens: 72000,
              },
            },
          },
        },
        {
          method: "_x.ai/session/update",
          params: {
            sessionId: "parent-session",
            update: { sessionUpdate: "retry_state", type: "failed", message: "Upstream timed out" },
          },
        },
        {
          method: "_x.ai/session_notification",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "task_backgrounded",
              task_id: "bg-1",
              command: "npm run dev",
              description: "Dev server",
            },
          },
        },
        {
          method: "_x.ai/session_notification",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "task_completed",
              task_snapshot: {
                task_id: "bg-1",
                command: "npm run dev",
                description: "Dev server",
                exit_code: 0,
                summary: "Ready",
              },
            },
          },
        },
      ],
      promptResult: {
        stopReason: "end_turn",
        _meta: {
          totalTokens: 26436,
          inputTokens: 77167,
          outputTokens: 308,
          cachedReadTokens: 69632,
          usage: {
            inputTokens: 91317,
            outputTokens: 361,
            totalTokens: 91678,
            cachedReadTokens: 72000,
          },
        },
      },
    });
    await session.connection.send({ type: "catalog", requestId: "cat" });
    await session.until("catalog");
    await session.startPrompt();
    await session.until("session.turn", (event) => event.state === "completed");

    const usageEvents = session.events.filter((event) => event.type === "session.usage");
    expect(usageEvents.at(-1)?.usage).toEqual({
      inputTokens: 91317,
      outputTokens: 361,
      cachedInputTokens: 72000,
      contextWindowUsedTokens: 26436,
      contextWindowMaxTokens: 256000,
    });
    expect(usageEvents.some((e) => e.usage.inputTokens === 0)).toBe(false);

    const notice = await session.until("session.notice");
    expect(notice.notice).toMatchObject({
      severity: "error",
      description: "Upstream timed out",
    });

    const taskUpdates = session.events.filter(
      (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
        event.type === "timeline.item" &&
        event.item.type === "tool_call" &&
        event.item.id === "grok-task:bg-1",
    );
    expect(taskUpdates.map((e) => (e.item as { status: string }).status)).toEqual([
      "running",
      "completed",
    ]);
  });

  it("reports HookDenied cancellations as failed turns", async () => {
    const session = await openSession({
      promptResult: {
        stopReason: "cancelled",
        _meta: {
          cancellationCategory: "HookDenied",
          cancellationContext: { reason: "Blocked by pre-commit hook" },
        },
      },
    });
    await session.startPrompt();
    const turn = await session.until("session.turn", (event) => event.state !== "started");
    expect(turn).toMatchObject({
      state: "failed",
      error: { message: "Blocked by pre-commit hook" },
    });
  });
});

describe("Grok Build wire-streamed subagents", () => {
  const childId = "910f2288-1631-4b45-b639-1b64a22f5264";
  const spawnToolId = "call-spawn\nfc_2fc6";

  it("strips machine wrapper blocks", () => {
    expect(
      stripSubagentMachineBlocks(
        "SUB_OK\n\n<subagent_meta>id=abc, turns=1</subagent_meta>\n\n<subagent_result>subagent_id: abc</subagent_result>",
      ),
    ).toBe("SUB_OK");
  });

  it("routes child transcript to the subsession with zero parent leak", async () => {
    const session = await openSession({
      notifications: [
        {
          method: "session/update",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: spawnToolId,
              title: "spawn_subagent",
              rawInput: { description: "Return SUB_OK", prompt: "Return SUB_OK" },
            },
          },
        },
        {
          method: "_x.ai/session_notification",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "subagent_spawned",
              subagent_id: childId,
              parent_session_id: "parent-session",
              child_session_id: childId,
              subagent_type: "general-purpose",
              description: "Return SUB_OK",
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId: childId,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "Return SUB_OK" },
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId: childId,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Thinking..." },
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId: childId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "SUB" },
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId: childId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "_OK\n\n<subagent_meta>id=910f2288, turns=1</subagent_meta>",
              },
            },
          },
        },
        {
          method: "_x.ai/session_notification",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "subagent_finished",
              subagent_id: childId,
              child_session_id: childId,
              status: "completed",
              tokens_used: 0,
              output: "SUB_OK",
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: spawnToolId,
              status: "completed",
              rawOutput: {
                type: "SubagentCompleted",
                output: "SUB_OK\n\n<subagent_result>subagent_id: 910f2288</subagent_result>",
                subagent_id: childId,
                subagent_type: "general-purpose",
              },
            },
          },
        },
      ],
    });
    await session.startPrompt();
    const opened = await session.until("session.opened", (event) => event.sessionId === childId);
    expect(opened).toMatchObject({
      parentSessionId: "session",
      toolCallId: spawnToolId,
      restoration: "parent",
      title: "Return SUB_OK",
    });

    const childDone = await session.until(
      "session.turn",
      (event) => event.sessionId === childId && event.state === "completed",
    );
    expect(childDone.state).toBe("completed");

    const childMessages = session.events.filter(
      (event): event is Extract<ProviderEvent, { type: "timeline.item" }> =>
        event.type === "timeline.item" &&
        event.sessionId === childId &&
        event.item.type === "assistant_message",
    );
    expect(childMessages.at(-1)?.item).toMatchObject({ text: "SUB_OK" });

    // Parent timeline never receives child assistant_message or reasoning chunks.
    const leaked = session.events.filter(
      (event) =>
        event.type === "timeline.item" &&
        event.sessionId === "session" &&
        (event.item.type === "assistant_message" || event.item.type === "reasoning"),
    );
    expect(leaked).toEqual([]);

    const parentSpawnTool = await session.until(
      "timeline.item",
      (event) =>
        event.sessionId === "session" &&
        event.item.type === "tool_call" &&
        event.item.id === spawnToolId &&
        event.item.status === "completed",
    );
    expect(parentSpawnTool.item).toMatchObject({
      detail: { type: "sub_agent", childSessionId: childId, log: "SUB_OK" },
    });
  });

  it("tolerates trailing subagent_finished after session/cancel", async () => {
    const session = await openSession({
      holdPromptForCancel: true,
      notifications: [
        {
          method: "_x.ai/session_notification",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "subagent_spawned",
              subagent_id: childId,
              child_session_id: childId,
              description: "Background worker",
            },
          },
        },
      ],
      trailingNotificationsAfterCancel: [
        {
          method: "_x.ai/session_notification",
          params: {
            sessionId: "parent-session",
            update: {
              sessionUpdate: "subagent_finished",
              subagent_id: childId,
              child_session_id: childId,
              status: "cancelled",
              output: null,
            },
          },
        },
      ],
    });
    await session.startPrompt();
    await session.until("session.opened", (event) => event.sessionId === childId);
    await session.connection.send({
      type: "session.interrupt",
      requestId: "stop-cancel",
      sessionId: "session",
    });

    const parentCancelled = await session.until(
      "session.turn",
      (event) => event.sessionId === "session" && event.state === "canceled",
    );
    expect(parentCancelled.state).toBe("canceled");

    const childCancelled = await session.until(
      "session.turn",
      (event) => event.sessionId === childId && event.state === "canceled",
    );
    expect(childCancelled.state).toBe("canceled");
  });
});
