// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useCopySessionFile } from "./use-copy-session-file";

const mock = vi.hoisted(() => ({
  getAgentSessionFile: vi.fn(),
  write: vi.fn(),
  copied: vi.fn(),
  error: vi.fn(),
  host: true,
  provider: true,
  sessionId: "thread",
}));
vi.mock("@/contexts/toast-context", () => ({ useToast: () => mock }));
vi.mock("expo-clipboard", () => ({ setStringAsync: mock.write }));
vi.mock("@/runtime/host-runtime", () => ({
  getHostRuntimeStore: () => ({ getSnapshot: () => ({ client: mock }) }),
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
  vi.resetAllMocks();
  mock.host = true;
  mock.provider = true;
  mock.sessionId = "thread";
});

it("hides the action for older hosts, unsupported providers and unpersisted sessions", () => {
  const { result, rerender } = renderHook(() => useCopySessionFile("host", target));
  expect(result.current).toBeTypeOf("function");
  mock.host = false;
  rerender();
  expect(result.current).toBeUndefined();
  mock.host = true;
  mock.provider = false;
  rerender();
  expect(result.current).toBeUndefined();
  mock.provider = true;
  mock.sessionId = "";
  rerender();
  expect(result.current).toBeUndefined();
  expect(mock.getAgentSessionFile).not.toHaveBeenCalled();
});

it("leaves the clipboard alone when the session file has disappeared", async () => {
  mock.getAgentSessionFile.mockResolvedValue(null);
  const { result } = renderHook(() => useCopySessionFile("host", target));
  await result.current?.();
  expect(mock.getAgentSessionFile).toHaveBeenCalledWith("agent");
  expect(mock.write).not.toHaveBeenCalled();
  expect(mock.error).toHaveBeenCalledOnce();
});
it.each([true, false])("reports the actual clipboard result (%s)", async (success) => {
  mock.getAgentSessionFile.mockResolvedValue("/host/session.jsonl");
  mock.write.mockResolvedValue(success);
  const { result } = renderHook(() => useCopySessionFile("host", target));
  await result.current?.();
  expect(mock.write).toHaveBeenCalledWith("/host/session.jsonl");
  expect(mock.copied).toHaveBeenCalledTimes(success ? 1 : 0);
  expect(mock.error).toHaveBeenCalledTimes(success ? 0 : 1);
});
