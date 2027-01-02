import { DictationStreamError } from "@getpaseo/client";
import { act, cleanup, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it } from "vitest";
import type { DictationAudioInputFallback } from "@/audio";
import { DictationToasts } from "@/components/dictation-toasts";
import type { DismissToast, ToastApi } from "@/components/toast-host";
import { ToastProvider, useToast } from "@/contexts/toast-context";
import type { DictationStoreDeps } from "@/dictation";
import { i18n } from "@/i18n/i18next";
import {
  createDictationStoreHarness,
  dictationStatusOf,
  whenDictationStatus,
  type DictationStoreHarness,
} from "@/test-utils/dictation-store-harness";
import {
  createFakeDictationDaemon,
  type FakeDictationDaemon,
} from "@/test-utils/fake-dictation-daemon";

const PCM = new Uint8Array([1, 2, 3, 4]);

afterEach(cleanup);

/** The store and its toasts, with no composer mounted. */
function mountToasts(daemon: FakeDictationDaemon, overrides?: Partial<DictationStoreDeps>) {
  const harness = createDictationStoreHarness(daemon, overrides);
  const latest: { toast: ToastApi | null } = { toast: null };
  function ToastProbe() {
    latest.toast = useToast();
    return null;
  }
  render(
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider>
        <ToastProvider>
          <DictationToasts store={harness.store} />
          <ToastProbe />
        </ToastProvider>
      </SafeAreaProvider>
    </I18nextProvider>,
  );
  /** Another feature's toast takes the single toast slot. */
  const showNewerToast = (): DismissToast => {
    let dismiss: DismissToast = () => {};
    act(() => {
      dismiss = latest.toast!.show("Workspace archived", { durationMs: null });
    });
    return dismiss;
  };
  return { ...harness, showNewerToast };
}

const start = ({ store, input }: DictationStoreHarness, targetKey = "A") =>
  act(async () => {
    await store.start(input(targetKey));
  });

/** Toasts on screen. A dismissed one leaves the accessibility tree before its fade ends. */
function toastTexts(): Array<string | null> {
  return [...document.querySelectorAll<HTMLElement>('[role="alert"]')]
    .filter((alert) => alert.closest('[aria-hidden="true"]') === null)
    .map((alert) => alert.textContent);
}

function failingDaemon(reason: string) {
  return createFakeDictationDaemon({
    finishDictationStream: () =>
      Promise.reject(new DictationStreamError(reason, { retryable: false })),
  });
}

