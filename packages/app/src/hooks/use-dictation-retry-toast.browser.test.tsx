import { act, cleanup, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it } from "vitest";
import type { ToastApi } from "@/components/toast-host";
import { ToastProvider, useToast } from "@/contexts/toast-context";
import type { TransportState } from "@/dictation";
import type { DictationStatus } from "@/hooks/use-dictation";
import { i18n } from "@/i18n/i18next";
import { useDictationRetryToast } from "./use-dictation-retry-toast";

const RECORDING: DictationStatus = { kind: "recording" };
const latestToast: { current: ToastApi | null } = { current: null };

afterEach(() => {
  latestToast.current = null;
  cleanup();
});

function retrying(attempt: number): TransportState {
  return { kind: "retrying", attempt, maxAttempts: 3, reason: "Socket stalled" };
}

function Probe(props: { status: DictationStatus; transportState: TransportState }) {
  latestToast.current = useToast();
  useDictationRetryToast(props);
  return null;
}

function mountProbe(initial: { status: DictationStatus; transportState: TransportState }) {
  const tree = (props: typeof initial | null) => (
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider>
        <ToastProvider>{props ? <Probe {...props} /> : null}</ToastProvider>
      </SafeAreaProvider>
    </I18nextProvider>
  );
  const view = render(tree(initial));
  return {
    show: (props: typeof initial) => view.rerender(tree(props)),
    leave: () => view.rerender(tree(null)),
  };
}

/** Toasts on screen. A dismissed one leaves the accessibility tree before its fade ends. */
function visibleToasts(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('[role="alert"]')].filter(
    (alert) => alert.closest('[aria-hidden="true"]') === null,
  );
}

function toastTexts(): Array<string | null> {
  return visibleToasts().map((toast) => toast.textContent);
}

describe("useDictationRetryToast", () => {
  it("updates one warning toast in place through every attempt and dismisses it on recovery", () => {
    const probe = mountProbe({ status: RECORDING, transportState: retrying(1) });
    const [first] = visibleToasts();
    expect(first?.dataset.testid).toBe("dictation-retry-toast");
    expect(toastTexts()).toEqual(["Connection issue · Retrying (1/3) — audio saved"]);

    for (const attempt of [2, 3]) {
      probe.show({ status: RECORDING, transportState: retrying(attempt) });
      expect(toastTexts()).toEqual([`Connection issue · Retrying (${attempt}/3) — audio saved`]);
      expect(visibleToasts()[0]).toBe(first);
    }

    probe.show({ status: RECORDING, transportState: { kind: "streaming" } });
    expect(toastTexts()).toEqual([]);
  });

  it.each<[string, DictationStatus, TransportState]>([
    ["cancel or completion", { kind: "idle" }, { kind: "idle" }],
    [
      "exhausted retries",
      RECORDING,
      { kind: "paused_after_retries", reason: "x", retryable: true },
    ],
    ["a lost connection", RECORDING, { kind: "waiting_for_connection" }],
    ["confirm, where the bar reports retries", { kind: "uploading" }, retrying(1)],
  ])("dismisses on %s", (_label, status, transportState) => {
    const probe = mountProbe({ status: RECORDING, transportState: retrying(1) });
    expect(toastTexts()).toHaveLength(1);

    probe.show({ status, transportState });
    expect(toastTexts()).toEqual([]);
  });

  it("dismisses when the composer leaves the screen", () => {
    const probe = mountProbe({ status: RECORDING, transportState: retrying(1) });
    probe.leave();
    expect(toastTexts()).toEqual([]);
  });

  it("leaves another feature's newer toast on screen when dictation recovers", () => {
    const probe = mountProbe({ status: RECORDING, transportState: retrying(1) });
    act(() => {
      latestToast.current!.show("Workspace archived", { durationMs: null });
    });

    probe.show({ status: RECORDING, transportState: { kind: "streaming" } });
    expect(toastTexts()).toEqual(["Workspace archived"]);
  });
});
