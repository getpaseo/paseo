import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { getStringAsync } from "expo-clipboard";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { SignInCommand } from "./sign-in-command";

void i18n;

const COMMAND = "ACME_HOME=/home/me/.paseo/provider-instances/acme-work acme login";

const copied: (string | undefined)[] = [];
const toast = { copied: (label?: string) => copied.push(label) } as unknown as ToastApi;

it("shows the host's sign-in command and copies it", async ({ onTestFinished }) => {
  vi.stubGlobal("React", React);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <ToastApiProvider api={toast}>
          <SignInCommand command={COMMAND} />
        </ToastApiProvider>
      </CoreRegistriesProvider>,
    ),
  );
  await expect.element(page.getByText(COMMAND)).toBeVisible();

  await page.getByRole("button", { name: "Copy sign-in command" }).click();

  await expect.poll(() => copied).toEqual(["command"]);
  expect(await getStringAsync()).toBe(COMMAND);
});
