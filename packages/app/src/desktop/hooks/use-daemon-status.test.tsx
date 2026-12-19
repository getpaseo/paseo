/** @vitest-environment jsdom */
import React, { type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DESKTOP_READ_DEADLINE_MS } from "./desktop-read-deadline";
import { useDaemonLogs, useDaemonStatus } from "./use-daemon-status";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  logs: vi.fn(),
}));

vi.mock("@/desktop/daemon/desktop-daemon", () => ({
  getDesktopDaemonStatus: mocks.status,
  getDesktopDaemonLogs: mocks.logs,
  shouldUseDesktopDaemon: () => true,
}));
vi.mock("@/desktop/hooks/desktop-ipc-error", () => ({
  useDesktopIpcQueryErrorToast: () => {},
  useDesktopIpcErrorReporter: () => () => {},
}));
vi.mock("@/constants/platform", () => ({ getIsElectron: () => true }));
vi.mock("@/i18n/i18next", () => ({ i18n: { t: (key: string) => key } }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => ({ status: useDaemonStatus(), logs: useDaemonLogs() }), { wrapper });
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("shows a healthy daemon while logs hang, then retries only logs after their deadline", async () => {
  const status = { status: "running", pid: 42 };
  const logs = { logPath: "daemon.log", contents: "ready" };
  mocks.status.mockResolvedValue(status);
  mocks.logs.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(logs);
  vi.useFakeTimers();
  const { result, unmount } = mount();
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(result.current.status.status).toEqual(status);
  expect(result.current.logs.isLoading).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(DESKTOP_READ_DEADLINE_MS));
  expect(result.current.logs.isError).toBe(true);
  expect(result.current.status.status).toEqual(status);
  await act(async () => {
    await result.current.logs.refetch();
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(result.current.logs.data).toEqual(logs);
  expect(mocks.status).toHaveBeenCalledTimes(1);
  unmount();
});

it("reports status as unknown if it fails even when the log query completes", async () => {
  mocks.status.mockRejectedValue(new Error("status offline"));
  mocks.logs.mockResolvedValue({ logPath: "daemon.log", contents: "" });
  const { result } = mount();
  await waitFor(() => expect(result.current.logs.isSuccess).toBe(true));
  expect(result.current.status.status).toBeNull();
  expect(result.current.status.error?.message).toBe("status offline");
});

it("turns a hung status into unavailable and retries without refreshing logs", async () => {
  const status = { status: "running", pid: 42 };
  mocks.status.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(status);
  mocks.logs.mockResolvedValue({ logPath: "daemon.log", contents: "" });
  vi.useFakeTimers();
  const { result, unmount } = mount();
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(result.current.status.isLoading).toBe(true);
  expect(result.current.logs.isSuccess).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(DESKTOP_READ_DEADLINE_MS));
  expect(result.current.status.isLoading).toBe(false);
  expect(result.current.status.status).toBeNull();
  expect(result.current.status.error?.message).toBe("Desktop request timed out");
  await act(async () => {
    result.current.status.refetch();
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(result.current.status.status).toEqual(status);
  expect(result.current.status.error).toBeNull();
  expect(mocks.status).toHaveBeenCalledTimes(2);
  expect(mocks.logs).toHaveBeenCalledTimes(1);
  unmount();
});
