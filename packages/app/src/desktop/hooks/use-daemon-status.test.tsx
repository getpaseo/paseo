// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import {
  DESKTOP_DAEMON_STATUS_QUERY_KEY,
  type DesktopDaemonReading,
} from "@/desktop/daemon/daemon-status-query";
import type { DesktopDaemonStatus } from "@/desktop/daemon/desktop-daemon";
import { readLocalDaemonIdentity } from "@/hooks/use-is-local-daemon";
import { useDaemonStatus, type DesktopDaemonSource } from "./use-daemon-status";

const running: DesktopDaemonStatus = {
  serverId: "srv_mine",
  status: "running",
  listen: null,
  hostname: null,
  pid: null,
  home: "",
  version: null,
  desktopManaged: true,
  ownedByDesktop: true,
  startedAt: null,
  error: null,
};

/** A desktop app answering status reads as told. */
function desktopApp(readStatus: () => Promise<DesktopDaemonStatus>): DesktopDaemonSource {
  return {
    isAvailable: () => true,
    readStatus,
    readLogs: async () => ({ logPath: "", contents: "" }),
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

describe("useDaemonStatus", () => {
  let queryClient: QueryClient;
  beforeEach(() => {
    vi.stubGlobal("__DEV__", false);
    queryClient = new QueryClient();
  });
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  function renderDaemonStatus(source: DesktopDaemonSource) {
    const errors: string[] = [];
    const toast = createToast(errors);
    function Providers({ children }: { children: ReactNode }) {
      return (
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={toast}>{children}</ToastApiProvider>
        </QueryClientProvider>
      );
    }
    const view = renderHook(() => useDaemonStatus(source), { wrapper: Providers });
    return { ...view, errors };
  }

  it("shows removal the daemon as the controls last left it", async () => {
    const { result } = renderDaemonStatus(desktopApp(async () => running));
    await waitFor(() => expect(result.current.data).not.toBeNull());

    act(() => result.current.setStatus({ ...running, status: "stopped", serverId: "" }));

    const shared = queryClient.getQueryData<DesktopDaemonReading>(DESKTOP_DAEMON_STATUS_QUERY_KEY);
    expect(readLocalDaemonIdentity(shared!)).toEqual({
      status: "resolved",
      serverId: "srv_mine",
      runsOwnedDaemon: false,
    });
  });

  it("reports a failing status read once, and again only after it has recovered", async () => {
    let reads = 0;
    let isBroken = true;
    const source = desktopApp(async () => {
      reads += 1;
      if (isBroken) throw new Error("IPC is gone");
      return running;
    });
    const { result, rerender, errors } = renderDaemonStatus(source);
    async function readAgain(): Promise<void> {
      const before = reads;
      act(() => result.current.refetch());
      await waitFor(() => {
        expect(reads).toBeGreaterThan(before);
        expect(queryClient.isFetching()).toBe(0);
      });
    }
    await waitFor(() => expect(result.current.error).toBe("IPC is gone"));

    await readAgain();
    await readAgain();
    // Failed reads answer alike, so only the screen around them re-renders it.
    rerender();

    expect(result.current.isLoading).toBe(false);
    expect(errors).toHaveLength(1);

    isBroken = false;
    await readAgain();
    await waitFor(() => expect(result.current.error).toBeNull());
    isBroken = true;
    await readAgain();

    await waitFor(() => expect(errors).toHaveLength(2));
  });
});
