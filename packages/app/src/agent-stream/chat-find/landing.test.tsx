// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StreamItem } from "@/types/stream";
import { requestMessageJump } from "../message-jump";
import { LANDED_MARK_MS, useMessageJumpLanding } from "./landing";
import { ChatFindModel } from "./model";

const ITEM: StreamItem = {
  id: "row-4",
  kind: "user_message",
  text: "deploy",
  timestamp: new Date(0),
  timelineCursor: { epoch: "epoch", seq: 4, anchorSeq: 4 },
};

function model(search: () => Promise<unknown>) {
  const created = new ChatFindModel({
    search: search as ConstructorParameters<typeof ChatFindModel>[0]["search"],
    async load() {},
    async reveal() {
      return { count: 1, occurrence: 0 };
    },
    clear() {},
  });
  created.updateHistory("epoch", [ITEM], null);
  return created;
}

function landingOn(target: ChatFindModel, onJumpError = vi.fn()) {
  return renderHook(() => {
    const state = useSyncExternalStore(target.subscribe, target.getSnapshot);
    return useMessageJumpLanding({
      model: target,
      state,
      serverId: "server",
      agentId: "agent",
      epoch: "epoch",
      active: true,
      onJumpError,
    });
  });
}

function jump() {
  requestMessageJump({
    serverId: "server",
    agentId: "agent",
    epoch: "epoch",
    seq: 4,
    role: "user",
    query: "deploy",
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("lands on the requested message without a widget, then lets the mark go", async () => {
  const target = model(async () => ({
    requestId: "r",
    agentId: "agent",
    epoch: "epoch",
    locations: [{ seq: 4, role: "user", count: 1 }],
    nextCursor: null,
    error: null,
  }));
  jump();
  const { result } = landingOn(target);
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(result.current.landing).toBe(true);
  expect(target.getSnapshot()).toMatchObject({ phase: "ready", selectedItemId: "row-4" });

  await act(() => vi.advanceTimersByTimeAsync(LANDED_MARK_MS));
  expect(target.getSnapshot()).toMatchObject({ open: false, selectedItemId: null });
  expect(result.current.landing).toBe(false);
});

it("reports a landing that found nothing to land on", async () => {
  const onJumpError = vi.fn();
  const target = model(async () => {
    throw new Error("Host disconnected");
  });
  jump();
  landingOn(target, onJumpError);
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(onJumpError).toHaveBeenCalledTimes(1);
  expect(target.getSnapshot().open).toBe(false);
});

it("keeps stopLanding stable across renders", () => {
  const target = model(() => new Promise(() => undefined));
  const { result, rerender } = landingOn(target);
  const first = result.current.stopLanding;
  rerender();
  expect(result.current.stopLanding).toBe(first);
});
