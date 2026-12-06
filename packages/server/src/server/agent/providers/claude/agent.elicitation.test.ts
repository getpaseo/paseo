import { describe, expect, test } from "vitest";
import type {
  ElicitationRequest,
  ElicitationResult,
  OnElicitation,
  Query,
  SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryFactory } from "./query.js";
import type { AgentSession, AgentStreamEvent } from "../../agent-sdk-types.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";

// The SDK dependency receives the same elicitation callback as a real Claude process.
// Its stream stays open until close; permission state belongs entirely to the session.
function createSdkFake() {
  let onElicitation: OnElicitation | undefined;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const queryFactory: ClaudeQueryFactory = ({ options }) => {
    onElicitation = options.onElicitation;
    return {
      close: finish,
      return: async () => {
        finish();
        return { value: undefined, done: true };
      },
      [Symbol.asyncIterator]() {
        return {
          next: async (): Promise<IteratorResult<SDKMessage, void>> => {
            await finished;
            return { value: undefined, done: true };
          },
        };
      },
    } as Query;
  };
  return {
    queryFactory,
    elicit(request: ElicitationRequest, signal = new AbortController().signal) {
      if (!onElicitation) {
        // Without the callback the SDK declines every elicitation on its own (#3941).
        throw new Error("SDK elicitation callback was not configured");
      }
      return onElicitation(request, { signal, requestId: "control-request-1" });
    },
  };
}

// The approval the #3941 reproduction sends: a form with no fields.
const confirmation: ElicitationRequest = {
  serverName: "orders",
  mode: "form",
  message: "Approve this local diagnostic action? No message will be sent.",
  requestedSchema: { type: "object", properties: {} },
};

const form: ElicitationRequest = {
  serverName: "orders",
  mode: "form",
  message: "A few details first",
  requestedSchema: {
    type: "object",
    properties: {
      plan: {
        type: "string",
        title: "Plan",
        description: "Which plan should I order?",
        oneOf: [
          { const: "starter", title: "Starter" },
          { const: "pro", title: "Pro" },
        ],
      },
      updates: {
        type: "boolean",
        title: "Updates",
        description: "Send me updates?",
        default: false,
      },
    },
    required: ["plan"],
  },
};

async function startSession(options?: { internal?: boolean }) {
  const sdk = createSdkFake();
  const session = await new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: sdk.queryFactory,
    resolveBinary: async () => "/test/claude/bin",
  }).createSession({
    provider: "claude",
    cwd: process.cwd(),
    modeId: "bypassPermissions",
    ...(options?.internal ? { internal: true } : {}),
  });
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  await session.startTurn("Order seats");
  return { sdk, session, events };
}

function resolvedEvents(events: AgentStreamEvent[], requestId: string) {
  return events.filter(
    (event) => event.type === "permission_resolved" && event.requestId === requestId,
  );
}

async function settle(
  session: AgentSession,
  answer: Promise<ElicitationResult | null>,
): Promise<ElicitationResult | null> {
  try {
    return await answer;
  } finally {
    await session.close();
  }
}

describe("Claude MCP elicitation", () => {
  test("asks for approval and accepts with empty content", async () => {
    const { sdk, session, events } = await startSession();
    const answer = sdk.elicit(confirmation);
    const [request] = session.getPendingPermissions();
    expect(request).toMatchObject({
      kind: "tool",
      provider: "claude",
      title: "MCP approval: orders",
      description: "Approve this local diagnostic action? No message will be sent.",
    });
    expect(request!.input).toBeUndefined();
    expect(events).toContainEqual(
      expect.objectContaining({ type: "permission_requested", provider: "claude", request }),
    );

    await session.respondToPermission(request!.id, { behavior: "allow" });

    expect(await settle(session, answer)).toEqual({ action: "accept", content: {} });
    expect(resolvedEvents(events, request!.id)).toHaveLength(1);
  });

  test("shows a form as a question card and answers with typed values", async () => {
    const { sdk, session, events } = await startSession();
    const answer = sdk.elicit(form);
    const [request] = session.getPendingPermissions();
    expect(request).toMatchObject({
      kind: "question",
      provider: "claude",
      description: "A few details first",
      input: {
        questions: [
          { header: "Plan", options: [{ label: "Starter" }, { label: "Pro" }] },
          {
            header: "Updates",
            options: [{ label: "Yes" }, { label: "No", description: "Default" }],
          },
        ],
      },
    });

    await session.respondToPermission(request!.id, {
      behavior: "allow",
      updatedInput: { answers: { Plan: "Pro", Updates: "Yes" } },
    });

    expect(await settle(session, answer)).toEqual({
      action: "accept",
      content: { plan: "pro", updates: true },
    });
    expect(resolvedEvents(events, request!.id)).toHaveLength(1);
  });

  test.each([
    ["deny", { behavior: "deny", message: "Denied by user" }, "decline"],
    ["deny with interrupt", { behavior: "deny", interrupt: true }, "cancel"],
  ] as const)("maps %s to its MCP result", async (_label, response, action) => {
    const { sdk, session, events } = await startSession();
    const answer = sdk.elicit(form);
    const [request] = session.getPendingPermissions();

    await session.respondToPermission(request!.id, response);

    expect(await settle(session, answer)).toEqual({ action });
    expect(resolvedEvents(events, request!.id)).toHaveLength(1);
  });

  test("cancels when Claude aborts the request", async () => {
    const { sdk, session, events } = await startSession();
    const abort = new AbortController();
    const answer = sdk.elicit(confirmation, abort.signal);
    const [request] = session.getPendingPermissions();

    abort.abort();

    expect(await settle(session, answer)).toEqual({ action: "cancel" });
    expect(session.getPendingPermissions()).toEqual([]);
    expect(resolvedEvents(events, request!.id)).toHaveLength(1);
  });

  test("cancels open requests when the session closes", async () => {
    const { sdk, session, events } = await startSession();
    const answer = sdk.elicit(confirmation);
    const [request] = session.getPendingPermissions();

    await session.close();

    await expect(answer).resolves.toEqual({ action: "cancel" });
    expect(resolvedEvents(events, request!.id)).toHaveLength(1);
  });

  test.each([
    [
      "a link request",
      {
        serverName: "orders",
        mode: "url",
        message: "Connect your account",
        url: "https://example.com/connect",
        elicitationId: "elicitation-1",
      },
    ],
    [
      "a form field the card cannot show",
      {
        serverName: "orders",
        mode: "form",
        message: "How many seats?",
        requestedSchema: {
          type: "object",
          properties: { seats: { type: "integer", title: "Seats" } },
        },
      },
    ],
  ] satisfies Array<[string, ElicitationRequest]>)(
    "declines %s without asking, as ACP providers do",
    async (_label, request) => {
      const { sdk, session } = await startSession();
      const answer = sdk.elicit(request);

      expect(session.getPendingPermissions()).toEqual([]);
      expect(await settle(session, answer)).toEqual({ action: "decline" });
    },
  );

  test("declines for internal agents, which have no chat to ask in", async () => {
    const { sdk, session } = await startSession({ internal: true });
    const answer = sdk.elicit(confirmation);

    expect(session.getPendingPermissions()).toEqual([]);
    expect(await settle(session, answer)).toEqual({ action: "decline" });
  });
});
