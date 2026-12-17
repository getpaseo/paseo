// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { CheckoutStatusPayload } from "@/git/checkout-status-cache";
import type { useHostRuntimeClient } from "@/runtime/host-runtime";
import { useWorkspaceCheckoutStatus } from "./use-workspace-checkout-status";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function makeStatus(cwd: string, currentBranch: string): CheckoutStatusPayload {
  return {
    cwd,
    isGit: true,
    repoRoot: cwd,
    currentBranch,
    isDirty: false,
    baseRef: "main",
    aheadBehind: { ahead: 0, behind: 0 },
    aheadOfOrigin: 0,
    behindOfOrigin: 0,
    hasRemote: true,
    remoteUrl: "https://github.com/acme/repo.git",
    isPaseoOwnedWorktree: true,
    mainRepoRoot: "/repo",
    error: null,
    requestId: "req-1",
  };
}

function Probe(props: {
  client: ReturnType<typeof useHostRuntimeClient>;
  workspaceDirectory: string;
  isRouteFocused?: boolean;
}) {
  const { checkoutQuery } = useWorkspaceCheckoutStatus({
    client: props.client,
    isConnected: true,
    isRouteFocused: props.isRouteFocused ?? true,
    normalizedServerId: "srv-1",
    normalizedWorkspaceId: "ws-1",
    workspaceDirectory: props.workspaceDirectory,
  });
  return <div data-testid="branch">{checkoutQuery.data?.currentBranch ?? "loading"}</div>;
}

function makeClient(
  getCheckoutStatus: (cwd: string) => Promise<CheckoutStatusPayload>,
): ReturnType<typeof useHostRuntimeClient> {
  return { getCheckoutStatus } as unknown as ReturnType<typeof useHostRuntimeClient>;
}

describe("useWorkspaceCheckoutStatus", () => {
  it("refetches checkout status when remounting a previously cached workspace", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const getCheckoutStatus = vi
      .fn<(cwd: string) => Promise<CheckoutStatusPayload>>()
      .mockResolvedValueOnce(makeStatus("/repo/idle", "before-edit"))
      .mockResolvedValueOnce(makeStatus("/repo/idle", "after-edit"));
    const client = makeClient(getCheckoutStatus);

    const wrap = (children: ReactNode) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const first = render(wrap(<Probe client={client} workspaceDirectory="/repo/idle" />));
    await waitFor(() => expect(first.getByTestId("branch").textContent).toBe("before-edit"));
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    // Unmount and remount the same workspace (simulating revisiting an idle empty workspace).
    first.unmount();

    const second = render(wrap(<Probe client={client} workspaceDirectory="/repo/idle" />));
    await waitFor(() => expect(second.getByTestId("branch").textContent).toBe("after-edit"));
    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);
    second.unmount();
  });

  it("refetches checkout status when a retained mounted workspace regains route focus", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const getCheckoutStatus = vi
      .fn<(cwd: string) => Promise<CheckoutStatusPayload>>()
      .mockResolvedValueOnce(makeStatus("/repo/retained", "before-hide"))
      .mockResolvedValueOnce(makeStatus("/repo/retained", "after-return"));
    const client = makeClient(getCheckoutStatus);

    const wrap = (children: ReactNode) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const view = render(
      wrap(<Probe client={client} workspaceDirectory="/repo/retained" isRouteFocused />),
    );
    await waitFor(() => expect(view.getByTestId("branch").textContent).toBe("before-hide"));
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    // Workspace stays mounted in deck while user switches away, then returns after lease expiry.
    view.rerender(
      wrap(<Probe client={client} workspaceDirectory="/repo/retained" isRouteFocused={false} />),
    );
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    view.rerender(
      wrap(<Probe client={client} workspaceDirectory="/repo/retained" isRouteFocused />),
    );
    await waitFor(() => expect(view.getByTestId("branch").textContent).toBe("after-return"));
    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);
    view.unmount();
  });
});
