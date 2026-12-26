import { cleanup, fireEvent, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsDetailRow } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { i18n } from "@/i18n/i18next";
import { HostVoiceUnavailableView, VoiceDictationCard } from "./voice-page";

afterEach(cleanup);

const NOOP = () => {};

function getBorderWidths(card: HTMLElement): number[] {
  const widths: number[] = [];
  for (const element of card.querySelectorAll<HTMLElement>("*")) {
    const borderTop = Number.parseFloat(getComputedStyle(element).borderTopWidth);
    if (borderTop > 0) {
      widths.push(borderTop);
    }
  }
  return widths;
}

describe("VoiceDictationCard mute audio row", () => {
  it("renders the switch row with two dividers when output mute is supported and toggles value", () => {
    const onChangeMuteAudio = vi.fn();
    const view = render(
      <I18nextProvider i18n={i18n}>
        <VoiceDictationCard
          dictationEnabled
          dictationEnvVar={undefined}
          onChangeDictation={NOOP}
          isMuteAudioSupported
          muteAudioWhileDictating
          onChangeMuteAudio={onChangeMuteAudio}
        >
          <SettingsDetailRow label="Speech-to-text" summary="Local · whisper-base" onPress={NOOP} />
        </VoiceDictationCard>
      </I18nextProvider>,
    );

    const card = view.getByTestId("voice-dictation-card");
    const toggle = view.getByRole("switch", { name: "Mute audio while dictating" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(getBorderWidths(card)).toEqual([1, 1]);
    fireEvent.click(toggle);
    expect(onChangeMuteAudio).toHaveBeenCalledWith(false);
  });

  it("omits the row and renders a single divider between Dictation and Speech-to-text when unsupported", () => {
    const view = render(
      <I18nextProvider i18n={i18n}>
        <VoiceDictationCard
          dictationEnabled
          dictationEnvVar={undefined}
          onChangeDictation={NOOP}
          isMuteAudioSupported={false}
          muteAudioWhileDictating
          onChangeMuteAudio={NOOP}
        >
          <SettingsDetailRow label="Speech-to-text" summary="Local · whisper-base" onPress={NOOP} />
        </VoiceDictationCard>
      </I18nextProvider>,
    );

    const card = view.getByTestId("voice-dictation-card");
    expect(view.queryByRole("switch", { name: "Mute audio while dictating" })).toBeNull();
    expect(getBorderWidths(card)).toEqual([1]);
  });

  it("stays accessible above the host alert when speech settings are unavailable", () => {
    const onChange = vi.fn();
    const view = render(
      <I18nextProvider i18n={i18n}>
        <HostVoiceUnavailableView isSupported muteAudioWhileDictating onChangeMuteAudio={onChange}>
          <Alert size="md" variant="warning" title={i18n.t("settings.voice.updateHost")} />
        </HostVoiceUnavailableView>
      </I18nextProvider>,
    );

    const toggle = view.getByRole("switch", { name: "Mute audio while dictating" });
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(false);
    expect(view.getByText(i18n.t("settings.voice.updateHost"))).toBeTruthy();
  });
});
