import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { onTestFinished, vi } from "vitest";
import type { ToastApi } from "@/components/toast-host";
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

/** Test helper: a toast that records what it said was copied. */
export function recordingToast() {
  const copied: (string | undefined)[] = [];
  const api: ToastApi = {
    copied: (label) => void copied.push(label),
    show: () => () => {},
    error: () => {},
  };
  return { api, copied };
}
