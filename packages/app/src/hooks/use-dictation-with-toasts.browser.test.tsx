import { DictationStreamError } from "@getpaseo/client";
import { act, cleanup, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it } from "vitest";
import type { DismissToast, ToastApi } from "@/components/toast-host";
import { ToastProvider, useToast } from "@/contexts/toast-context";
import type { UseDictationResult } from "@/hooks/use-dictation";
import { useDictationWithToasts } from "@/hooks/use-dictation-with-toasts";
import { i18n } from "@/i18n/i18next";
import {
  createFakeDictationAudioSource,
  type FakeDictationAudioSource,
} from "@/test-utils/fake-dictation-audio-source";
import { createFakeDictationDaemon } from "@/test-utils/fake-dictation-daemon";
import type { LocalFilePayload } from "@/utils/save-local-file";

type FakeDaemon = ReturnType<typeof createFakeDictationDaemon>;

const NOOP = () => {};
const PCM = new Uint8Array([1, 2, 3, 4]);
const latest: { dictation: UseDictationResult | null; toast: ToastApi | null } = {
  dictation: null,
  toast: null,
};

afterEach(() => {
  latest.dictation = null;
  latest.toast = null;
  cleanup();
});

function Probe({
  daemon,
  microphone,
  saveLocalFile,
}: {
  daemon: FakeDaemon;
  microphone: FakeDictationAudioSource;
  saveLocalFile?: (file: LocalFilePayload) => Promise<void>;
}) {
  latest.toast = useToast();
  latest.dictation = useDictationWithToasts({
    targetKey: "first",
    client: daemon.client,
    onTranscript: NOOP,
    muteAudioWhileDictating: false,
    createAudioSource: microphone.factory,
    saveLocalFile,
  });
  return null;
}

function mountDictation(
  daemon: FakeDaemon,
  options: { saveLocalFile?: (file: LocalFilePayload) => Promise<void> } = {},
) {
  const microphone = createFakeDictationAudioSource();
  const tree = (present: boolean) => (
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider>
        <ToastProvider>
          {present ? (
            <Probe daemon={daemon} microphone={microphone} saveLocalFile={options.saveLocalFile} />
          ) : null}
        </ToastProvider>
      </SafeAreaProvider>
    </I18nextProvider>
  );
  const view = render(tree(true));
  return { microphone, leave: () => view.rerender(tree(false)) };
}

const start = () => act(() => latest.dictation!.startDictation());
const confirm = () => act(() => latest.dictation!.confirmDictation());

/** Toasts on screen. A dismissed one leaves the accessibility tree before its fade ends. */
function toastTexts(): Array<string | null> {
  return [...document.querySelectorAll<HTMLElement>('[role="alert"]')]
    .filter((alert) => alert.closest('[aria-hidden="true"]') === null)
    .map((alert) => alert.textContent);
}

/** Another feature's toast takes the single toast slot. */
function showNewerToast(): DismissToast {
  let dismiss: DismissToast = NOOP;
  act(() => {
    dismiss = latest.toast!.show("Workspace archived", { durationMs: null });
  });
  return dismiss;
}

async function dictateWithFinish(finish: () => Promise<{ dictationId: string; text: string }>) {
  const daemon = createFakeDictationDaemon({ finishDictationStream: finish });
  const { microphone } = mountDictation(daemon);
  await start();
  act(() => microphone.emitPcm(PCM));
  await confirm();
  await act(() => daemon.waitFor(() => daemon.finishing.length === 1));
}

