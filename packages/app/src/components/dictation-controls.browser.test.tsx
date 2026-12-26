import { cleanup, fireEvent, render } from "@testing-library/react";
import type { CSSProperties } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import type { TransportFailureCause, TransportState } from "@/dictation";
import type { DictationStatus } from "@/hooks/use-dictation";
import { i18n } from "@/i18n/i18next";
import { DictationOverlay } from "./dictation-controls";

const COMPACT_FRAME = { width: 358, display: "flex", flexDirection: "column" } as const;
const WIDE_FRAME = { ...COMPACT_FRAME, width: 820 } as const;
const LONG_REASON =
  "Speech provider returned 503 Service Unavailable. Check the provider status page, then try again.";

const RECORDING: DictationStatus = { kind: "recording" };
const UPLOADING: DictationStatus = { kind: "uploading" };

function retrying(attempt: number): TransportState {
  return { kind: "retrying", attempt, maxAttempts: 3, reason: "Socket stalled" };
}

function failed(
  cause: TransportFailureCause,
  reason: string,
): Pick<OverlayCase, "status" | "transportState"> {
  return {
    status: { kind: "failed", cause, reason },
    transportState: { kind: "failed", cause, reason, retryable: true },
  };
}

interface OverlayCase {
  name: string;
  status: DictationStatus;
  transportState: TransportState;
  message: string | null;
  buttons: string[];
  spinner: boolean;
}

const RECORDING_BUTTONS = [
  "Cancel dictation",
  "Insert transcription",
  "Insert transcription and send",
];
const DECISION_BUTTONS = ["Discard recording", "Retry dictation"];

const CASES: OverlayCase[] = [
  ...(["idle", "starting", "streaming"] as const).map((kind) => ({
    name: `recording while ${kind}`,
    status: RECORDING,
    transportState: { kind },
    message: null,
    buttons: RECORDING_BUTTONS,
    spinner: false,
  })),
  {
    name: "offline while recording",
    status: RECORDING,
    transportState: { kind: "waiting_for_connection" },
    message: "Offline · Recording locally",
    buttons: RECORDING_BUTTONS,
    spinner: false,
  },
  ...[1, 2, 3].map((attempt) => ({
    name: `retry ${attempt} while recording`,
    status: RECORDING,
    transportState: retrying(attempt),
    message: `Connection issue · Retrying (${attempt}/3) — audio saved`,
    buttons: RECORDING_BUTTONS,
    spinner: false,
  })),
  {
    name: "retries exhausted while recording",
    status: RECORDING,
    transportState: { kind: "paused_after_retries", reason: LONG_REASON, retryable: true },
    message: "Server unreachable · Audio saved locally",
    buttons: RECORDING_BUTTONS,
    spinner: false,
  },
  {
    name: "non-retryable failure while recording",
    status: RECORDING,
    transportState: {
      kind: "paused_after_retries",
      reason: "Dictation STT not configured",
      retryable: false,
    },
    message: "Audio saved locally · Dictation STT not configured",
    buttons: RECORDING_BUTTONS,
    spinner: false,
  },
  {
    name: "microphone interrupted by the OS",
    status: { kind: "paused" },
    transportState: { kind: "waiting_for_connection" },
    message: "Microphone interrupted. Waiting to resume…",
    buttons: RECORDING_BUTTONS,
    spinner: false,
  },
  {
    name: "confirmed while offline",
    status: UPLOADING,
    transportState: { kind: "waiting_for_connection" },
    message: "Waiting for host · Audio saved",
    buttons: ["Cancel dictation"],
    spinner: true,
  },
  ...[1, 2, 3].map((attempt) => ({
    name: `retry ${attempt} after confirm`,
    status: UPLOADING,
    transportState: retrying(attempt),
    message: `Retrying transcription (${attempt}/3) · Audio saved`,
    buttons: ["Cancel dictation"],
    spinner: true,
  })),
  ...(["finalizing", "starting", "streaming"] as const).map((kind) => ({
    name: `confirmed while ${kind}`,
    status: UPLOADING,
    transportState: { kind },
    message: null,
    buttons: ["Cancel dictation"],
    spinner: true,
  })),
  {
    name: "failed after confirm",
    ...failed("transcription", LONG_REASON),
    message: `Transcription failed · Audio saved · ${LONG_REASON}`,
    buttons: DECISION_BUTTONS,
    spinner: false,
  },
  {
    name: "microphone interrupted with saved audio",
    ...failed("capture", "Dictation was interrupted by another audio source."),
    message: "Recording interrupted · Audio saved",
    buttons: DECISION_BUTTONS,
    spinner: false,
  },
  {
    name: "empty transcript with saved audio",
    status: { kind: "empty", reason: "no-transcript" },
    transportState: { kind: "empty", reason: "no-transcript" },
    message: "No transcription returned · Audio saved",
    buttons: DECISION_BUTTONS,
    spinner: false,
  },
];

