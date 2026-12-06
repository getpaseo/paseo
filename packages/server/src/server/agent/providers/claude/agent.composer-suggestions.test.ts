import { beforeEach, expect, test, vi } from "vitest";
import type { Query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { collectSessionTurnEvents } from "../test-utils/session-stream-adapter.js";
import { ClaudeAgentClient } from "./agent.js";
import { probeClaudeLaunchVersion, type ClaudeQueryInput } from "./query.js";

vi.mock("./query.js", async (original) => ({
  ...(await original<typeof import("./query.js")>()),
  probeClaudeLaunchVersion: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(probeClaudeLaunchVersion).mockResolvedValue({
    stdout: "2.1.300 (Claude Code)",
    stderr: "",
  });
});

function nativeQuery(input: ClaudeQueryInput, pause: (paused: boolean) => Promise<void>): Query {
  let index = 0;
  const output = (async function* (): AsyncGenerator<SDKMessage> {
    if (typeof input.prompt === "string") throw new Error("Expected streaming input");
    for await (const _message of input.prompt) {
      index++;
      yield {
        type: "system",
        subtype: "init",
        session_id: "suggestion-session",
        model: "claude-sonnet-5-6",
        permissionMode: "default",
        claude_code_version: "2.1.300",
      } as SDKMessage;
      yield {
        type: "result",
        subtype: "success",
        session_id: "suggestion-session",
        duration_ms: 1,
        duration_api_ms: 1,
        is_error: false,
        num_turns: 1,
        result: "Done",
        stop_reason: null,
        total_cost_usd: 0,
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 },
        modelUsage: {},
        permission_denials: [],
        uuid: `result-${index}`,
      } as SDKMessage;
      if (input.options.promptSuggestions)
        yield {
          type: "prompt_suggestion",
          session_id: "suggestion-session",
          suggestion: "Run the tests",
          uuid: `suggestion-${index}`,
        } as SDKMessage;
    }
  })();
  return Object.assign(output, {
    close: () => {
      void output.return();
    },
    interrupt: async () => undefined,
    setModel: async () => undefined,
    setPermissionMode: async () => undefined,
    setPromptSuggestionsPaused: pause,
    supportedModels: async () => [],
    supportedCommands: async () => [],
  }) as Query;
}

test("forwards native post-result suggestions outside the conversation and pauses without readers", async () => {
  const pause = vi.fn(async (_paused: boolean) => {});
  const options: ClaudeQueryInput["options"][] = [];
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude",
    queryFactory: (input) => {
      options.push(input.options);
      return nativeQuery(input, pause);
    },
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
  const receive = vi.fn();
  const release = session.subscribeComposerSuggestions!(receive);
  try {
    const events = await collectSessionTurnEvents(session, "Inspect this project");
    expect(options[0].promptSuggestions).toBe(true);
    await vi.waitFor(() =>
      expect(receive).toHaveBeenLastCalledWith({
        text: "Run the tests",
        sourceTurnId: expect.any(String),
      }),
    );
    expect(events.filter((event) => event.type === "turn_started")).toHaveLength(1);
    expect(
      events.some(
        (event) =>
          event.type === "timeline" && JSON.stringify(event.item).includes("Run the tests"),
      ),
    ).toBe(false);
    release();
    expect(pause).toHaveBeenLastCalledWith(true);
  } finally {
    release();
    await session.close();
  }
});

test("keeps normal turns working with a CLI too old to pause native suggestions", async () => {
  vi.mocked(probeClaudeLaunchVersion).mockResolvedValue({
    stdout: "2.1.279 (Claude Code)",
    stderr: "",
  });
  const options: ClaudeQueryInput["options"][] = [];
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude",
    queryFactory: (input) => {
      options.push(input.options);
      return nativeQuery(input, async () => {});
    },
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
  const receive = vi.fn();
  const release = session.subscribeComposerSuggestions!(receive);
  try {
    const events = await collectSessionTurnEvents(session, "Inspect this project");
    expect(options[0].promptSuggestions).toBeUndefined();
    expect(events.some((event) => event.type === "turn_completed")).toBe(true);
    expect(receive.mock.calls.every(([value]) => value === null)).toBe(true);
  } finally {
    release();
    await session.close();
  }
});
