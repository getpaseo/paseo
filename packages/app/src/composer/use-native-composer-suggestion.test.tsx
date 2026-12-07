/** @vitest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useNativeComposerSuggestion } from "./use-native-composer-suggestion";

function connection() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const configure = vi.fn(async () => true);
  const client = {
    getLastServerInfoMessage: () => ({ features: { nativeComposerSuggestions: true } }),
    setAgentComposerSuggestions: configure,
    on: (type: string, listener: (event: unknown) => void) => {
      const group = listeners.get(type) ?? new Set();
      group.add(listener);
      listeners.set(type, group);
      return () => group.delete(listener);
    },
  } as unknown as DaemonClient;
  const emit = (type: string, event: unknown) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  return { client, configure, emit };
}

describe("native composer suggestions", () => {
  it("only subscribes when enabled with a supported provider", async () => {
    const { client, configure, emit } = connection();
    const { result, rerender, unmount } = renderHook(
      ({ enabled, provider }) =>
        useNativeComposerSuggestion({ client, agentId: "a", enabled, connected: true, provider }),
      { initialProps: { enabled: false, provider: "codex" } },
    );
    expect(configure).not.toHaveBeenCalled();
    rerender({ enabled: true, provider: "copilot" });
    expect(configure).not.toHaveBeenCalled();
    rerender({ enabled: true, provider: "codex" });
    await waitFor(() => expect(configure).toHaveBeenCalledWith("a", expect.any(String), true));
    act(() =>
      emit("agent.composer_suggestion", {
        payload: { agentId: "other", suggestion: { text: "Wrong chat" } },
      }),
    );
    expect(result.current.suggestion).toBeNull();
    act(() =>
      emit("agent.composer_suggestion", {
        payload: { agentId: "a", suggestion: { text: "Run the tests" } },
      }),
    );
    expect(result.current.suggestion).toBe("Run the tests");
    act(() => result.current.dismiss());
    expect(result.current.suggestion).toBeNull();
    unmount();
    expect(configure).toHaveBeenLastCalledWith("a", expect.any(String), false);
  });

  it("releases a subscription whose acknowledgement arrives after unmount", async () => {
    const { client, configure } = connection();
    let resolve!: (accepted: boolean) => void;
    configure.mockImplementationOnce(
      () =>
        new Promise<boolean>((done) => {
          resolve = done;
        }),
    );
    const { unmount } = renderHook(() =>
      useNativeComposerSuggestion({
        client,
        agentId: "a",
        enabled: true,
        connected: true,
        provider: "claude",
      }),
    );
    unmount();
    await act(async () => {
      resolve(true);
    });
    expect(configure).toHaveBeenLastCalledWith("a", expect.any(String), false);
  });
});
