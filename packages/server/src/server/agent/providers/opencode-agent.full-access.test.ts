import { describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { OpenCodeAgentClient } from "./opencode-agent.js";
import {
  idleEvent,
  TestOpenCodeClient,
  TestOpenCodeHarness,
} from "./opencode/test-utils/test-opencode-harness.js";

interface MockOpenCodeClientOptions {
  agents?: unknown[];
  events?: unknown[];
}

function mockOpenCodeClient(options: MockOpenCodeClientOptions = {}) {
  const runtime = new TestOpenCodeHarness();
  const openCodeClient = new TestOpenCodeClient();
  openCodeClient.appAgentsResponse = { data: options.agents ?? [] };
  openCodeClient.sessionPromptAsyncEvents = options.events ?? [idleEvent()];
  openCodeClient.providerListResponse = {
    data: {
      connected: ["openai"],
      all: [{ id: "openai", source: "env", models: {} }],
    },
  };
  runtime.enqueueClient(openCodeClient);

  return { openCodeClient, runtime };
}

function toolPermissionEvent(): unknown {
  return {
    type: "permission.asked",
    properties: {
      id: "permission-1",
      sessionID: "session-1",
      permission: "bash",
      patterns: [],
      metadata: {
        command: "npm test",
        reason: "Run verification",
      },
    },
  };
}

function questionEvent(questionOverrides: Record<string, unknown> = {}): unknown {
  return {
    type: "question.asked",
    properties: {
      id: "question-1",
      sessionID: "session-1",
      questions: [
        {
          question: "Which option should OpenCode use?",
          header: "Decision",
          options: [{ label: "Proceed", description: "Continue with the change" }],
          ...questionOverrides,
        },
      ],
      tool: {
        messageID: "message-1",
        callID: "call-1",
      },
    },
  };
}

describe("OpenCode auto_accept feature", () => {
  test("lists discovered OpenCode modes without injecting defaults", async () => {
    const { runtime } = mockOpenCodeClient({
      agents: [
        { name: "build", mode: "primary", hidden: false, description: "Build agent" },
        { name: "paseo-custom", mode: "primary", hidden: false, description: "Custom agent" },
      ],
    });

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const { modes } = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/project",
      force: false,
    });

    expect(modes.map((mode) => mode.id)).toEqual(["build", "paseo-custom"]);
  });

  test("returns no modes when discovery finds none, rather than fabricating defaults", async () => {
    const { runtime } = mockOpenCodeClient({ agents: [] });

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const { modes } = await client.fetchCatalog({
      scope: "workspace",
      cwd: "/tmp/project",
      force: false,
    });

    // OpenCode users can rename/delete any agent, so a hardcoded fallback could
    // validate a mode that doesn't exist. Empty is the honest answer.
    expect(modes).toEqual([]);
  });

  test("lists auto accept as a provider control", async () => {
    const { runtime } = mockOpenCodeClient();

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    await expect(
      client.listControls({
        provider: "opencode",
        cwd: "/tmp/project",
        providerOptions: { auto_accept: true },
      }),
    ).resolves.toEqual({
      controls: [
        expect.objectContaining({ type: "toggle", key: "auto_accept", label: "Auto Accept" }),
      ],
      options: { auto_accept: true },
    });
  });

  test("restores the provider default after selecting a named agent", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient();
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });

    try {
      expect(await session.getCurrentMode()).toBeNull();
      const restoreDefault = session.preparePromptModeChange?.("plan");
      if (!restoreDefault) throw new Error("Missing OpenCode default rollback");

      await session.setMode("plan");
      await session.run("Use the selected agent");
      expect(openCodeClient.calls.sessionPromptAsync.at(-1)).toHaveProperty("agent", "plan");

      await restoreDefault();
      expect(await session.getCurrentMode()).toBeNull();
      await session.run("Use the configured default");
      expect(openCodeClient.calls.sessionPromptAsync.at(-1)).not.toHaveProperty("agent");
    } finally {
      await session.close();
    }
  });

  test("rejects the legacy full-access alias before it can enable Auto Accept during startup", async () => {
    const { runtime } = mockOpenCodeClient();
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      expect(() => session.preparePromptModeChange?.("full-access")).toThrow(
        "legacy full-access setting must be changed outside prompt startup",
      );
      expect(await session.getCurrentMode()).toBeNull();
      expect(events.some((event) => event.type === "options_changed")).toBe(false);
    } finally {
      await session.close();
    }
  });

  test("keeps legacy full-access as an alias for build plus auto accept", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient();

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      modeId: "full-access",
    });

    expect(await session.getCurrentMode()).toBe("build");
    expect(session.controls).toEqual([expect.objectContaining({ key: "auto_accept" })]);

    await session.run("Implement the change");

    expect(openCodeClient.calls.sessionPromptAsync).toHaveLength(1);
    expect(openCodeClient.calls.sessionPromptAsync[0]).toEqual(
      expect.objectContaining({ agent: "build" }),
    );

    await session.close();
  });

  test("reports the Auto Accept that legacy full-access turned on, when it opens or resumes", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient();
    runtime.enqueueClient(openCodeClient);
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });

    const created = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      modeId: "full-access",
    });
    expect(created.openOptionsPatch).toEqual({ auto_accept: true });
    await created.close();

    const resumed = await client.resumeSession(
      { provider: "opencode", sessionId: "session-1" },
      { cwd: "/tmp/project", modeId: "full-access" },
    );
    expect(resumed.openOptionsPatch).toEqual({ auto_accept: true });
    await resumed.close();
  });

  test("reports nothing when Auto Accept was already on", async () => {
    const { runtime } = mockOpenCodeClient();
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });

    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      modeId: "full-access",
      providerOptions: { auto_accept: true },
    });

    expect(session.openOptionsPatch).toEqual({});
    await session.close();
  });

  test("resolves legacy full-access for provider-driven child creation", () => {
    const client = new OpenCodeAgentClient(createTestLogger());

    expect(
      client.resolveCreateConfig({
        provider: "opencode",
        requestedMode: "full-access",
        providerOptions: undefined,
        parent: null,
        unattended: false,
        availableModes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
      }),
    ).toEqual({ modeId: "build", providerOptions: { auto_accept: true } });
  });

  test("inherits unattended callers as auto accept with OpenCode's default agent", () => {
    const client = new OpenCodeAgentClient(createTestLogger());

    // Unattendedness is carried by auto_accept, not by a specific agent. The
    // mode stays unset so OpenCode picks its own default agent — `build` may
    // not exist in the user's OpenCode config.
    expect(
      client.resolveCreateConfig({
        provider: "opencode",
        requestedMode: undefined,
        providerOptions: undefined,
        parent: {
          provider: "claude",
          modeId: "bypassPermissions",
          isUnattended: true,
        },
        unattended: true,
        availableModes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
      }),
    ).toEqual({ modeId: undefined, providerOptions: { auto_accept: true } });
  });

  test("defaults unattended creation without a parent to auto accept with OpenCode's default agent", () => {
    const client = new OpenCodeAgentClient(createTestLogger());

    expect(
      client.resolveCreateConfig({
        provider: "opencode",
        requestedMode: undefined,
        providerOptions: undefined,
        parent: null,
        unattended: true,
        availableModes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
      }),
    ).toEqual({ modeId: undefined, providerOptions: { auto_accept: true } });
  });

  test("preserves the selected OpenCode agent when inheriting auto accept from an OpenCode parent", () => {
    const client = new OpenCodeAgentClient(createTestLogger());

    expect(
      client.resolveCreateConfig({
        provider: "opencode",
        requestedMode: undefined,
        providerOptions: undefined,
        parent: {
          provider: "opencode",
          modeId: "paseo-custom",
          isUnattended: true,
        },
        unattended: true,
        availableModes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
          { id: "paseo-custom", label: "Paseo Custom" },
        ],
      }),
    ).toEqual({ modeId: "paseo-custom", providerOptions: { auto_accept: true } });
  });

  test("inherits auto accept from an OpenCode parent when the child chooses a mode", () => {
    const client = new OpenCodeAgentClient(createTestLogger());

    expect(
      client.resolveCreateConfig({
        provider: "opencode",
        requestedMode: "base",
        providerOptions: undefined,
        parent: {
          provider: "opencode",
          modeId: "orchestrator",
          isUnattended: true,
        },
        unattended: true,
        availableModes: [
          { id: "build", label: "Build" },
          { id: "base", label: "Base" },
          { id: "orchestrator", label: "Orchestrator" },
        ],
      }),
    ).toEqual({ modeId: "base", providerOptions: { auto_accept: true } });
  });

  test("auto-approves tool permissions when auto accept is enabled", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient({
      events: [toolPermissionEvent(), idleEvent()],
    });
    const receivedEvents: AgentStreamEvent[] = [];

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      providerOptions: { auto_accept: true },
    });
    session.subscribe((event) => receivedEvents.push(event));

    await session.run("Run verification");

    expect(openCodeClient.calls.permissionReply).toHaveLength(1);
    expect(openCodeClient.calls.permissionReply[0]).toEqual({
      requestID: "permission-1",
      directory: "/tmp/project",
      reply: "once",
    });
    expect(receivedEvents.filter((event) => event.type === "permission_requested")).toEqual([]);
    expect(session.getPendingPermissions()).toEqual([]);

    await session.close();
  });

  test("rejects a live auto_accept the creation schema would reject, and keeps approving", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient({
      events: [toolPermissionEvent(), idleEvent()],
    });
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      providerOptions: { auto_accept: true },
    });

    await expect(session.applyOptions?.({ auto_accept: "yes" })).rejects.toThrow(/auto_accept/);
    await session.run("Run verification");

    expect(openCodeClient.calls.permissionReply).toHaveLength(1);
    await session.close();
  });

  test("rejects a live permission change the running session cannot apply", async () => {
    const { runtime } = mockOpenCodeClient({ events: [idleEvent()] });
    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      providerOptions: { permission: "allow" },
    });

    await expect(session.applyOptions?.({ permission: "deny" })).rejects.toThrow(
      /permission.*cannot change on a running session/,
    );
    await expect(
      session.applyOptions?.({ permission: "allow", auto_accept: true }),
    ).resolves.toBeUndefined();
    await session.close();
  });

  test("stops auto-approving once auto_accept is removed", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient({
      events: [toolPermissionEvent(), idleEvent()],
    });

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      providerOptions: { auto_accept: true },
    });

    await session.applyOptions?.({ auto_accept: null });
    await session.startTurn("Run verification");
    await vi.waitFor(() => expect(session.getPendingPermissions()).toHaveLength(1));

    expect(openCodeClient.calls.permissionReply).toHaveLength(0);

    await session.close();
  });

  test("keeps questions separate from auto accept tool approval", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient({
      events: [questionEvent(), idleEvent()],
    });
    const receivedEvents: AgentStreamEvent[] = [];

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
      providerOptions: { auto_accept: true },
    });
    session.subscribe((event) => receivedEvents.push(event));

    await session.run("Ask a question");

    expect(receivedEvents.filter((event) => event.type === "permission_requested")).toEqual([
      expect.objectContaining({
        request: expect.objectContaining({
          id: "question-1",
          kind: "question",
        }),
      }),
    ]);
    expect(session.getPendingPermissions()).toHaveLength(1);

    await session.respondToPermission("question-1", {
      behavior: "allow",
      updatedInput: { answers: { Decision: "Proceed" } },
    });

    expect(openCodeClient.calls.questionReply).toHaveLength(1);
    expect(openCodeClient.calls.questionReply[0]).toEqual({
      requestID: "question-1",
      directory: "/tmp/project",
      answers: [["Proceed"]],
    });
    expect(openCodeClient.calls.permissionReply).toEqual([]);
    expect(session.getPendingPermissions()).toEqual([]);

    await session.close();
  });

  test("surfaces OpenCode questions with a free-write answer option", async () => {
    const { openCodeClient, runtime } = mockOpenCodeClient({
      events: [questionEvent({ custom: false }), idleEvent()],
    });
    const receivedEvents: AgentStreamEvent[] = [];

    const client = new OpenCodeAgentClient(createTestLogger(), undefined, {
      serverManager: runtime,
      createClient: runtime.createClient,
    });
    const session = await client.createSession({
      provider: "opencode",
      cwd: "/tmp/project",
    });
    session.subscribe((event) => receivedEvents.push(event));

    await session.run("Ask a question");

    expect(receivedEvents.filter((event) => event.type === "permission_requested")).toEqual([
      expect.objectContaining({
        request: expect.objectContaining({
          id: "question-1",
          kind: "question",
          input: {
            questions: [
              {
                question: "Which option should OpenCode use?",
                header: "Decision",
                options: [{ label: "Proceed", description: "Continue with the change" }],
                allowOther: true,
              },
            ],
          },
        }),
      }),
    ]);

    await session.respondToPermission("question-1", {
      behavior: "allow",
      updatedInput: { answers: { Decision: "Use another answer" } },
    });

    expect(openCodeClient.calls.questionReply).toEqual([
      {
        requestID: "question-1",
        directory: "/tmp/project",
        answers: [["Use another answer"]],
      },
    ]);

    await session.close();
  });
});
