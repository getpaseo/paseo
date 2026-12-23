// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { useLocalDaemonServerIdState } from "@/hooks/use-is-local-daemon";
import { useDaemonStatus } from "./use-daemon-status";

const running = { serverId: "srv_mine", status: "running", ownedByDesktop: true };

/** The desktop app's bridge, answering status reads as told. */
function installDesktop(readStatus: () => unknown) {
  (window as unknown as { paseoDesktop: unknown }).paseoDesktop = {
    invoke: async (command: string) =>
      command === "desktop_daemon_status" ? readStatus() : { logPath: "", contents: "" },
  };
}

function createToast(errors: string[]): ToastApi {
  const dismiss = () => undefined;
  return {
    show: () => dismiss,
    copied: () => undefined,
    error: (message) => errors.push(message),
  };
}

function renderDaemonStatus() {
  const errors: string[] = [];
  const toast = createToast(errors);
  const queryClient = new QueryClient();
  function Providers({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>{children}</ToastApiProvider>
      </QueryClientProvider>
    );
  }
  const view = renderHook(
    () => ({ controls: useDaemonStatus(), removal: useLocalDaemonServerIdState() }),
    { wrapper: Providers },
  );
  return { ...view, errors, queryClient };
}

describe("useDaemonStatus", () => {
  beforeEach(() => {
    vi.stubGlobal("__DEV__", false);
  });
  afterEach(() => {
    cleanup();
    delete (window as unknown as { paseoDesktop?: unknown }).paseoDesktop;
    vi.unstubAllGlobals();
  });

  it("shows removal the daemon as the controls last left it", async () => {
    installDesktop(() => running);
    const { result, queryClient } = renderDaemonStatus();
    await waitFor(() => expect(result.current.removal).toMatchObject({ runsOwnedDaemon: true }));
    const before = result.current.controls.data!.status;

    act(() => result.current.controls.setStatus({ ...before, status: "stopped", serverId: "" }));

    await waitFor(() =>
      expect(result.current.removal).toEqual({
        status: "resolved",
        serverId: "srv_mine",
        runsOwnedDaemon: false,
      }),
    );
    queryClient.clear();
  });

  it("reports a status read that keeps failing only once", async () => {
    let reads = 0;
    installDesktop(() => {
      reads += 1;
      throw new Error("IPC is gone");
    });
    const { result, errors, queryClient } = renderDaemonStatus();
    await waitFor(() => expect(result.current.controls.error).toBe("IPC is gone"));

    // Which host is the desktop's own is still unknown, so it is read again on its own.
    await waitFor(() => expect(reads).toBeGreaterThan(2), { timeout: 4000 });

    expect(result.current.removal).toEqual({ status: "error" });
    expect(result.current.controls.isLoading).toBe(false);
    expect(errors).toHaveLength(1);
    queryClient.clear();
  });
});
