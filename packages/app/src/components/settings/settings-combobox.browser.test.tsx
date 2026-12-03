import React, { useCallback, useMemo, useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsCard, SettingsCombobox } from "@/components/settings";
import { i18n } from "@/i18n/i18next";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
});
afterEach(cleanup);

function ControlledCombobox({ onChange }: { onChange: (value: string) => void }) {
  const [value, setValue] = useState("whisper-1");
  const options = useMemo(
    () => [
      { label: "whisper-1", value: "whisper-1" },
      { label: "gpt-4o-transcribe", value: "gpt-4o-transcribe" },
      ...(value !== "whisper-1" && value !== "gpt-4o-transcribe" ? [{ label: value, value }] : []),
    ],
    [value],
  );
  const handleChange = useCallback(
    (next: string) => {
      setValue(next);
      onChange(next);
    },
    [onChange],
  );

  return (
    <SettingsCard>
      <SettingsCombobox
        label="Model"
        value={value}
        options={options}
        onValueChange={handleChange}
        allowCustomValue
        customValuePrefix="Use"
        searchPlaceholder="Search or enter model ID..."
        triggerTestID="model-combobox-trigger"
      />
    </SettingsCard>
  );
}

describe("SettingsCombobox", () => {
  it("lets the user enter a custom value or pick a preset option", async () => {
    const onChange = vi.fn();
    render(<ControlledCombobox onChange={onChange} />);

    fireEvent.click(screen.getByTestId("model-combobox-trigger"));
    const input = await screen.findByPlaceholderText("Search or enter model ID...");
    fireEvent.change(input, { target: { value: "FunAudioLLM/SenseVoiceSmall" } });

    const customOption = await screen.findByRole("button", {
      name: 'Use "FunAudioLLM/SenseVoiceSmall"',
    });
    fireEvent.click(customOption);

    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith("FunAudioLLM/SenseVoiceSmall"));
    expect(screen.getByTestId("model-combobox-trigger").textContent).toContain(
      "FunAudioLLM/SenseVoiceSmall",
    );

    fireEvent.click(screen.getByTestId("model-combobox-trigger"));
    fireEvent.click(await screen.findByRole("button", { name: "gpt-4o-transcribe" }));

    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith("gpt-4o-transcribe"));
    expect(screen.getByTestId("model-combobox-trigger").textContent).toContain("gpt-4o-transcribe");
  });
});
