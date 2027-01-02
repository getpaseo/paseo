import { cleanup, fireEvent, render } from "@testing-library/react";
import type { CSSProperties } from "react";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import type { DictationAudioInputDevice } from "@/audio";
import { FOOTER_HEIGHT } from "@/constants/layout";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { DictationStatus } from "@/dictation";
import { i18n } from "@/i18n/i18next";
import { DictationOverlay, type DictationInputChooserProps } from "./dictation-controls";

const COMPACT_FRAME = { width: 358, display: "flex", flexDirection: "column" } as const;
const NARROW_ANDROID_BAR_FRAME = { width: 328, display: "flex", flexDirection: "column" } as const;
const WIDE_FRAME = { ...COMPACT_FRAME, width: 820 } as const;

const PHONE_MIC: DictationAudioInputDevice = {
  id: "android:builtin",
  name: "Phone microphone",
  kind: "builtin",
  isDefault: true,
};
const PIXEL_BUDS: DictationAudioInputDevice = {
  id: "android:bt:pixel-buds-pro-2",
  name: "Pixel Buds Pro 2",
  kind: "bluetooth",
  isDefault: false,
};
const WIRED_HEADSET: DictationAudioInputDevice = {
  id: "android:wired",
  name: "Wired headset",
  kind: "wired",
  isDefault: false,
};
const USB_MIC: DictationAudioInputDevice = {
  id: "android:usb:shure-mv7",
  name: "Shure MV7",
  kind: "usb",
  isDefault: false,
};

interface OverlayCase {
  label: string;
  kind: DictationStatus["kind"];
  canSave: boolean;
  buttons: string[];
  spinner: boolean;
}

const CAPTURE_BUTTONS = [
  "Cancel dictation",
  "Insert transcription",
  "Insert transcription and send",
];
const DECISION_SAVE_BUTTONS = ["Discard recording", "Save recording", "Retry dictation"];
const DECISION_BUTTONS = ["Discard recording", "Retry dictation"];

