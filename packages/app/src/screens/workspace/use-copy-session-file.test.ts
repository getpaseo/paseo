// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useCanCopySessionFile } from "./use-copy-session-file";

const mock = vi.hoisted(() => ({
  host: true,
  provider: true,
  sessionId: "thread",
}));
vi.mock("@/stores/session-store", () => ({
  useSessionStore: (select: (state: unknown) => unknown) =>
    select({
      sessions: {
        host: {
          serverInfo: { features: { agentSessionFile: mock.host } },
          agents: new Map([
            [
              "agent",
              {
                persistence: { sessionId: mock.sessionId },
                capabilities: { supportsSessionFilePath: mock.provider },
              },
            ],
          ]),
        },
      },
    }),
}));
const target = { kind: "agent", agentId: "agent" } as const;
afterEach(() => {
  cleanup();
  mock.host = true;
  mock.provider = true;
  mock.sessionId = "thread";
});

it("offers the action only for hosts, providers and sessions that report a session file", () => {
  const { result, rerender } = renderHook(() => useCanCopySessionFile("host", target));
  expect(result.current).toBe(true);
  mock.host = false;
  rerender();
  expect(result.current).toBe(false);
  mock.host = true;
  mock.provider = false;
  rerender();
  expect(result.current).toBe(false);
  mock.provider = true;
  mock.sessionId = "";
  rerender();
  expect(result.current).toBe(false);
  expect(renderHook(() => useCanCopySessionFile("host", { kind: "draft", draftId: "d" } as never)).result.current).toBe(false);
});
