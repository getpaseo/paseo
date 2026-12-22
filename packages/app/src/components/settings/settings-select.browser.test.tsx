import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect, vi } from "vitest";
import { page } from "vitest/browser";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { SettingsSelect } from "./index";

function canClick(element: Element): boolean {
  const { left, top, width, height } = element.getBoundingClientRect();
  return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

it("lets users scroll to the last settings option and select it", async ({ onTestFinished }) => {
  vi.stubGlobal("React", React);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  const options = Array.from({ length: 40 }, (_, index) => ({
    label: `Language ${index + 1}`,
    value: String(index),
  }));
  const onValueChange = vi.fn();
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <SettingsSelect
          label="Listening language"
          value="0"
          options={options}
          onValueChange={onValueChange}
        />
      </CoreRegistriesProvider>,
    ),
  );
  await page.getByRole("button", { name: "Listening language: Language 1" }).click();
  const middle = page.getByText("Language 10", { exact: true });
  const last = page.getByText("Language 40", { exact: true });
  await expect.poll(() => canClick(middle.element())).toBe(true);
  expect(canClick(last.element())).toBe(false);
  await middle.wheel({ delta: { y: 2_000 } });
  await expect.poll(() => canClick(last.element())).toBe(true);
  await last.click();
  expect(onValueChange).toHaveBeenCalledExactlyOnceWith("39");
});