const CASES: OverlayCase[] = [
  {
    label: "recording",
    kind: "recording",
    canSave: false,
    buttons: CAPTURE_BUTTONS,
    spinner: false,
  },
  {
    label: "recording (ignores save handler)",
    kind: "recording",
    canSave: true,
    buttons: CAPTURE_BUTTONS,
    spinner: false,
  },
  {
    label: "paused",
    kind: "paused",
    canSave: true,
    buttons: CAPTURE_BUTTONS,
    spinner: false,
  },
  {
    label: "uploading online",
    kind: "uploading",
    canSave: false,
    buttons: ["Cancel dictation"],
    spinner: true,
  },
  {
    label: "uploading offline (waiting_for_connection)",
    kind: "uploading",
    canSave: true,
    buttons: ["Cancel dictation", "Save recording"],
    spinner: true,
  },
  {
    label: "failed with audio",
    kind: "failed",
    canSave: true,
    buttons: DECISION_SAVE_BUTTONS,
    spinner: false,
  },
  {
    label: "failed without save handler",
    kind: "failed",
    canSave: false,
    buttons: DECISION_BUTTONS,
    spinner: false,
  },
  {
    label: "empty (no-transcript) with audio",
    kind: "empty",
    canSave: true,
    buttons: DECISION_SAVE_BUTTONS,
    spinner: false,
  },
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
const ON_SAVE = () => pressed.push("save");

afterEach(() => {
  pressed.length = 0;
  cleanup();
});

function overlay(
  kind: DictationStatus["kind"],
  canSave: boolean,
  frameStyle: CSSProperties,
  inputChooser?: DictationInputChooserProps,
) {
  return (
    <I18nextProvider i18n={i18n}>
      <CoreRegistriesProvider>
        <SafeAreaProvider>
          <div data-testid="frame" style={frameStyle}>
            <DictationOverlay
              volume={0}
              duration={65}
              status={STATUSES[kind]}
              onSaveRecording={canSave ? ON_SAVE : undefined}
              inputChooser={inputChooser}
              {...HANDLERS}
            />
          </div>
        </SafeAreaProvider>
      </CoreRegistriesProvider>
    </I18nextProvider>
  );
}

function renderOverlay(
  kind: DictationStatus["kind"],
  canSave = false,
  frameStyle: CSSProperties = COMPACT_FRAME,
  inputChooser?: DictationInputChooserProps,
) {
  const view = render(overlay(kind, canSave, frameStyle, inputChooser));
  return {
    ...view,
    change: (
      next: DictationStatus["kind"],
      nextCanSave = false,
      nextChooser: DictationInputChooserProps | undefined = inputChooser,
    ) => view.rerender(overlay(next, nextCanSave, frameStyle, nextChooser)),
    buttonNames: () =>
      view.getAllByRole("button").map((button) => button.getAttribute("aria-label")),
  };
}

function rect(element: Element) {
  const { left, right, top, bottom, height } = element.getBoundingClientRect();
  return { left, right, top, bottom, height };
}

describe("DictationOverlay", () => {
  it.each(CASES)("shows controls and the timer, and no text, while $label", (state) => {
    const view = renderOverlay(state.kind, state.canSave);

    expect(view.getByTestId("frame").textContent).toBe("01:05");
    expect(view.buttonNames()).toEqual(state.buttons);
    expect(view.queryByRole("progressbar") !== null).toBe(state.spinner);
  });

  it("routes Save recording independently without triggering Retry, Discard, or Cancel", () => {
    const view = renderOverlay("uploading", true);
    fireEvent.click(view.getByRole("button", { name: "Save recording" }));
    fireEvent.click(view.getByRole("button", { name: "Cancel dictation" }));
    expect(pressed).toEqual(["save", "cancel"]);

    view.change("failed", true);
    fireEvent.click(view.getByRole("button", { name: "Save recording" }));
    fireEvent.click(view.getByRole("button", { name: "Retry dictation" }));
    fireEvent.click(view.getByRole("button", { name: "Discard recording" }));
    expect(pressed).toEqual(["save", "cancel", "save", "retry", "discard"]);
  });

  it.each([
    ["compact", COMPACT_FRAME],
    ["wide", WIDE_FRAME],
  ])("holds the bar, timer and buttons still across states on %s", (_label, frameStyle) => {
    const view = renderOverlay("recording", false, frameStyle);
    const measure = () => ({
      bar: rect(view.getByTestId("frame")),
      timer: rect(view.getByText("01:05")),
      leading: rect(view.getAllByRole("button")[0]!),
    });
    const recording = measure();
    const recordingButtons = view.getAllByRole("button");
    const leftActionSlot = rect(recordingButtons[1]!);
    const rightActionSlot = rect(recordingButtons[2]!);
    expect(recording.bar.height).toBe(FOOTER_HEIGHT);

    for (const { label, kind, canSave } of CASES) {
      view.change(kind, canSave);
      expect(measure(), label).toEqual(recording);
      if (kind !== "uploading") {
        expect(rect(view.getAllByRole("button").at(-1)!), `${label}: right action slot`).toEqual(
          rightActionSlot,
        );
      }
      const saveButton = view.queryByRole("button", { name: "Save recording" });
      if (saveButton) {
        expect(rect(saveButton), `${label}: Save recording left slot`).toEqual(leftActionSlot);
      }
    }
  });

  it.each([
    ["360dp phone bar (328px)", NARROW_ANDROID_BAR_FRAME],
    ["compact (358px)", COMPACT_FRAME],
    ["wide (820px)", WIDE_FRAME],
  ])(
    "holds the bar, timer, and symmetric slots still across all states with input chooser on %s without overlap",
    (_label, frameStyle) => {
      const chooser: DictationInputChooserProps = {
        devices: [PHONE_MIC, PIXEL_BUDS, WIRED_HEADSET, USB_MIC],
        activeDevice: PIXEL_BUDS,
        preferredDeviceId: PIXEL_BUDS.id,
        disconnectedPreferredDevice: null,
        switching: false,
        pendingDeviceId: null,
        onOpen: () => {},
        onSelectDevice: () => {},
      };
      const view = renderOverlay("recording", false, frameStyle, chooser);
      const measure = () => ({
        bar: rect(view.getByTestId("frame")),
        timer: rect(view.getByText("01:05")),
        cancel: rect(view.getAllByRole("button")[0]!),
      });

      const baseline = measure();
      const chooserButton = view.getByRole("button", {
        name: "Select microphone (Pixel Buds Pro 2)",
      });
      const insertButton = view.getByRole("button", { name: "Insert transcription" });
      const chooserRect = rect(chooserButton);
      const insertRect = rect(insertButton);
      const sendRect = rect(view.getByRole("button", { name: "Insert transcription and send" }));

      expect(chooserRect.left - baseline.cancel.right).toBeCloseTo(8, 1);
      expect(chooserRect.right - chooserRect.left).toBeCloseTo(36, 1);
      // The buttons sit the same distance from every edge of the bar.
      expect(baseline.cancel.left - baseline.bar.left).toBeCloseTo(19.5, 1);
      expect(baseline.bar.right - sendRect.right).toBeCloseTo(19.5, 1);
      expect(baseline.cancel.top - baseline.bar.top).toBeCloseTo(19.5, 1);
      expect(baseline.timer.left).toBeGreaterThan(chooserRect.right);
      expect(insertRect.left).toBeGreaterThan(baseline.timer.right);

      // Leading and trailing slots stay symmetric across every state, even when chooser hides.
      for (const { label, kind, canSave } of CASES) {
        view.change(kind, canSave, chooser);
        expect(measure(), label).toEqual(baseline);
        const expectedVisible = kind === "recording" || kind === "paused";
        expect(
          view.queryByRole("button", { name: "Select microphone (Pixel Buds Pro 2)" }) !== null,
          label,
        ).toBe(expectedVisible);
      }
    },
  );

  it("opens chooser menu, lists devices, shows connecting spinner, and shows disconnected saved headset with In use on phone mic", () => {
    const chosen: Array<string | null> = [];
    const chooser: DictationInputChooserProps = {
      devices: [PHONE_MIC, PIXEL_BUDS, WIRED_HEADSET, USB_MIC],
      activeDevice: PHONE_MIC,
      preferredDeviceId: null,
      disconnectedPreferredDevice: null,
      switching: false,
      pendingDeviceId: null,
      onOpen: () => pressed.push("open chooser"),
      onSelectDevice: (deviceId) => chosen.push(deviceId),
    };

    const view = renderOverlay("recording", false, WIDE_FRAME, chooser);
    const trigger = view.getByRole("button", { name: "Select microphone (Phone microphone)" });
    fireEvent.click(trigger);

    expect(pressed).toEqual(["open chooser"]);
    expect(view.getByText("System default")).toBeTruthy();
    expect(view.getByText("Pixel Buds Pro 2")).toBeTruthy();
    expect(view.getByText("Wired headset")).toBeTruthy();
    expect(view.getByText("Shure MV7")).toBeTruthy();

    fireEvent.click(view.getByTestId(`dictation-input-option-${PIXEL_BUDS.id}`));
    expect(chosen).toEqual([PIXEL_BUDS.id]);

    // Connecting state shows spinner inside the chooser button.
    view.change("recording", false, {
      ...chooser,
      preferredDeviceId: PIXEL_BUDS.id,
      switching: true,
      pendingDeviceId: PIXEL_BUDS.id,
    });
    expect(view.queryByRole("progressbar")).not.toBeNull();

    // Disconnected saved headset stays visible & disabled with "Disconnected", Phone mic gets "In use".
    view.change("recording", false, {
      ...chooser,
      devices: [PHONE_MIC],
      activeDevice: PHONE_MIC,
      preferredDeviceId: PIXEL_BUDS.id,
      disconnectedPreferredDevice: PIXEL_BUDS,
      switching: false,
      pendingDeviceId: null,
    });
    fireEvent.click(view.getByRole("button", { name: "Select microphone (Phone microphone)" }));
    expect(view.getByText("In use")).toBeTruthy();
    expect(view.getByText("Disconnected")).toBeTruthy();
    expect(view.getByText("Pixel Buds Pro 2")).toBeTruthy();
  });

  it("names a USB microphone without a product name in the app's language", async () => {
    onTestFinished(async () => {
      await i18n.changeLanguage("en");
    });
    await i18n.changeLanguage("fr");
    const unnamedUsb = { ...USB_MIC, id: "android:usb", name: "" };
    const view = renderOverlay("recording", false, WIDE_FRAME, {
      devices: [PHONE_MIC, unnamedUsb],
      activeDevice: unnamedUsb,
      preferredDeviceId: unnamedUsb.id,
      disconnectedPreferredDevice: null,
      switching: false,
      pendingDeviceId: null,
      onOpen: () => {},
      onSelectDevice: () => {},
    });

    fireEvent.click(view.getByRole("button", { name: /Microphone USB/ }));

    expect(view.getByTestId("dictation-input-option-android:usb").textContent).toContain(
      "Microphone USB",
    );
  });
});
