import { cleanup, fireEvent, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { MuteAudioWhileDictatingRow } from "./mute-audio-row";

afterEach(cleanup);

const NOOP = () => {};

describe("MuteAudioWhileDictatingRow", () => {
  it("renders the switch row when output mute is supported and toggles value", () => {
    const onChange = vi.fn();
    const view = render(
      <I18nextProvider i18n={i18n}>
        <MuteAudioWhileDictatingRow isSupported value onChange={onChange} />
      </I18nextProvider>,
    );

    const toggle = view.getByRole("switch", { name: "Mute audio while dictating" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it("renders nothing when output mute is unsupported", () => {
    const view = render(
      <I18nextProvider i18n={i18n}>
        <MuteAudioWhileDictatingRow isSupported={false} value onChange={NOOP} />
      </I18nextProvider>,
    );

    expect(view.queryByRole("switch", { name: "Mute audio while dictating" })).toBeNull();
  });
});