const pressed: string[] = [];
const HANDLERS = {
  onCancel: () => pressed.push("cancel"),
  onAccept: () => pressed.push("accept"),
  onAcceptAndSend: () => pressed.push("accept-and-send"),
  onRetry: () => pressed.push("retry"),
  onDiscard: () => pressed.push("discard"),
};

afterEach(() => {
  pressed.length = 0;
  cleanup();
});

function renderOverlay(
  input: Pick<OverlayCase, "status" | "transportState">,
  frameStyle: CSSProperties = COMPACT_FRAME,
) {
  const view = render(
    <I18nextProvider i18n={i18n}>
      <div data-testid="frame" style={frameStyle}>
        <DictationOverlay volume={0} duration={65} {...HANDLERS} {...input} />
      </div>
    </I18nextProvider>,
  );
  const buttonNames = () =>
    view.getAllByRole("button").map((button) => button.getAttribute("aria-label"));
  return { ...view, buttonNames };
}

function rect(element: Element) {
  const { left, right, top, bottom, height } = element.getBoundingClientRect();
  return { left, right, top, bottom, height };
}

describe("DictationOverlay", () => {
  it.each(CASES)("shows $name", ({ status, transportState, message, buttons, spinner }) => {
    const view = renderOverlay({ status, transportState });

    expect(view.queryByTestId("dictation-message")?.textContent ?? null).toBe(message);
    expect(view.getByText("01:05")).toBeTruthy();
    expect(view.buttonNames()).toEqual(buttons);
    expect(view.queryByRole("progressbar") !== null).toBe(spinner);
  });

  it("explains a recording without audio and offers only Discard", () => {
    const view = renderOverlay({
      status: { kind: "empty", reason: "no-audio" },
      transportState: { kind: "empty", reason: "no-audio" },
    });

    const message = view.getByTestId("dictation-message");
    expect(message.textContent).toBe("No audio was recorded. Is another app using the microphone?");
    expect(rect(message).bottom).toBeLessThan(rect(view.getByTestId("frame")).bottom);
    expect(view.queryByText("01:05")).toBeNull();
    expect(view.buttonNames()).toEqual(["Discard recording"]);
  });

  it("keeps Cancel enabled while processing and routes Retry and Discard after a failure", () => {
    const processing = renderOverlay({
      status: UPLOADING,
      transportState: { kind: "waiting_for_connection" },
    });
    fireEvent.click(processing.getByRole("button", { name: "Cancel dictation" }));
    expect(pressed).toEqual(["cancel"]);
    cleanup();

    const undecided = renderOverlay(failed("transcription", "Timed out"));
    fireEvent.click(undecided.getByRole("button", { name: "Retry dictation" }));
    fireEvent.click(undecided.getByRole("button", { name: "Discard recording" }));
    expect(pressed).toEqual(["cancel", "retry", "discard"]);
  });

  it.each([
    ["compact", COMPACT_FRAME],
    ["wide", WIDE_FRAME],
  ])("holds the bar, timer column and buttons still across states on %s", (_label, frameStyle) => {
    const baseline = renderOverlay(CASES[0]!, frameStyle);
    const bar = rect(baseline.getByTestId("frame"));
    const timerLeft = rect(baseline.getByText("01:05")).left;
    const cancel = rect(baseline.getByRole("button", { name: "Cancel dictation" }));
    cleanup();

    for (const state of CASES) {
      const view = renderOverlay(state, frameStyle);
      const frame = rect(view.getByTestId("frame"));
      expect(frame.height, `${state.name}: bar height`).toBe(bar.height);
      expect(rect(view.getByText("01:05")).left, `${state.name}: timer`).toBeCloseTo(timerLeft, 1);
      expect(rect(view.getAllByRole("button")[0]!), `${state.name}: X button`).toEqual(cancel);

      const message = view.queryByTestId("dictation-message");
      if (message) {
        const box = rect(message);
        expect(box.bottom, `${state.name}: message inside the bar`).toBeLessThan(frame.bottom);
        expect(rect(view.getByText("01:05")).bottom, `${state.name}: timer above`).toBeLessThan(
          box.top + 1,
        );
      }
      cleanup();
    }
  });
});
