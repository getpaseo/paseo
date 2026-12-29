/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { fakeHostRuntime } from "@/test/fake-host-runtime";
import { useAgentSkills } from "./use-agent-skills";

const runtime = vi.hoisted(() => ({
  supported: true,
}));

vi.mock("@/runtime/host-features", () => ({
  useHostFeature: (_serverId: string, feature: string) =>
    feature === "skillManagement" && runtime.supported,
}));
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ error: vi.fn() }),
}));

function makeWrapper(initialStore: HostRuntimeStore) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let store = initialStore;
  return {
    setStore(next: HostRuntimeStore) {
      store = next;
    },
    wrapper({ children }: { children: ReactNode }) {
      return (
        <HostRuntimeStoreProvider store={store}>
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        </HostRuntimeStoreProvider>
      );
    },
  };
}

describe("host agent skills", () => {
  beforeEach(() => {
    runtime.supported = true;
  });

  it("reads status from the selected host client", async () => {
    const local = { getAgentSkillsStatus: vi.fn() };
    const remote = {
      getAgentSkillsStatus: vi.fn(async () => ({
        state: "not-installed",
        ops: [],
        available: ["paseo"],
        installed: [],
        selection: { mode: "all" },
      })),
    };
    const { wrapper } = makeWrapper(
      fakeHostRuntime({ local: { client: local }, remote: { client: remote } }),
    );

    const { result } = renderHook(() => useAgentSkills("remote"), { wrapper });
    await waitFor(() => expect(result.current.status?.available).toEqual(["paseo"]));
    expect(remote.getAgentSkillsStatus).toHaveBeenCalledOnce();
    expect(local.getAgentSkillsStatus).not.toHaveBeenCalled();
  });

  it("does not call an old host without the capability", async () => {
    runtime.supported = false;
    const client = { getAgentSkillsStatus: vi.fn() };
    const { wrapper } = makeWrapper(fakeHostRuntime({ "old-host": { client } }));

    const { result } = renderHook(() => useAgentSkills("old-host"), { wrapper });
    expect(result.current.supported).toBe(false);
    expect(client.getAgentSkillsStatus).not.toHaveBeenCalled();
  });

  it("waits until the host is connected before fetching and fetches once online", async () => {
    const client = {
      getAgentSkillsStatus: vi.fn(async () => ({
        state: "not-installed",
        ops: [],
        available: ["paseo"],
        installed: [],
        selection: { mode: "all" },
      })),
    };
    const host = makeWrapper(fakeHostRuntime({ "reconnecting-host": { client, online: false } }));

    const { result, rerender } = renderHook(() => useAgentSkills("reconnecting-host"), {
      wrapper: host.wrapper,
    });
    expect(client.getAgentSkillsStatus).not.toHaveBeenCalled();

    host.setStore(fakeHostRuntime({ "reconnecting-host": { client, online: true } }));
    rerender();

    await waitFor(() => expect(result.current.status?.available).toEqual(["paseo"]));
    expect(client.getAgentSkillsStatus).toHaveBeenCalledOnce();
  });
});
