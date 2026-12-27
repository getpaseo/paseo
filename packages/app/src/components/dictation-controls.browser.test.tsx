import { cleanup, fireEvent, render } from "@testing-library/react";
import type { CSSProperties } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import { FOOTER_HEIGHT } from "@/constants/layout";
import type { DictationStatus } from "@/hooks/use-dictation";
import { i18n } from "@/i18n/i18next";
import { DictationOverlay } from "./dictation-controls";

const COMPACT_FRAME = { width: 358, display: "flex", flexDirection: "column" } as const;
const WIDE_FRAME = { ...COMPACT_FRAME, width: 820 } as const;

interface OverlayCase {
  kind: DictationStatus["kind"];
  buttons: string[];
  spinner: boolean;
}

const CAPTURE_BUTTONS = [
  "Cancel dictation",
  "Insert transcription",
  "Insert transcription and send",
];
const DECISION_BUTTONS = ["Discard recording", "Retry dictation"];

const CASES: OverlayCase[] = [
  { kind: "recording", buttons: CAPTURE_BUTTONS, spinner: false },
  { kind: "paused", buttons: CAPTURE_BUTTONS, spinner: false },
  { kind: "uploading", buttons: ["Cancel dictation"], spinner: true },
  { kind: "failed", buttons: DECISION_BUTTONS, spinner: false },
  { kind: "empty", buttons: DECISION_BUTTONS, spinner: false },
];

const STATUSES: Record<DictationStatus["kind"], DictationStatus> = {
  idle: { kind: "idle" },
  recording: { kind: "recording" },
  paused: { kind: "paused" },
  uploading: { kind: "uploading" },
  failed: { kind: "failed" },
  empty: { kind: "empty" },
};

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

function overlay(kind: DictationStatus["kind"], frameStyle: CSSProperties) {
  return (
    <I18nextProvider i18n={i18n}>
      <div data-testid="frame" style={frameStyle}>
        <DictationOverlay volume={0} duration={65} status={STATUSES[kind]} {...HANDLERS} />
      </div>
    </I18nextProvider>
  );
}

function renderOverlay(kind: DictationStatus["kind"], frameStyle: CSSProperties = COMPACT_FRAME) {
  const view = render(overlay(kind, frameStyle));
  return {
    ...view,
    change: (next: DictationStatus["kind"]) => view.rerender(overlay(next, frameStyle)),
    buttonNames: () =>
      view.getAllByRole("button").map((button) => button.getAttribute("aria-label")),
  };
}

function rect(element: Element) {
  const { left, right, top, bottom, height } = element.getBoundingClientRect();
  return { left, right, top, bottom, height };
}

describe("DictationOverlay", () => {
  it.each(CASES)("shows controls and the timer, and no text, while $kind", (state) => {
    const view = renderOverlay(state.kind);

    expect(view.getByTestId("frame").textContent).toBe("01:05");
    expect(view.buttonNames()).toEqual(state.buttons);
    expect(view.queryByRole("progressbar") !== null).toBe(state.spinner);
  });

  it("keeps Cancel enabled while processing and routes Retry and Discard after a failure", () => {
    const view = renderOverlay("uploading");
    fireEvent.click(view.getByRole("button", { name: "Cancel dictation" }));
    expect(pressed).toEqual(["cancel"]);

    view.change("failed");
    fireEvent.click(view.getByRole("button", { name: "Retry dictation" }));
    fireEvent.click(view.getByRole("button", { name: "Discard recording" }));
    expect(pressed).toEqual(["cancel", "retry", "discard"]);
  });

  it.each([
    ["compact", COMPACT_FRAME],
    ["wide", WIDE_FRAME],
  ])("holds the bar, timer and buttons still across states on %s", (_label, frameStyle) => {
    const view = renderOverlay("recording", frameStyle);
    const measure = () => ({
      bar: rect(view.getByTestId("frame")),
      timer: rect(view.getByText("01:05")),
      leading: rect(view.getAllByRole("button")[0]!),
    });
    const recording = measure();
    const sendEdge = rect(view.getAllByRole("button").at(-1)!);
    expect(recording.bar.height).toBe(FOOTER_HEIGHT);

    for (const { kind } of CASES) {
      view.change(kind);
      expect(measure(), kind).toEqual(recording);
      if (kind !== "uploading") {
        expect(rect(view.getAllByRole("button").at(-1)!), `${kind}: last button`).toEqual(sendEdge);
      }
    }
  });
});
