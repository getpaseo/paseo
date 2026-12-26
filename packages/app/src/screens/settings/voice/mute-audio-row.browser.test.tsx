import { cleanup, fireEvent, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Alert } from "@/components/ui/alert";
import { i18n } from "@/i18n/i18next";
import { HostVoiceUnavailableView, VoiceDictationCard } from "./voice-page";
import type { SpeechSiteSummary } from "./voice-settings";

afterEach(cleanup);

const NOOP = () => {};
const STT_SUMMARY: SpeechSiteSummary = { kind: "local", model: "whisper-base" };

describe("VoiceDictationCard mute audio row", () => {
  it("renders the switch row when output mute is supported and toggles value", () => {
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
          sttSummary={STT_SUMMARY}
          onOpenStt={NOOP}
        />
      </I18nextProvider>,
    );

    const card = view.getByTestId("voice-dictation-card");
    const toggle = view.getByRole("switch", { name: "Mute audio while dictating" });
    expect(card.children).toHaveLength(3);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(onChangeMuteAudio).toHaveBeenCalledWith(false);
  });

  it("omits the row and leaves no empty divider wrapper when output mute is unsupported", () => {
    const view = render(
      <I18nextProvider i18n={i18n}>
        <VoiceDictationCard
          dictationEnabled
          dictationEnvVar={undefined}
          onChangeDictation={NOOP}
          isMuteAudioSupported={false}
          muteAudioWhileDictating
          onChangeMuteAudio={NOOP}
          sttSummary={STT_SUMMARY}
          onOpenStt={NOOP}
        />
      </I18nextProvider>,
    );

    const card = view.getByTestId("voice-dictation-card");
    expect(view.queryByRole("switch", { name: "Mute audio while dictating" })).toBeNull();
    expect(card.children).toHaveLength(2);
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
