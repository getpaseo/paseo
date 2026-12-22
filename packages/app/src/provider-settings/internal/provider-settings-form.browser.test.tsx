import React, { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import type {
  ProviderConfigField,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { createProviderSettingsWriter } from "./instance-settings";
import { ProviderSettingsForm } from "./provider-settings-form";

void i18n;

const FIELDS: ProviderConfigField[] = [
  {
    type: "select",
    key: "mode",
    label: "Sign-in",
    default: "account",
    options: [
      { value: "account", label: "Account", description: "Use your subscription" },
      { value: "key", label: "API key" },
    ],
  },
  { type: "text", key: "url", label: "Base URL", visibleWhen: { key: "mode", equals: "key" } },
  { type: "secret", key: "token", label: "Token", visibleWhen: { key: "mode", equals: ["key"] } },
  { type: "toggle", key: "share", label: "Share skills", default: false },
];

function settingsFor(
  change: Partial<ProviderInstanceSettingsSnapshot>,
): ProviderInstanceSettingsSnapshot {
  return { fields: FIELDS, values: {}, secretStatus: {}, ...change };
}

function Host(props: ComponentProps<typeof ProviderSettingsForm>) {
  return (
    <CoreRegistriesProvider>
      <ProviderSettingsForm {...props} />
    </CoreRegistriesProvider>
  );
}

const cleanups: (() => void)[] = [];
beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The form against a host that records what it was asked to write. */
function mount(initial: Partial<ProviderInstanceSettingsSnapshot> = {}) {
  const patches: MutableDaemonConfigPatch[] = [];
  const secretWrites: [string, Record<string, string | null>][] = [];
  let secretError: string | null = null;
  const writer = createProviderSettingsWriter({
    providerId: "acme-work",
    readStored: () => ({ share: true }),
    patchConfig: async (patch) => {
      patches.push(patch);
    },
    setSecrets: async (providerId, secrets) => {
      secretWrites.push([providerId, secrets]);
      return { error: secretError };
    },
  });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const render = (change: Partial<ProviderInstanceSettingsSnapshot>) =>
    act(() => root.render(<Host settings={settingsFor(change)} writer={writer} />));
  render(initial);
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  return {
    patches,
    secretWrites,
    render,
    refuseSecrets: (message: string) => {
      secretError = message;
    },
  };
}

const textbox = (name: string) => page.getByRole("textbox", { name, exact: true });
const button = (name: string) => page.getByRole("button", { name, exact: true });

describe("ProviderSettingsForm", () => {
  it("saves a picked option with the other stored settings", async () => {
    const host = mount();
    await expect.element(page.getByText("Use your subscription")).toBeVisible();

    await button("Sign-in: Account").click();
    await page.getByText("API key", { exact: true }).click();

    await expect
      .poll(() => host.patches)
      .toEqual([
        { providers: { "acme-work": { instanceSettings: { share: true, mode: "key" } } } },
      ]);
  });

  it("saves a toggle", async () => {
    const host = mount({ values: { share: true } });

    await page.getByRole("switch", { name: "Share skills" }).click();

    await expect
      .poll(() => host.patches)
      .toEqual([{ providers: { "acme-work": { instanceSettings: { share: false } } } }]);
  });

  it("shows conditional fields when the live settings come to match", async () => {
    const host = mount();
    await expect.element(textbox("Base URL")).not.toBeInTheDocument();

    host.render({ values: { mode: "key" } });

    await expect.element(textbox("Base URL")).toBeVisible();
    await expect.element(page.getByLabelText("Token", { exact: true })).toBeVisible();
  });

  it("saves text once it is changed, and follows the host afterwards", async () => {
    const host = mount({ values: { mode: "key", url: "https://old.test" } });
    await expect.element(button("Save Base URL")).toBeDisabled();

    await textbox("Base URL").fill("https://new.test");
    await button("Save Base URL").click();

    await expect
      .poll(() => host.patches)
      .toEqual([
        {
          providers: {
            "acme-work": { instanceSettings: { share: true, url: "https://new.test" } },
          },
        },
      ]);
    host.render({ values: { mode: "key", url: "https://elsewhere.test" } });
    await expect.element(textbox("Base URL")).toHaveValue("https://elsewhere.test");
  });

  it("sends a secret to the secret store and nowhere else", async () => {
    const host = mount({ values: { mode: "key" }, secretStatus: { token: false } });
    await expect.element(page.getByText("Not set", { exact: true })).toBeVisible();
    await expect.element(button("Clear Token")).toBeDisabled();

    await page.getByLabelText("Token", { exact: true }).fill("sk-secret");
    await button("Save Token").click();

    await expect.poll(() => host.secretWrites).toEqual([["acme-work", { token: "sk-secret" }]]);
    await expect.element(page.getByLabelText("Token", { exact: true })).toHaveValue("");
    expect(host.patches).toEqual([]);
  });

  it("clears a stored secret", async () => {
    const host = mount({ values: { mode: "key" }, secretStatus: { token: true } });
    await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();

    await button("Clear Token").click();

    await expect.poll(() => host.secretWrites).toEqual([["acme-work", { token: null }]]);
    expect(host.patches).toEqual([]);
  });

  it("keeps the typed secret and says why when the host refuses it", async () => {
    const host = mount({ values: { mode: "key" } });
    host.refuseSecrets("Secret store is read-only");

    await page.getByLabelText("Token", { exact: true }).fill("sk-secret");
    await button("Save Token").click();

    await expect.element(page.getByRole("alert")).toHaveTextContent("Secret store is read-only");
    await expect.element(page.getByLabelText("Token", { exact: true })).toHaveValue("sk-secret");
  });

  it("draws the fields it knows beside one it does not", async () => {
    const future = { type: "color", key: "tint", label: "Tint" } as unknown as ProviderConfigField;
    mount({ fields: [future, ...FIELDS] });

    await expect.element(page.getByRole("switch", { name: "Share skills" })).toBeVisible();
    await expect.element(page.getByText("Tint")).not.toBeInTheDocument();
  });
});
