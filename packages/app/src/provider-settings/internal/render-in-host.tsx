import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { onTestFinished, vi } from "vitest";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";

void i18n;

/** Test helper: renders until the running test finishes and returns a rerender function. */
export function renderInHost(node: ReactNode): (next: ReactNode) => void {
  vi.stubGlobal("React", React);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  const render = (next: ReactNode) =>
    act(() => root.render(<CoreRegistriesProvider>{next}</CoreRegistriesProvider>));
  render(node);
  return render;
}
