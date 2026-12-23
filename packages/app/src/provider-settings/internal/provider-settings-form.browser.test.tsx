import { act } from "react";
import { hostWith } from "./settings-host";
import { useQuery, QueryClientProvider, skipToken } from "@tanstack/react-query";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import type {
  ProviderConfigField,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import type { ProviderSettingsWriter, SettingValue } from "./instance-settings";
import { ProviderSettingsForm, useSettingsForm } from "./provider-settings-form";
import { renderInHost } from "./render-in-host";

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

/** A writer that records what it is asked to write. */
function recordingWriter() {
  const saved: [string, SettingValue | undefined][] = [];
  const secrets: [string, string | null][] = [];
  let refusal: string | null = null;
  const writer: ProviderSettingsWriter = {
    saveValue: async (key, value) => void saved.push([key, value]),
    saveSecret: async (key, value) => {
      if (refusal) throw new Error(refusal);
      secrets.push([key, value]);
    },
  };
  return {
    writer,
    saved,
    secrets,
    refuseSecrets: (message: string) => {
      refusal = message;
    },
  };
}

function Form({
  settings,
  writer,
  stored = settings.values,
}: {
  settings: ProviderInstanceSettingsSnapshot;
  writer: ProviderSettingsWriter;
  stored?: Record<string, unknown>;
}) {
  const form = useSettingsForm(writer, settings, stored);
  return <ProviderSettingsForm form={form} />;
}
function mount(initial: Partial<ProviderInstanceSettingsSnapshot> = {}) {
  const recording = recordingWriter();
  const form = (change: Partial<ProviderInstanceSettingsSnapshot>) => (
    <Form settings={settingsFor(change)} writer={recording.writer} />
  );
  const rerender = renderInHost(form(initial));
  return {
    ...recording,
    render: (change: Partial<ProviderInstanceSettingsSnapshot>) => rerender(form(change)),
  };
}

const textbox = (name: string) => page.getByRole("textbox", { name, exact: true });
const button = (name: string) => page.getByRole("button", { name, exact: true });

describe("ProviderSettingsForm", () => {
  it("saves a picked option", async () => {
    const host = mount();
    await expect.element(page.getByText("Use your subscription")).toBeVisible();

    await button("Sign-in: Account").click();
    await page.getByText("API key", { exact: true }).click();

    await expect.poll(() => host.saved).toEqual([["mode", "key"]]);
  });

  it("saves a toggle", async () => {
    const host = mount({ values: { share: true } });

    await page.getByRole("switch", { name: "Share skills" }).click();

    await expect.poll(() => host.saved).toEqual([["share", false]]);
  });

  it("shows a choice with no stored value or default as not set", async () => {
    const region: ProviderConfigField = {
      type: "select",
      key: "region",
      label: "Region",
      // An option whose value is empty is still a choice nobody has made.
      options: [{ value: "", label: "Automatic" }],
    };
    const inEurope: ProviderConfigField = {
      type: "text",
      key: "endpoint",
      label: "Endpoint",
      visibleWhen: { key: "region", equals: "" },
    };
    mount({ fields: [region, inEurope] });

    await expect.element(button("Region: Not set")).toBeVisible();
    await expect.element(textbox("Endpoint")).not.toBeInTheDocument();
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

    await expect.poll(() => host.saved).toEqual([["url", "https://new.test"]]);
    // The host publishes what it stored, and later a change made elsewhere.
    host.render({ values: { mode: "key", url: "https://new.test" } });
    host.render({ values: { mode: "key", url: "https://elsewhere.test" } });
    await expect.element(textbox("Base URL")).toHaveValue("https://elsewhere.test");
  });

  it("sends a secret to the secret store and nowhere else", async () => {
    const host = mount({ values: { mode: "key" }, secretStatus: { token: false } });
    await expect.element(page.getByText("Not set", { exact: true })).toBeVisible();
    await expect.element(button("Clear Token")).toBeDisabled();

    await page.getByLabelText("Token", { exact: true }).fill("sk-secret");
    await button("Save Token").click();

    await expect.poll(() => host.secrets).toEqual([["token", "sk-secret"]]);
    await expect.element(page.getByLabelText("Token", { exact: true })).toHaveValue("");
    expect(host.saved).toEqual([]);
  });

  it("clears a stored secret", async () => {
    const host = mount({ values: { mode: "key" }, secretStatus: { token: true } });
    await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();

    await button("Clear Token").click();

    await expect.poll(() => host.secrets).toEqual([["token", null]]);
    expect(host.saved).toEqual([]);
  });

  it("keeps the typed secret and says why when the host refuses it", async () => {
    const host = mount({ values: { mode: "key" } });
    host.refuseSecrets("Secret store is read-only");

    await page.getByLabelText("Token", { exact: true }).fill("sk-secret");
    await button("Save Token").click();

    await expect.element(page.getByRole("alert")).toHaveTextContent("Secret store is read-only");
    await expect.element(page.getByLabelText("Token", { exact: true })).toHaveValue("sk-secret");
  });
});

const managed = { mode: "managed" };
const custom = { mode: "custom", path: "/old" };
function connected(initial: Record<string, unknown> = {}) {
  const host = hostWith(initial);
  const settings = settingsFor({
    fields: [
      ...FIELDS,
      {
        type: "directory",
        label: "Folder",
        key: "dir",
        visibleWhen: { key: "share", equals: false },
      },
      {
        type: "text",
        key: "work",
        label: "Work only",
        visibleWhen: { key: "dir", equals: { mode: "custom", path: "/new" } },
      },
      {
        type: "text",
        key: "extra",
        label: "Managed only",
        visibleWhen: { key: "dir", equals: managed },
      },
    ],
    managedDirPath: "/managed",
  });
  function Connected({ writer }: { writer: ProviderSettingsWriter }) {
    const { data } = useQuery<MutableDaemonConfig>({ queryKey: host.key, queryFn: skipToken });
    const form = useSettingsForm(
      writer,
      settings,
      data?.providers?.["claude-work"]?.instanceSettings,
    );
    return <ProviderSettingsForm form={form} />;
  }
  const tree = () => (
    <QueryClientProvider client={host.queryClient}>
      <Connected writer={host.writer()} />
    </QueryClientProvider>
  );
  const render = renderInHost(tree());
  let index = 0;
  return {
    ...host,
    reconnect: () => render(tree()),
    async answer(error?: string) {
      await expect.poll(() => host.answers.length).toBe(index + 1);
      host.answers[index++]?.(error);
    },
  };
}

describe("config-backed settings", () => {
  it("keeps a Custom save and its refusal across conditional visibility changes", async () => {
    const host = connected({ dir: custom });
    await textbox("Folder").fill("/new");
    await button("Save Folder").click();
    host.queryClient.setQueryData(host.key, host.config({ dir: custom, share: true }));
    await expect.element(textbox("Folder")).not.toBeInTheDocument();
    host.queryClient.setQueryData(host.key, host.config({ dir: custom }));
    await expect.element(textbox("Folder")).toHaveValue("/new");
    await expect.element(button("Save Folder")).toBeDisabled();
    await host.answer("path refused");
    await expect.element(page.getByRole("alert")).toHaveTextContent("path refused");
    await expect.element(button("Save Folder")).toBeEnabled();
  });
  it.each(["Folder", "Base URL"])(
    "follows remote changes to %s after undo during a refused save",
    async (label) => {
      const host = connected({ dir: custom, url: "/old", mode: "key" });
      await textbox(label).fill("/new");
      await button("Save " + label).click();
      await textbox(label).fill("/old");
      await host.answer("refused");
      await expect.element(page.getByRole("alert")).toHaveTextContent("refused");
      host.queryClient.setQueryData(
        host.key,
        host.config({ dir: { mode: "custom", path: "/remote" }, url: "/remote", mode: "key" }),
      );
      await expect.element(textbox(label)).toHaveValue("/remote");
    },
  );
  it("saves a Custom path only on Save and keeps refused input", async () => {
    const host = connected();
    await button("Custom").click();
    const save = button("Save Folder");
    await expect.element(save).toBeDisabled();
    await textbox("Folder").fill(" /new ");
    await expect.element(textbox("Work only")).toBeVisible();
    expect(host.sent).toEqual([]);
    await save.click();
    await host.answer("invalid path");
    await expect.element(page.getByRole("alert")).toHaveTextContent("invalid path");
    await expect.element(textbox("Folder")).toHaveValue(" /new ");
    await save.click();
    await host.answer();
    await expect.element(textbox("Folder")).toHaveValue("/new");
    await expect.element(textbox("Work only")).toBeVisible();
    await expect.element(save).toBeDisabled();
  });
  it("queues the final Managed after a pending reset and Custom preview", async () => {
    const host = connected({ dir: custom });
    await button("Managed").click();
    await expect.element(textbox("Managed only")).toBeVisible();
    await button("Default").click();
    await button("Custom").click();
    await expect.element(textbox("Managed only")).not.toBeInTheDocument();
    await button("Managed").click();
    await host.answer();
    await host.answer("superseded");
    await host.answer();
    await expect.poll(() => host.sent).toEqual([{ dir: managed }, {}, { dir: managed }]);
    await expect.element(page.getByText("/managed")).toBeVisible();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  });
  it("follows a remote reset after Managed is accepted", async () => {
    const host = connected();
    await button("Managed").click();
    await host.answer();
    await expect.poll(() => host.queryClient.isMutating()).toBe(0);
    host.queryClient.setQueryData(host.key, host.config({}));
    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
  });
  it("reports a refused reset on the restored Custom row", async () => {
    const host = connected({ dir: custom });
    await button("Default").click();
    await host.answer("reset refused");
    await expect.element(textbox("Folder")).toHaveValue("/old");
    await expect.element(page.getByRole("alert")).toHaveTextContent("reset refused");
  });
  it("restores Managed when the reset fails", async () => {
    const host = connected();
    await button("Managed").click();
    await button("Default").click();
    await host.answer();
    await host.answer("refused");
    await expect.element(page.getByRole("alert")).toHaveTextContent("refused");
    await expect.element(page.getByText("/managed")).toBeVisible();
  });
  it("can preview without writing and drops edits on reconnect", async () => {
    const host = connected();
    await button("Custom").click();
    await textbox("Folder").fill("/draft");
    await button("Default").click();
    expect(host.sent).toEqual([]);
    await button("Managed").click();
    host.reconnect();
    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    await act(async () => {
      await host.answer("old connection");
    });
    await expect.poll(() => host.queryClient.isMutating()).toBe(0);
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  });
  it.each(["Folder", "Base URL"])("preserves a retyped %s during save", async (label) => {
    const host = connected({ dir: custom, url: "/old", mode: "key" });
    await textbox(label).fill("/new");
    await button("Save " + label).click();
    await textbox(label).fill("/old");
    await host.answer();
    await expect.poll(() => host.queryClient.isMutating()).toBe(0);
    await expect.element(textbox(label)).toHaveValue("/old");
    await expect.element(button("Save " + label)).toBeEnabled();
  });
  it("reflects select, toggle and text saves without a provider refresh", async () => {
    const host = connected();
    await button("Sign-in: Account").click();
    await page.getByText("API key", { exact: true }).click();
    await host.answer();
    await textbox("Base URL").fill("https://example.test");
    await button("Save Base URL").click();
    await host.answer();
    const toggle = page.getByRole("switch", { name: "Share skills" });
    await toggle.click();
    await host.answer();
    await expect.element(toggle).toBeChecked();
    await expect.element(button("Save Base URL")).toBeDisabled();
  });
});
