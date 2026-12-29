import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { createTestLogger } from "../../../../../test-utils/test-logger.js";
import type { V2Api } from "./api.js";
import { OpenCodeV2AgentClient } from "./agent.js";
import { V2Harness } from "../test-utils/v2-harness.js";
import { HttpMcpFixture } from "../test-utils/mcp-fixtures.js";
import { OpenCodeBridge } from "../bridge.js";
import { ClientError, type FormInfo, type SessionMessageInfo } from "@opencode/client";
import { OpenCodeHttpError } from "../http-error.js";
import type { AgentPermissionResponse } from "../../../agent-sdk-types.js";
import { answerFromToolPolicy } from "../../../tool-policy.js";

describe("OpenCode v2 denial reasons", () => {
  test.each<{
    response: AgentPermissionResponse;
    decision: "reject" | "once" | "always";
    message?: string;
  }>([
    {
      response: { behavior: "deny", message: "Use the existing file instead." },
      decision: "reject",
      message: "Use the existing file instead.",
    },
    { response: { behavior: "deny" }, decision: "reject" },
    { response: { behavior: "allow" }, decision: "once" },
    { response: { behavior: "allow", selectedActionId: "always" }, decision: "always" },
  ])("preserves a permission response: $response", async ({ response, decision, message }) => {
    const harness = new V2Harness();
    let pending = true;
    harness.api.permission.list = async () =>
      pending
        ? [{ id: "approval", sessionID: "session", action: "shell", resources: ["pwd"] }]
        : [];
    const replies: Parameters<V2Api["permission"]["reply"]>[0][] = [];
    harness.api.permission.reply = async (input) => {
      replies.push(input);
      pending = false;
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      await session.respondToPermission("approval", response);
      expect(replies).toEqual([
        {
          sessionID: "session",
          requestID: "approval",
          decision,
          ...(message === undefined ? {} : { message }),
        },
      ]);
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("sends a reason when a tool policy denies, so the turn continues", async () => {
    const harness = new V2Harness();
    harness.api.permission.list = async () => [
      { id: "approval", sessionID: "session", action: "shell", resources: ["pwd"] },
    ];
    const replies: Parameters<V2Api["permission"]["reply"]>[0][] = [];
    harness.api.permission.reply = async (input) => {
      replies.push(input);
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      const answer = answerFromToolPolicy(
        { preapproved: [], unmatched: "deny", denyMessage: "  " },
        { id: "approval", provider: "opencode", kind: "tool", name: "shell" },
      );
      await session.respondToPermission("approval", answer!);

      expect(replies).toEqual([
        {
          sessionID: "session",
          requestID: "approval",
          decision: "reject",
          message: expect.stringMatching(/\S/),
        },
      ]);
    } finally {
      await session.close();
    }
  });

  test.each([true, false])(
    "explains cards superseded by a steer when clearing is %s",
    async (clearPendingPermissions) => {
      const harness = new V2Harness();
      harness.autoComplete = false;
      let pending = true;
      harness.api.permission.list = async () =>
        pending
          ? [{ id: "approval", sessionID: "session", action: "shell", resources: ["pwd"] }]
          : [];
      const replies: Parameters<V2Api["permission"]["reply"]>[0][] = [];
      harness.api.permission.reply = async (input) => {
        replies.push(input);
        pending = false;
      };
      const client = new OpenCodeV2AgentClient({
        logger: createTestLogger(),
        runtime: harness.runtime,
      });
      const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
      try {
        const { turnId } = await session.startTurn("Run pwd");
        await expect.poll(() => harness.prompts).toEqual(["Run pwd"]);
        await expect(
          session.steerActiveTurn!("go ahead", { expectedTurnId: turnId, clearPendingPermissions }),
        ).resolves.toEqual({ status: "accepted" });
        expect(harness.prompts).toEqual(["Run pwd", "go ahead"]);
        expect(replies).toEqual(
          clearPendingPermissions
            ? [
                {
                  sessionID: "session",
                  requestID: "approval",
                  decision: "reject",
                  message:
                    "The user answered with a message instead of approving. Their message follows.",
                },
              ]
            : [],
        );
        expect(session.getPendingPermissions()).toHaveLength(clearPendingPermissions ? 0 : 1);
      } finally {
        await session.close();
      }
    },
  );
});

describe("OpenCode v2 questions", () => {
  test("maps selected labels to native values and parses numeric and boolean answers", async () => {
    const harness = new V2Harness();
    harness.api.session.form.list = async () => [
      {
        id: "question",
        sessionID: "session",
        title: "Preferences",
        fields: [
          { key: "color", type: "string", options: [{ label: "Blue", value: "blue-id" }] },
          {
            key: "features",
            type: "multiselect",
            options: [{ label: "Search", value: "search-id" }],
          },
          { key: "count", type: "integer" },
          { key: "enabled", type: "boolean" },
        ],
      },
    ];
    const answers: Parameters<V2Api["session"]["form"]["reply"]>[0][] = [];
    harness.api.session.form.reply = async (input) => {
      answers.push(input);
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      expect(session.getPendingPermissions()).toHaveLength(1);
      await session.respondToPermission("question", {
        behavior: "allow",
        updatedInput: {
          answers: {
            color: "Blue",
            features: ["Search"],
            count: "3",
            enabled: "false",
          },
        },
      });
      expect(answers).toEqual([
        {
          sessionID: "session",
          formID: "question",
          answer: {
            color: "blue-id",
            features: ["search-id"],
            count: 3,
            enabled: false,
          },
        },
      ]);
      expect(session.getPendingPermissions()).toHaveLength(0);
    } finally {
      await session.close();
    }
  });
});

describe("OpenCode v2 question tool", () => {
  test("shows the question text and accepts a typed answer", async () => {
    const harness = new V2Harness();
    harness.api.session.form.list = async () => [
      {
        id: "question",
        sessionID: "session",
        title: "Questions",
        fields: [
          {
            key: "q0",
            title: "Next task",
            description: "What would you like me to work on next?",
            type: "string",
            options: [
              { value: "Explore", label: "Explore", description: "Map the codebase" },
              { value: "Fix a bug", label: "Fix a bug", description: "Track down a bug" },
            ],
            custom: true,
          },
        ],
      },
    ];
    const answers: Parameters<V2Api["session"]["form"]["reply"]>[0][] = [];
    harness.api.session.form.reply = async (input) => {
      answers.push(input);
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      const [request] = session.getPendingPermissions();
      expect(request.input).toEqual({
        questions: [
          {
            header: "Next task",
            question: "What would you like me to work on next?",
            options: [
              { value: "Explore", label: "Explore", description: "Map the codebase" },
              { value: "Fix a bug", label: "Fix a bug", description: "Track down a bug" },
            ],
            multiSelect: false,
            allowOther: true,
          },
        ],
      });
      await session.respondToPermission("question", {
        behavior: "allow",
        updatedInput: { answers: { "Next task": "Write the release notes" } },
      });
      expect(answers).toEqual([
        {
          sessionID: "session",
          formID: "question",
          answer: { q0: "Write the release notes" },
        },
      ]);
    } finally {
      await session.close();
    }
  });

  test("answers a multi-select question with the checked options and a typed answer", async () => {
    const harness = new V2Harness();
    harness.api.session.form.list = async () => [
      {
        id: "question",
        sessionID: "session",
        title: "Questions",
        fields: [
          {
            key: "q0",
            title: "Fixes",
            description: "Which fixes should I make?",
            type: "multiselect",
            options: [
              { value: "delete", label: "Delete both" },
              { value: "delete-and-fix", label: "Delete both, fix code" },
              { value: "email", label: "Email the user" },
            ],
            custom: true,
          },
        ],
      },
    ];
    const answers: Parameters<V2Api["session"]["form"]["reply"]>[0][] = [];
    harness.api.session.form.reply = async (input) => {
      answers.push(input);
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      const [request] = session.getPendingPermissions();
      expect(request.input).toMatchObject({ questions: [{ header: "Fixes", multiSelect: true }] });
      await session.respondToPermission("question", {
        behavior: "allow",
        updatedInput: {
          answers: { Fixes: "Delete both, fix code, Email the user, Also check the logs" },
        },
      });
      expect(answers).toEqual([
        {
          sessionID: "session",
          formID: "question",
          answer: { q0: ["delete-and-fix", "email", "Also check the logs"] },
        },
      ]);
      expect(session.getPendingPermissions()).toHaveLength(0);
    } finally {
      await session.close();
    }
  });

  test("rejects typed text on a multi-select question that has no typed answer", async () => {
    const harness = new V2Harness();
    harness.api.session.form.list = async () => [
      {
        id: "question",
        sessionID: "session",
        title: "Questions",
        fields: [
          {
            key: "q0",
            title: "Fixes",
            type: "multiselect",
            options: [{ value: "delete", label: "Delete both" }],
          },
        ],
      },
    ];
    const answers: Parameters<V2Api["session"]["form"]["reply"]>[0][] = [];
    harness.api.session.form.reply = async (input) => {
      answers.push(input);
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      await expect(
        session.respondToPermission("question", {
          behavior: "allow",
          updatedInput: { answers: { Fixes: "Delete both, Something else" } },
        }),
      ).rejects.toThrow("Invalid answer for OpenCode question q0");
      expect(answers).toEqual([]);
    } finally {
      await session.close();
    }
  });
});

describe("OpenCode v2 permission routing", () => {
  test("routes a child approval back to its owning session", async () => {
    const harness = new V2Harness();
    const child = { ...harness.info, id: "child", parentID: "session" };
    harness.api.session.list = async (input) => ({
      data: input?.parentID === "session" ? [child] : [],
      cursor: {},
    });
    harness.api.permission.list = async (input) =>
      input.sessionID === "child"
        ? [{ id: "child-permission", sessionID: "child", action: "shell", resources: ["pwd"] }]
        : [];
    const replies: Parameters<V2Api["permission"]["reply"]>[0][] = [];
    harness.api.permission.reply = async (input) => {
      replies.push(input);
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      expect(session.getPendingPermissions()).toHaveLength(1);
      await session.respondToPermission("child-permission", {
        behavior: "allow",
        selectedActionId: "once",
      });
      expect(replies).toEqual([
        { sessionID: "child", requestID: "child-permission", decision: "once" },
      ]);
    } finally {
      await session.close();
    }
  });

  test("clears an approval resolved by another native client", async () => {
    const harness = new V2Harness();
    harness.api.permission.list = async () => [
      { id: "approval", sessionID: "session", action: "shell", resources: ["pwd"] },
    ];
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      expect(session.getPendingPermissions()).toHaveLength(1);
      harness.api.permission.list = async () => [];
      harness.push({
        id: "resolved",
        created: 2,
        type: "permission.replied",
        data: { sessionID: "session", requestID: "approval", reply: "once" },
      });
      await expect.poll(() => session.getPendingPermissions()).toEqual([]);
    } finally {
      await session.close();
    }
  });
});

// OpenCode drops a pending request without a `permission.replied` event when the tool call that
// asked is interrupted, and answers a later reply to it with HTTP 404.
describe("OpenCode v2 requests that OpenCode dropped", () => {
  function droppingHarness() {
    const harness = new V2Harness();
    harness.autoComplete = false;
    const state = { dropped: false };
    harness.api.permission.list = async () =>
      state.dropped
        ? []
        : [{ id: "approval", sessionID: "session", action: "shell", resources: ["sudo -n true"] }];
    harness.api.permission.reply = async (input) => {
      if (state.dropped)
        // The client reports a failed response as a transport error caused by Paseo's check.
        throw new ClientError("Transport", {
          cause: new OpenCodeHttpError({
            operation: `/api/session/${input.sessionID}/permission/${input.requestID}/reply`,
            status: 404,
            html: false,
          }),
        });
      state.dropped = true;
    };
    return { harness, state };
  }

  async function startSession(harness: V2Harness) {
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    const resolved: string[] = [];
    session.subscribe((event) => {
      if (event.type === "permission_resolved") resolved.push(event.requestId);
    });
    return { session, resolved };
  }

  test("a steer accepts and clears an approval that OpenCode dropped", async () => {
    const { harness, state } = droppingHarness();
    const { session, resolved } = await startSession(harness);
    try {
      const { turnId } = await session.startTurn("Run sudo -n true");
      await expect.poll(() => harness.prompts).toEqual(["Run sudo -n true"]);
      expect(session.getPendingPermissions()).toHaveLength(1);
      state.dropped = true;
      await expect(
        session.steerActiveTurn!("Never mind", {
          expectedTurnId: turnId,
          clearPendingPermissions: true,
        }),
      ).resolves.toEqual({ status: "accepted" });
      expect(session.getPendingPermissions()).toEqual([]);
      expect(resolved).toEqual(["approval"]);
    } finally {
      await session.close();
    }
  });

  test("answering an approval that OpenCode dropped clears it", async () => {
    const { harness, state } = droppingHarness();
    const { session, resolved } = await startSession(harness);
    try {
      expect(session.getPendingPermissions()).toHaveLength(1);
      state.dropped = true;
      await session.respondToPermission("approval", { behavior: "allow" });
      expect(session.getPendingPermissions()).toEqual([]);
      expect(resolved).toEqual(["approval"]);
    } finally {
      await session.close();
    }
  });

  test("an interrupted turn clears an approval that OpenCode dropped without an event", async () => {
    const { harness, state } = droppingHarness();
    const { session, resolved } = await startSession(harness);
    try {
      await session.startTurn("Run sudo -n true");
      await expect.poll(() => harness.prompts).toEqual(["Run sudo -n true"]);
      expect(session.getPendingPermissions()).toHaveLength(1);
      state.dropped = true;
      harness.finishExecution("interrupted");
      await expect.poll(() => session.getPendingPermissions()).toEqual([]);
      expect(resolved).toEqual(["approval"]);
    } finally {
      await session.close();
    }
  });
});

describe("OpenCode v2 MCP tool identity", () => {
  test("names the server and tool on the permission request and the timeline", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-mcp-identity-"));
    const mcpServer = await HttpMcpFixture.start({ token: "secret", marker: "pong" });
    const bridge = new OpenCodeBridge({ paseoHome: home, logger: createTestLogger() });
    await bridge.start();
    const harness = new V2Harness();
    // OpenCode names the tool, and its permission action, `<server>_<tool>`.
    harness.api.permission.list = async () => [
      { id: "approval", sessionID: "session", action: "test_mcp_marker", resources: ["*"] },
    ];
    harness.history.push({
      id: "answer",
      type: "assistant",
      agent: "build",
      model: { providerID: "test", id: "model" },
      time: { created: 2, completed: 3 },
      content: [
        {
          type: "tool",
          id: "call-mcp",
          name: "test_mcp_marker",
          executed: false,
          state: { status: "completed", input: {}, content: [] },
          time: { created: 2, ran: 2, completed: 3 },
        },
      ],
    });
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
      bridge,
    });
    try {
      const session = await client.createSession({
        provider: "opencode",
        cwd: "/tmp/project",
        mcpServers: {
          test_mcp: {
            type: "http",
            url: mcpServer.url,
            headers: { Authorization: "Bearer secret" },
          },
        },
      });
      const mcp = { server: "test_mcp", tool: "marker" };
      try {
        expect(session.getPendingPermissions()).toMatchObject([{ name: "test_mcp_marker", mcp }]);
        const history = await Array.fromAsync(session.streamHistory());
        expect(history).toContainEqual(
          expect.objectContaining({
            item: expect.objectContaining({ name: "test_mcp_marker", mcp }),
          }),
        );
      } finally {
        await session.close();
      }
    } finally {
      await bridge.close();
      await mcpServer.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("OpenCode v2 global MCP elicitation forms", () => {
  function form(overrides: Partial<FormInfo> = {}): FormInfo {
    return {
      id: "frm_global",
      sessionID: "global",
      title: "osmates is requesting input",
      metadata: { kind: "mcp-elicitation", server: "osmates" },
      fields: [
        {
          key: "choice",
          title: "Choose",
          description: "Pick one",
          type: "string",
          options: [
            { value: "yes-id", label: "Yes" },
            { value: "no-id", label: "No" },
          ],
        },
      ],
      ...overrides,
    };
  }

  function toolMessage(status: "running" | "completed", name = "osmates_ask"): SessionMessageInfo {
    return {
      id: "answer",
      type: "assistant",
      agent: "build",
      model: { providerID: "test", id: "model" },
      time: { created: 2 },
      content: [
        {
          type: "tool",
          id: "call-mcp",
          name,
          state:
            status === "running"
              ? { status, input: {}, metadata: {} }
              : { status, input: {}, content: [], metadata: {} },
          time: { created: 2, ran: 2 },
        },
      ],
    };
  }

  function globalFormList(forms: FormInfo[]): V2Api["form"]["list"] {
    return async () => ({ location: { directory: "/tmp/project" }, data: forms });
  }

  test("surfaces a global form for an agent with a running tool from its server and answers as global", async () => {
    const harness = new V2Harness();
    harness.history.push(toolMessage("running"));
    const locations: Array<string | undefined> = [];
    harness.api.form.list = async (input) => {
      locations.push(input?.location?.directory);
      return { location: { directory: "/tmp/project" }, data: [form()] };
    };
    const answers: Parameters<V2Api["session"]["form"]["reply"]>[0][] = [];
    harness.api.session.form.reply = async (input) => {
      answers.push(input);
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      expect(locations).toContain("/tmp/project");
      const [request] = session.getPendingPermissions();
      expect(request).toMatchObject({
        id: "frm_global",
        provider: "opencode",
        kind: "question",
        name: "question",
        title: "osmates is requesting input",
        input: {
          questions: [
            {
              header: "Choose",
              question: "Pick one",
              options: [
                { value: "yes-id", label: "Yes" },
                { value: "no-id", label: "No" },
              ],
              multiSelect: false,
              allowOther: false,
            },
          ],
        },
      });
      await session.respondToPermission("frm_global", {
        behavior: "allow",
        updatedInput: { answers: { Choose: "Yes" } },
      });
      expect(answers).toEqual([
        {
          sessionID: "global",
          formID: "frm_global",
          answer: { choice: "yes-id" },
        },
      ]);
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test.each(["no running tool", "a completed tool", "a running tool from another server"])(
    "ignores a global form with %s",
    async (scenario) => {
      const harness = new V2Harness();
      if (scenario === "a completed tool") harness.history.push(toolMessage("completed"));
      if (scenario === "a running tool from another server") {
        harness.history.push(toolMessage("running", "other_ask"));
      }
      harness.api.form.list = globalFormList([form()]);
      const client = new OpenCodeV2AgentClient({
        logger: createTestLogger(),
        runtime: harness.runtime,
      });
      const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
      try {
        expect(session.getPendingPermissions()).toEqual([]);
      } finally {
        await session.close();
      }
    },
  );

  test("ignores a URL-mode global elicitation", async () => {
    const harness = new V2Harness();
    harness.history.push(toolMessage("running"));
    harness.api.form.list = globalFormList([
      form({
        fields: [
          {
            key: "elicitation",
            type: "external",
            url: "https://osmates.com/approval/1",
          },
        ],
      }),
    ]);
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("surfaces a global form created while its tool call runs and cancels it as global", async () => {
    const harness = new V2Harness();
    harness.autoComplete = false;
    harness.history.push(toolMessage("running"));
    let live: FormInfo[] = [];
    harness.api.form.list = async () => ({
      location: { directory: "/tmp/project" },
      data: live,
    });
    const cancels: Parameters<V2Api["session"]["form"]["cancel"]>[0][] = [];
    harness.api.session.form.cancel = async (input) => {
      cancels.push(input);
      live = [];
    };
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      expect(session.getPendingPermissions()).toEqual([]);
      live = [form()];
      harness.push({
        id: "form-created",
        created: 2,
        type: "form.created",
        data: { form: form() },
      });
      await expect.poll(() => session.getPendingPermissions()).toHaveLength(1);
      await session.respondToPermission("frm_global", { behavior: "deny" });
      expect(cancels).toEqual([{ sessionID: "global", formID: "frm_global" }]);
      expect(session.getPendingPermissions()).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("clears a pending global form when OpenCode cancels it", async () => {
    const harness = new V2Harness();
    harness.history.push(toolMessage("running"));
    let live: FormInfo[] = [form()];
    harness.api.form.list = async () => ({
      location: { directory: "/tmp/project" },
      data: live,
    });
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      expect(session.getPendingPermissions()).toHaveLength(1);
      live = [];
      harness.push({
        id: "form-cancelled",
        created: 3,
        type: "form.cancelled",
        data: { id: "frm_global", sessionID: "global" },
      });
      await expect.poll(() => session.getPendingPermissions()).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("clears a pending global form when its tool call stops running", async () => {
    const harness = new V2Harness();
    harness.autoComplete = false;
    harness.history.push(toolMessage("running"));
    harness.api.form.list = globalFormList([form()]);
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
    });
    const session = await client.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      expect(session.getPendingPermissions()).toHaveLength(1);
      harness.history.splice(0, harness.history.length, toolMessage("completed"));
      harness.push({
        id: "form-created-again",
        created: 4,
        type: "form.created",
        data: { form: form() },
      });
      await expect.poll(() => session.getPendingPermissions()).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("leaves a global form unclaimed while another session in the directory runs a tool from its server", async () => {
    const first = new V2Harness();
    const second = new V2Harness();
    first.info.id = "session-a";
    second.info.id = "session-b";
    for (const harness of [first, second]) {
      harness.history.push(toolMessage("running"));
      harness.api.form.list = globalFormList([form()]);
    }
    const clientA = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: first.runtime,
    });
    const clientB = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: second.runtime,
    });
    const sessionA = await clientA.createSession({ provider: "opencode", cwd: "/tmp/project" });
    const sessionB = await clientB.createSession({ provider: "opencode", cwd: "/tmp/project" });
    try {
      for (const [index, harness] of [first, second].entries()) {
        harness.push({
          id: `form-created-${index}`,
          created: 2 + index,
          type: "form.created",
          data: { form: form() },
        });
      }
      await expect.poll(() => sessionA.getPendingPermissions()).toEqual([]);
      await expect.poll(() => sessionB.getPendingPermissions()).toEqual([]);
      await sessionB.close();
      first.push({
        id: "form-created-again",
        created: 4,
        type: "form.created",
        data: { form: form() },
      });
      await expect.poll(() => sessionA.getPendingPermissions()).toHaveLength(1);
    } finally {
      await sessionA.close();
      await sessionB.close();
    }
  });

  test("does not surface a global form whose server only matches a running tool name prefix", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "paseo-opencode-global-prefix-"));
    const mcpServer = await HttpMcpFixture.start({ token: "secret", marker: "pong" });
    const bridge = new OpenCodeBridge({ paseoHome: home, logger: createTestLogger() });
    await bridge.start();
    const harness = new V2Harness();
    harness.history.push(toolMessage("running", "osmates_extra_marker"));
    harness.api.form.list = globalFormList([form()]);
    const client = new OpenCodeV2AgentClient({
      logger: createTestLogger(),
      runtime: harness.runtime,
      bridge,
    });
    try {
      const session = await client.createSession({
        provider: "opencode",
        cwd: "/tmp/project",
        mcpServers: {
          osmates_extra: {
            type: "http",
            url: mcpServer.url,
            headers: { Authorization: "Bearer secret" },
          },
        },
      });
      try {
        expect(session.getPendingPermissions()).toEqual([]);
      } finally {
        await session.close();
      }
    } finally {
      await bridge.close();
      await mcpServer.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