describe("useDictationWithToasts", () => {
  it.each([
    ["the host's reason", "Speech model missing", "Transcription failed: Speech model missing"],
    ["no reason when the host gave none", "", "Transcription failed"],
    [
      "a generic reason exactly as the host sent it",
      "Dictation transcription failed",
      "Transcription failed: Dictation transcription failed",
    ],
  ])("reports a failed transcription with %s", async (_label, reason, message) => {
    await dictateWithFinish(() =>
      Promise.reject(new DictationStreamError(reason, { retryable: false })),
    );
    expect(toastTexts()).toEqual([message]);
    expect(latest.dictation!.status).toEqual({ kind: "failed" });
  });

  it("reports speech that was not recognized and keeps the recording for retry", async () => {
    await dictateWithFinish(async () => ({ dictationId: "", text: "" }));
    expect(toastTexts()).toEqual(["No speech detected"]);
    expect(latest.dictation!.status).toEqual({ kind: "empty" });
    expect(latest.dictation!.hasBufferedAudio).toBe(true);
  });

  it("reports a recording without audio and closes", async () => {
    mountDictation(createFakeDictationDaemon());
    await start();
    await confirm();
    expect(toastTexts()).toEqual(["No audio captured"]);
    expect(latest.dictation!.status).toEqual({ kind: "idle" });

    // Closed for real: the next recording starts right away.
    await start();
    expect(latest.dictation!.status).toEqual({ kind: "recording" });
  });

  it.each([
    ["stays open for Retry with audio", true, "failed"],
    ["closes without audio", false, "idle"],
  ])("reports an interrupted microphone and %s", async (_label, withAudio, status) => {
    const { microphone } = mountDictation(createFakeDictationDaemon());
    await start();
    if (withAudio) {
      act(() => microphone.emitPcm(PCM));
    }
    act(() => microphone.triggerInterruption());
    expect(toastTexts()).toEqual(["Recording interrupted"]);
    expect(latest.dictation!.status).toEqual({ kind: status });
  });

  it("stays silent while offline, through retries and after confirm without a host", async () => {
    const daemon = createFakeDictationDaemon({
      sendDictationStreamChunk: () => Promise.reject(new Error("Socket stalled")),
    });
    const { microphone } = mountDictation(daemon);
    await start();
    const hasFirstFailure = () => daemon.cancelled.length === 1;
    act(() => microphone.emitPcm(PCM));
    await act(() => daemon.waitFor(hasFirstFailure));
    expect(latest.dictation!.transportState.kind).toBe("retrying");
    expect(toastTexts()).toEqual([]);

    act(() => daemon.setConnected(false));
    expect(latest.dictation!.transportState.kind).toBe("waiting_for_connection");
    expect(toastTexts()).toEqual([]);

    await confirm();
    expect(latest.dictation!.status).toEqual({ kind: "uploading" });
    expect(toastTexts()).toEqual([]);
  });

  it.each<[string, (mounted: ReturnType<typeof mountDictation>) => unknown]>([
    ["resumes", ({ microphone }) => act(() => microphone.setPaused(false))],
    ["is confirmed", () => confirm()],
    ["is cancelled", () => act(() => latest.dictation!.cancelDictation())],
    ["leaves the screen", ({ leave }) => leave()],
  ])("shows Recording paused until dictation %s", async (_label, end) => {
    const mounted = mountDictation(createFakeDictationDaemon({ connected: false }));
    await start();
    act(() => mounted.microphone.emitPcm(PCM));
    act(() => mounted.microphone.setPaused(true));
    expect(toastTexts()).toEqual(["Recording paused"]);

    await end(mounted);
    expect(toastTexts()).toEqual([]);
  });

  it("brings Recording paused back when a newer toast clears during the pause", async () => {
    const { microphone } = mountDictation(createFakeDictationDaemon());
    await start();
    act(() => microphone.setPaused(true));
    const dismissNewer = showNewerToast();
    expect(toastTexts()).toEqual(["Workspace archived"]);

    act(dismissNewer);
    expect(toastTexts()).toEqual(["Recording paused"]);
    act(() => microphone.setPaused(false));
    expect(toastTexts()).toEqual([]);
  });

  it("leaves a newer toast on screen when the recording resumes, and does not return after it", async () => {
    const { microphone } = mountDictation(createFakeDictationDaemon());
    await start();
    act(() => microphone.setPaused(true));
    const dismissNewer = showNewerToast();
    act(() => microphone.setPaused(false));
    expect(toastTexts()).toEqual(["Workspace archived"]);

    act(dismissNewer);
    expect(toastTexts()).toEqual([]);
  });

  it("shows an error toast when saving the WAV fails without discarding the buffered recording", async () => {
    const daemon = createFakeDictationDaemon({
      finishDictationStream: () =>
        Promise.reject(new DictationStreamError("Speech model missing", { retryable: false })),
    });
    let failWith: Error | string = new Error("Disk full");
    const { microphone } = mountDictation(daemon, {
      saveLocalFile: async () => {
        throw failWith;
      },
    });
    const hasFinished = () => daemon.finishing.length === 1;
    await start();
    act(() => microphone.emitPcm(PCM));
    await confirm();
    await act(() => daemon.waitFor(hasFinished));
    expect(latest.dictation!.status).toEqual({ kind: "failed" });
    expect(latest.dictation!.canSaveRecording).toBe(true);

    await act(() => latest.dictation!.saveDictationRecording());
    expect(toastTexts()).toEqual(["Could not save recording: Disk full"]);
    expect(latest.dictation!.status).toEqual({ kind: "failed" });
    expect(latest.dictation!.hasBufferedAudio).toBe(true);
    expect(latest.dictation!.canSaveRecording).toBe(true);

    failWith = "";
    await act(() => latest.dictation!.saveDictationRecording());
    expect(toastTexts()).toEqual(["Could not save recording"]);
    expect(latest.dictation!.hasBufferedAudio).toBe(true);
  });
});
