// @vitest-environment jsdom

import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import {
  MESSAGE_JUMP_TTL_MS,
  requestMessageJump,
  takeMessageJump,
  useMessageJumpRequest,
} from "./message-jump";

const input = {
  serverId: "server",
  agentId: "agent",
  epoch: "epoch",
  seq: 4,
  role: "assistant" as const,
  query: "deploy",
};

it("hands a request to the chat it names, once", () => {
  requestMessageJump(input);
  const other = renderHook(() => useMessageJumpRequest("server", "other-agent"));
  const target = renderHook(() => useMessageJumpRequest("server", "agent"));
  expect(other.result.current).toBeNull();
  const request = target.result.current!;
  expect(request).toMatchObject(input);
  expect(takeMessageJump(request)).toBe(true);
  // A second chat showing the same agent finds it taken.
  expect(takeMessageJump(request)).toBe(false);
});

it("drops a request no chat took in time", () => {
  requestMessageJump(input);
  const { result } = renderHook(() => useMessageJumpRequest("server", "agent"));
  const request = result.current!;
  expect(takeMessageJump(request, request.requestedAt + MESSAGE_JUMP_TTL_MS + 1)).toBe(false);
});

it("lets a newer request replace an older one", () => {
  requestMessageJump(input);
  const { result: first } = renderHook(() => useMessageJumpRequest("server", "agent"));
  const older = first.current!;
  requestMessageJump({ ...input, seq: 9 });
  expect(takeMessageJump(older)).toBe(false);
});
