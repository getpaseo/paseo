import { DictationStreamError } from "@getpaseo/client";
import { act, cleanup, render, screen } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DictationFloatingPill } from "@/components/dictation-floating-pill";
import { i18n } from "@/i18n/i18next";
import {
  createDictationStoreHarness,
  dictationStatusOf,
  dictationTarget,
  openComposer,
  whenDictationStatus,
} from "@/test-utils/dictation-store-harness";
import {
  createFakeDictationDaemon,
  type FakeDictationDaemon,
} from "@/test-utils/fake-dictation-daemon";

const PCM = new Uint8Array([1, 2, 3, 4]);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function mountPill(daemon: FakeDictationDaemon = createFakeDictationDaemon({ connected: false })) {
  const harness = createDictationStoreHarness(daemon);
  render(
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider>
        <DictationFloatingPill store={harness.store} />
      </SafeAreaProvider>
    </I18nextProvider>,
  );
  const start = (open: (() => void) | null = null) =>
    act(async () => {
      await harness.store.start(harness.input("A", { target: dictationTarget("A", { open }) }));
      harness.microphone.emitPcm(PCM);
    });
  return { ...harness, start };
}

const pill = () => screen.queryByTestId("dictation-pill");
const press = (name: string) =>
  act(async () => {
    screen.getByRole("button", { name }).click();
  });

describe("DictationFloatingPill", () => {
  it("shows a recording only while its composer is off screen", async () => {
    const { store, start } = mountPill();
    const composer = openComposer(store, dictationTarget("A"));
    await start();
    expect(pill()).toBeNull();

    act(() => composer.hide());
    expect(pill()?.textContent).toBe("00:00");

    act(() => composer.show());
    expect(pill()).toBeNull();
    act(() => composer.close());
    expect(pill()).not.toBeNull();
  });

  it("counts while recording and holds the time while transcribing", async () => {
    vi.useFakeTimers();
    const { start } = mountPill();
    await start();
    act(() => {
      vi.advanceTimersByTime(12_000);
    });
    expect(pill()?.textContent).toBe("00:12");
    await press("Insert transcription");
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(pill()?.textContent).toBe("00:12");
  });

  it("stops the recording and puts its transcript in the chat's draft", async () => {
    const { store, drafts, start } = mountPill(
      createFakeDictationDaemon({
        finishDictationStream: async (dictationId) => ({ dictationId, text: "from the pill" }),
      }),
    );
    await start();
    await press("Insert transcription");
    await act(() => whenDictationStatus(store, "A", "idle"));
    expect(drafts.get("draft:A")).toBe("from the pill");
    expect(pill()).toBeNull();
  });

  it("shows progress in place of Insert while transcribing, and can still cancel", async () => {
    const { store, start } = mountPill();
    await start();
    await press("Insert transcription");
    expect(screen.queryByRole("button", { name: "Insert transcription" })).toBeNull();
    expect(screen.getByRole("progressbar", { name: "Loading..." })).toBeTruthy();

    await press("Cancel dictation");
    expect(pill()).toBeNull();
    expect(dictationStatusOf(store, "A")).toBe("idle");
  });

  it("returns to the chat without touching the recording", async () => {
    const { store, start } = mountPill();
    let opened = 0;
    await start(() => {
      opened += 1;
    });
    await press("Return to chat");
    expect(opened).toBe(1);
    expect(dictationStatusOf(store, "A")).toBe("recording");
  });

  it("offers no way back when nothing leads to the composer", async () => {
    const { start } = mountPill();
    await start(null);
    expect(screen.queryByRole("button", { name: "Return to chat" })).toBeNull();
  });

  it("leaves a failed recording to its own chat", async () => {
    const { store, start } = mountPill(
      createFakeDictationDaemon({
        finishDictationStream: () =>
          Promise.reject(new DictationStreamError("Speech model missing", { retryable: false })),
      }),
    );
    await start();
    await press("Insert transcription");
    await act(() => whenDictationStatus(store, "A", "failed"));
    expect(pill()).toBeNull();
  });
});
