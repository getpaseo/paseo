import type { AcpRequest, AcpSessionReadyContext } from "@getpaseo/plugin/server/acp";
import { describe, expect, it } from "vitest";
import { gooseSystemPrompt, PASEO_SYSTEM_PROMPT_KEY } from "./system-prompt.js";

function readyContext(request: AcpRequest, systemPrompt?: string): AcpSessionReadyContext {
  return {
    sessionId: "session-1",
    nativeSessionId: "20270101_17",
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    request,
    agentMetadata: null,
  };
}

describe("goose system prompt transformer", () => {
  it("appends the session's system prompt under Paseo's key", async () => {
    const calls: Array<[string, unknown]> = [];
    const request: AcpRequest = async (method, params) => {
      calls.push([method, params]);
      return {};
    };

    await gooseSystemPrompt.sessionReady?.(readyContext(request, "You are the Operator seat."));

    expect(calls).toEqual([
      [
        "_goose/unstable/session/system-prompt/set",
        {
          sessionId: "20270101_17",
          mode: "append",
          key: PASEO_SYSTEM_PROMPT_KEY,
          text: "You are the Operator seat.",
        },
      ],
    ]);
  });

  it("clears Paseo's text when the session has no system prompt", async () => {
    const calls: Array<[string, unknown]> = [];
    const request: AcpRequest = async (method, params) => {
      calls.push([method, params]);
      return {};
    };

    await gooseSystemPrompt.sessionReady?.(readyContext(request));

    expect(calls).toEqual([
      [
        "_goose/unstable/session/system-prompt/set",
        { sessionId: "20270101_17", mode: "append", key: PASEO_SYSTEM_PROMPT_KEY, text: "" },
      ],
    ]);
  });

  it("opens without the prompt when goose does not know the request", async () => {
    const request: AcpRequest = async () => {
      throw new Error("Method not found");
    };

    await expect(
      gooseSystemPrompt.sessionReady?.(readyContext(request, "You are the Operator seat.")),
    ).resolves.toBeUndefined();
  });
});