describe("DictationToasts", () => {
  it.each([
    ["the host's reason", "Speech model missing", "Transcription failed: Speech model missing"],
    ["no reason when the host gave none", "", "Transcription failed"],
    [
      "a generic reason exactly as the host sent it",
      "Dictation transcription failed",
      "Transcription failed: Dictation transcription failed",
    ],
  ])("reports a failed transcription with %s", async (_label, reason, message) => {
    const { store, record } = mountToasts(failingDaemon(reason));
    await act(async () => {
      await record("A", PCM);
      await whenDictationStatus(store, "A", "failed");
    });
    expect(toastTexts()).toEqual([message]);
  });

  it("reports speech that was not recognized", async () => {
    const { store, record } = mountToasts(
      createFakeDictationDaemon({
        finishDictationStream: async (dictationId) => ({ dictationId, text: "" }),
      }),
    );
    await act(async () => {
      await record("A", PCM);
      await whenDictationStatus(store, "A", "empty");
    });
    expect(toastTexts()).toEqual(["No speech detected"]);
  });

  it("reports a recording without audio", async () => {
    const mounted = mountToasts(createFakeDictationDaemon());
    await start(mounted);
    await act(() => mounted.store.confirm("A", { autoSend: false }));
    expect(toastTexts()).toEqual(["No audio captured"]);
  });

  it("reports an interrupted microphone", async () => {
    const mounted = mountToasts(createFakeDictationDaemon());
    await start(mounted);
    act(() => mounted.microphone.triggerInterruption());
    expect(toastTexts()).toEqual(["Recording interrupted"]);
  });

  it("says that another chat is recording", async () => {
    const mounted = mountToasts(createFakeDictationDaemon());
    await start(mounted, "A");
    await start(mounted, "B");
    expect(toastTexts()).toEqual(["Already recording in another chat"]);
  });

  it("says where a transcript went when it could not be sent", async () => {
    const { store, record } = mountToasts(
      createFakeDictationDaemon({
        finishDictationStream: async (dictationId) => ({ dictationId, text: "hello" }),
      }),
    );
    await act(async () => {
      await record("A", PCM, true);
      await whenDictationStatus(store, "A", "idle");
    });
    expect(toastTexts()).toEqual(["Transcription saved to draft"]);
  });

  it("stays silent while offline, through retries and after confirm without a host", async () => {
    const daemon = createFakeDictationDaemon({
      sendDictationStreamChunk: () => Promise.reject(new Error("Socket stalled")),
    });
    const firstAttemptFailed = daemon.waitFor(() => daemon.cancelled.length === 1);
    const mounted = mountToasts(daemon);
    await start(mounted);
    await act(async () => {
      mounted.microphone.emitPcm(PCM);
      await firstAttemptFailed;
    });
    expect(toastTexts()).toEqual([]);

    act(() => daemon.setConnected(false));
    await act(() => mounted.store.confirm("A", { autoSend: false }));
    expect(dictationStatusOf(mounted.store, "A")).toBe("uploading");
    expect(toastTexts()).toEqual([]);
  });

  it.each<[string, (mounted: DictationStoreHarness) => unknown]>([
    ["resumes", ({ microphone }) => microphone.setPaused(false)],
    ["is confirmed", ({ store }) => store.confirm("A", { autoSend: false })],
    ["is cancelled", ({ store }) => store.cancel("A")],
  ])("shows Recording paused until dictation %s", async (_label, end) => {
    const mounted = mountToasts(createFakeDictationDaemon({ connected: false }));
    await start(mounted);
    act(() => mounted.microphone.emitPcm(PCM));
    act(() => mounted.microphone.setPaused(true));
    expect(toastTexts()).toEqual(["Recording paused"]);

    await act(async () => {
      await end(mounted);
    });
    expect(toastTexts()).toEqual([]);
  });

  it("brings Recording paused back when a newer toast clears during the pause", async () => {
    const mounted = mountToasts(createFakeDictationDaemon());
    await start(mounted);
    act(() => mounted.microphone.setPaused(true));
    const dismissNewer = mounted.showNewerToast();
    expect(toastTexts()).toEqual(["Workspace archived"]);

    act(dismissNewer);
    expect(toastTexts()).toEqual(["Recording paused"]);
    act(() => mounted.microphone.setPaused(false));
    expect(toastTexts()).toEqual([]);
  });

  it("leaves a newer toast on screen when the recording resumes, and does not return after it", async () => {
    const mounted = mountToasts(createFakeDictationDaemon());
    await start(mounted);
    act(() => mounted.microphone.setPaused(true));
    const dismissNewer = mounted.showNewerToast();
    act(() => mounted.microphone.setPaused(false));
    expect(toastTexts()).toEqual(["Workspace archived"]);

    act(dismissNewer);
    expect(toastTexts()).toEqual([]);
  });

  it("reports a recording that could not be saved, and keeps it", async () => {
    let failure = new Error("Disk full");
    const { store, record } = mountToasts(failingDaemon("Speech model missing"), {
      saveLocalFile: () => Promise.reject(failure),
    });
    await act(async () => {
      await record("A", PCM);
      await whenDictationStatus(store, "A", "failed");
    });
    await act(() => store.saveRecording("A"));
    expect(toastTexts()).toEqual(["Could not save recording: Disk full"]);

    failure = new Error("");
    await act(() => store.saveRecording("A"));
    expect(toastTexts()).toEqual(["Could not save recording"]);
    expect(dictationStatusOf(store, "A")).toBe("failed");
  });

  it("reports warning toasts when a chosen microphone disconnects or fails to connect", async () => {
    let emitFallback: ((fallback: DictationAudioInputFallback) => void) | null = null;
    const mounted = mountToasts(createFakeDictationDaemon(), {
      subscribeInputFallback: (listener) => {
        emitFallback = listener;
        return () => {
          emitFallback = null;
        };
      },
    });

    // Ignored when no dictation is active.
    act(() => emitFallback?.({ reason: "disconnected", deviceName: "Pixel Buds Pro 2" }));
    expect(toastTexts()).toEqual([]);

    await start(mounted);
    act(() => emitFallback?.({ reason: "disconnected", deviceName: "Pixel Buds Pro 2" }));
    expect(toastTexts()).toEqual(["Switched to phone microphone"]);

    act(() => emitFallback?.({ reason: "connect_failed", deviceName: "Pixel Buds Pro 2" }));
    expect(toastTexts()).toEqual(["Could not connect to Pixel Buds Pro 2"]);
  });
});
