/** @vitest-environment jsdom */
import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DictationStatus, UseDictationOptions } from "@/hooks/use-dictation.shared";
import { useDictation } from "./dictation";

const runtime = vi.hoisted(() => ({
  installation: "local",
  connected: true,
  clients: new Map<string, { isConnected: boolean }>(),
}));
const app = vi.hoisted(() => ({
  options: null as UseDictationOptions | null,
  status: { kind: "idle" } as DictationStatus,
  error: null as string | null,
  startError: null as string | null,
  discard: vi.fn(),
  start: vi.fn(async () => {}),
  confirm: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeClient: (serverId: string) => runtime.clients.get(serverId) ?? null,
  useHostRuntimeIsConnected: () => runtime.connected,
  useHostRuntimeAgentDirectoryStatus: () => "ready",
}));
vi.mock("../installation-provider", () => ({
  usePluginInstallationServerId: () => runtime.installation,
}));
vi.mock("@/hooks/use-is-dictation-ready", () => ({
  useIsDictationReady: ({ isConnected }: { isConnected: boolean }) => isConnected,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => `t:${key}` }),
}));
vi.mock("@/hooks/use-dictation", () => ({
  useDictation: (options: UseDictationOptions) => {
    app.options = options;
    return {
      status: app.status,
      volume: 0.5,
      duration: 3,
      error: app.error,
      startError: app.startError,
      startDictation: app.start,
      confirmDictation: app.confirm,
      cancelDictation: app.cancel,
      discardFailedDictation: app.discard,
    };
  },
}));

describe("plugin useDictation", () => {
  beforeEach(() => {
    runtime.installation = "local";
    runtime.connected = true;
    runtime.clients.clear();
    runtime.clients.set("local", { isConnected: true });
    runtime.clients.set("remote", { isConnected: true });
    app.options = null;
    app.status = { kind: "idle" };
    app.error = null;
    app.startError = null;
    vi.clearAllMocks();
  });

  it("records through the installation's host and hands the transcript to the plugin", () => {
    const onTranscript = vi.fn();
    app.status = { kind: "recording" };
    const { result } = renderHook(() => useDictation({ onTranscript }));

    expect(app.options?.client).toBe(runtime.clients.get("local"));
    expect(result.current).toMatchObject({
      available: true,
      state: "recording",
      volume: 0.5,
      duration: 3,
      error: null,
    });
    app.options?.onTranscript("hello there", { requestId: "r1" });
    expect(onTranscript).toHaveBeenCalledWith("hello there", { requestId: "r1" });
    void result.current.stop();
    expect(app.confirm).toHaveBeenCalledOnce();
  });

  it("uses the host the plugin names", () => {
    renderHook(() => useDictation({ hostId: "remote", onTranscript: vi.fn() }));
    expect(app.options?.client).toBe(runtime.clients.get("remote"));
  });

  it("reports processing while the host transcribes", () => {
    app.status = { kind: "uploading" };
    const { result } = renderHook(() => useDictation({ onTranscript: vi.fn() }));
    expect(result.current.state).toBe("processing");
  });

  it("is unavailable and refuses to start while the host is offline", () => {
    runtime.connected = false;
    const { result } = renderHook(() => useDictation({ onTranscript: vi.fn() }));
    expect(result.current.available).toBe(false);
    expect(app.options?.canStart?.()).toBe(false);
  });

  it("drops an empty recording so the next start is not blocked", () => {
    app.status = { kind: "empty", reason: "no-transcript" };
    const { result } = renderHook(() => useDictation({ onTranscript: vi.fn() }));
    expect(result.current.state).toBe("idle");
    expect(app.discard).toHaveBeenCalledOnce();
  });

  it("shows why the microphone could not start", () => {
    app.startError = "permissionDenied";
    const { result } = renderHook(() => useDictation({ onTranscript: vi.fn() }));
    expect(result.current.error).toBe("t:message.dictation.permissionDenied");
  });

  it("shows a failed transcription as idle with its error", () => {
    app.status = { kind: "failed" };
    app.error = "Transcription failed";
    const { result } = renderHook(() => useDictation({ onTranscript: vi.fn() }));
    expect(result.current).toMatchObject({ state: "idle", error: "Transcription failed" });
    expect(app.discard).not.toHaveBeenCalled();
  });
});
