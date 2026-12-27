import { useCallback } from "react";
import { useQuery, QueryClientProvider, skipToken } from "@tanstack/react-query";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { getStringAsync } from "expo-clipboard";
import { describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import type {
  ProviderConfigField,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import {
  readSettingValues,
  type ProviderSettingsWriter,
  type SecretUpdate,
  type SettingWrite,
} from "./instance-settings";
import { ProviderSettingsForm } from "./provider-settings-form";
import { recordingToast, renderInHost } from "./render-in-host";
import { hostWith } from "./settings-host";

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

const OPT_IN_SETTINGS: ProviderInstanceSettingsSnapshot = {
  fields: [
    {
      type: "toggle",
      key: "autoRefreshUsage",
      label: "Refresh usage automatically",
      description: "Runs agy usage every 15 minutes.",
      default: false,
    },
  ],
  values: {},
  secretStatus: {},
};

function settingsFor(
  change: Partial<ProviderInstanceSettingsSnapshot>,
): ProviderInstanceSettingsSnapshot {
  return { fields: FIELDS, values: {}, secretStatus: {}, ...change };
}

/** A writer that records what it is asked to write. */
function recordingWriter() {
  const saved: (readonly SettingWrite[])[] = [];
  const secrets: (readonly SecretUpdate[])[] = [];
  const order: ("secrets" | "values")[] = [];
  let refusal: string | null = null;
  const writer: ProviderSettingsWriter = {
    saveValues: async (updates) => {
      order.push("values");
      saved.push(updates);
    },
    saveSecrets: async (updates) => {
      order.push("secrets");
      if (refusal) throw new Error(refusal);
      secrets.push(updates);
    },
  };
  return {
    writer,
    saved,
    secrets,
    order,
    refuseSecrets: (message: string) => {
      refusal = message;
    },
  };
}

function mount(initial: Partial<ProviderInstanceSettingsSnapshot> = {}) {
  const recording = recordingWriter();
  const form = (change: Partial<ProviderInstanceSettingsSnapshot>) => {
    const settings = settingsFor(change);
    return (
      <ProviderSettingsForm
        settings={settings}
        values={settings.values}
        writer={recording.writer}
      />
    );
  };
  const rerender = renderInHost(form(initial));
  return {
    ...recording,
    render: (change: Partial<ProviderInstanceSettingsSnapshot>) => rerender(form(change)),
  };
}

const textbox = (name: string) => page.getByRole("textbox", { name, exact: true });
const button = (name: string) => page.getByRole("button", { name, exact: true });
const saveButton = () => page.getByTestId("provider-settings-save");
const secretInput = (name: string) => page.getByLabelText(name, { exact: true });
const STORED = "••••••••";

async function choose(trigger: string, option: string) {
  await button(trigger).click();
  await page.getByText(option, { exact: true }).last().click();
}

/** A select whose values each bring a secret, followed by a setting that is always there. */
const CREDENTIAL_FIELDS: ProviderConfigField[] = [
  {
    type: "select",
    key: "source",
    label: "Credential source",
    default: "cli",
    options: [
      { value: "cli", label: "CLI login" },
      { value: "key", label: "API key" },
      { value: "token", label: "OAuth token" },
    ],
  },
  { type: "secret", key: "key", label: "Key", visibleWhen: { key: "source", equals: "key" } },
  { type: "secret", key: "oauth", label: "Token", visibleWhen: { key: "source", equals: "token" } },
  { type: "toggle", key: "share", label: "Share skills", default: false },
];

const rect = (element: Element) => element.getBoundingClientRect();

describe("ProviderSettingsForm", () => {
  it("stages select, toggle, and text edits and commits them only on Save", async () => {
    const host = mount();
    await expect.element(page.getByText("Use your subscription")).toBeVisible();
    await expect.element(saveButton()).toBeDisabled();

    await choose("Sign-in: Account", "API key");
    await page.getByRole("switch", { name: "Share skills" }).click();
    await textbox("Base URL").fill("https://new.test");

    expect(host.saved).toEqual([]);
    await expect.element(saveButton()).toBeEnabled();

    await saveButton().click();

    await expect
      .poll(() => host.saved)
      .toEqual([
        [
          { key: "mode", value: "key" },
          { key: "url", value: "https://new.test" },
          { key: "share", value: true },
        ],
      ]);
    await expect.element(saveButton()).toBeDisabled();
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
    await expect.element(saveButton()).toBeDisabled();

    await textbox("Base URL").fill("https://new.test");
    await saveButton().click();

    await expect.poll(() => host.saved).toEqual([[{ key: "url", value: "https://new.test" }]]);
    // The host publishes what it stored, and later a change made elsewhere.
    host.render({ values: { mode: "key", url: "https://new.test" } });
    host.render({ values: { mode: "key", url: "https://elsewhere.test" } });
    await expect.element(textbox("Base URL")).toHaveValue("https://elsewhere.test");
  });

  it("sends secrets before config on Save and clears the input afterwards", async () => {
    const host = mount({ secretStatus: { token: false } });
    await choose("Sign-in: Account", "API key");
    await expect.element(secretInput("Token")).toHaveAttribute("placeholder", "Not set");
    await expect.element(textbox("Base URL")).toHaveAttribute("placeholder", "Not set");
    await expect.element(button("Clear Token")).toBeDisabled();

    await secretInput("Token").fill("sk-secret");
    await saveButton().click();

    await expect.poll(() => host.secrets).toEqual([[{ key: "token", value: "sk-secret" }]]);
    await expect.poll(() => host.saved).toEqual([[{ key: "mode", value: "key" }]]);
    expect(host.order).toEqual(["secrets", "values"]);
    await expect.element(secretInput("Token")).toHaveValue("");
    await expect.element(secretInput("Token")).toHaveAttribute("placeholder", STORED);
  });

  it("stages clearing a stored secret with Undo and commits null on Save", async () => {
    const host = mount({ values: { mode: "key" }, secretStatus: { token: true } });
    await expect.element(secretInput("Token")).toHaveAttribute("placeholder", STORED);
    await expect.element(saveButton()).toBeDisabled();

    await button("Clear Token").click();
    expect(host.secrets).toEqual([]);
    await expect.element(button("Undo clearing Token")).toBeVisible();
    await expect.element(secretInput("Token")).toHaveAttribute("placeholder", "Not set");
    await expect.element(saveButton()).toBeEnabled();

    await button("Undo clearing Token").click();
    await expect.element(secretInput("Token")).toHaveAttribute("placeholder", STORED);
    await expect.element(saveButton()).toBeDisabled();

    await button("Clear Token").click();
    await saveButton().click();

    await expect.poll(() => host.secrets).toEqual([[{ key: "token", value: null }]]);
    expect(host.saved).toEqual([]);
  });

  it("puts the secret a choice asks for between that choice and the settings after it", async () => {
    const host = mount({ fields: CREDENTIAL_FIELDS });
    const order = () =>
      page
        .getByTestId("provider-settings-form")
        .element()
        .querySelectorAll("[aria-label]:is(button, input, [role=button], [role=switch])");
    const names = () => Array.from(order(), (control) => control.getAttribute("aria-label"));
    await expect.poll(names).toEqual(["Credential source: CLI login", "Share skills"]);

    for (const [source, label, field] of [
      ["key", "API key", "Key"],
      ["token", "OAuth token", "Token"],
    ]) {
      host.render({ fields: CREDENTIAL_FIELDS, values: { source } });
      await expect
        .poll(names)
        .toEqual([`Credential source: ${label}`, field, `Clear ${field}`, "Share skills"]);
    }
  });

  it("wraps a refusal that has no place to break within the width of the card", async () => {
    const host = mount({ fields: CREDENTIAL_FIELDS, values: { source: "key" } });
    const refusal = `Refused by https://secrets.example.test/${"a".repeat(300)}`;
    host.refuseSecrets(refusal);
    await secretInput("Key").fill("sk-secret");
    await saveButton().click();
    const alert = page.getByRole("alert");
    await expect.element(alert).toHaveTextContent(refusal);

    const card = page.getByTestId("provider-settings-form").element();
    expect(rect(alert.element()).right).toBeLessThan(rect(card).right);
    // The box can fit while an unbroken word paints past it.
    expect(alert.element().scrollWidth).toBeLessThanOrEqual(alert.element().clientWidth);
  });

  it("keeps the typed secret and says why when the host refuses it", async () => {
    const host = mount({ values: { mode: "key" } });
    host.refuseSecrets("Secret store is read-only");

    await secretInput("Token").fill("sk-secret");
    await saveButton().click();

    await expect.element(page.getByRole("alert")).toHaveTextContent("Secret store is read-only");
    await expect.element(secretInput("Token")).toHaveValue("sk-secret");
    await expect.element(saveButton()).toBeEnabled();
  });
});

const managed = { mode: "managed" };
const custom = { mode: "custom", path: "/old" };
function connected(initial: Record<string, unknown> = {}) {
  const host = hostWith(initial);
  const dirtyHistory: boolean[] = [];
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
    const recordDirty = useCallback((dirty: boolean) => {
      dirtyHistory.push(dirty);
    }, []);
    if (!data) return null;
    const values = readSettingValues(settings.fields, data, "claude-work");
    return (
      <ProviderSettingsForm
        settings={settings}
        values={values}
        writer={writer}
        onDirtyChange={recordDirty}
      />
    );
  }
  const { api, copied } = recordingToast();
  const tree = () => (
    <QueryClientProvider client={host.queryClient}>
      <ToastApiProvider api={api}>
        <Connected writer={host.writer()} />
      </ToastApiProvider>
    </QueryClientProvider>
  );
  renderInHost(tree());
  let index = 0;
  return {
    ...host,
    copied,
    dirtyHistory,
    publish: (stored: Record<string, unknown>) =>
      host.queryClient.setQueryData(host.key, host.config(stored)),
    async answer(error?: string) {
      await expect.poll(() => host.answers.length).toBe(index + 1);
      host.answers[index++]?.(error);
    },
  };
}

describe("config-backed settings", () => {
  it("clears an invalid stored directory with Default and Save", async () => {
    const host = connected({ dir: { mode: "custom", path: "" } });
    await expect.element(saveButton()).toBeDisabled();
    await button("Default").click();
    await expect.element(saveButton()).toBeEnabled();
    await saveButton().click();
    await host.answer();
    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    await expect.element(saveButton()).toBeDisabled();
    expect(host.sent).toEqual([{}]);
  });

  it("previews edits to a saved Custom path before Save", async () => {
    const host = connected({ dir: custom });
    await textbox("Folder").fill("/new");
    await expect.element(textbox("Work only")).toBeVisible();
    expect(host.sent).toEqual([]);
  });

  it("saves a Custom path only on Save, keeps refused input, and normalizes trimmed text", async () => {
    const host = connected();
    await button("Custom").click();
    await expect.element(saveButton()).toBeDisabled();
    await textbox("Folder").fill(" /new ");
    await expect.element(textbox("Work only")).toBeVisible();
    expect(host.sent).toEqual([]);

    await saveButton().click();
    await expect.element(saveButton()).toBeDisabled();
    await expect.element(textbox("Folder")).toHaveAttribute("readonly");
    await host.answer("invalid path");

    await expect.element(page.getByRole("alert")).toHaveTextContent("invalid path");
    await expect.element(textbox("Folder")).toHaveValue(" /new ");
    await expect.element(saveButton()).toBeEnabled();

    await saveButton().click();
    await host.answer();
    await expect.element(textbox("Folder")).toHaveValue("/new");
    await expect.element(textbox("Work only")).toBeVisible();
    await expect.element(saveButton()).toBeDisabled();
  });

  it("keeps isDirty armed while Save is in flight and disarms only after the host accepts", async () => {
    const host = connected();
    await choose("Sign-in: Account", "API key");
    expect(host.dirtyHistory.at(-1)).toBe(true);
    await saveButton().click();
    await expect.poll(() => host.answers.length).toBe(1);
    expect(host.dirtyHistory.at(-1)).toBe(true);
    host.answers[0]?.("config is read-only");
    await expect.element(page.getByRole("alert")).toHaveTextContent("config is read-only");
    expect(host.dirtyHistory.at(-1)).toBe(true);
    await saveButton().click();
    await expect.poll(() => host.answers.length).toBe(2);
    expect(host.dirtyHistory.at(-1)).toBe(true);
    host.answers[1]?.();
    await expect.poll(() => host.dirtyHistory.at(-1)).toBe(false);
    await expect.element(saveButton()).toBeDisabled();
  });

  it("follows external changes until the user edits Custom", async () => {
    const host = connected({ dir: managed });
    host.publish({ dir: custom });
    await expect.element(textbox("Folder")).toHaveValue("/old");
    await textbox("Folder").fill("/mine");
    host.publish({ dir: managed, mode: "key" });
    await expect.element(textbox("Base URL")).toBeVisible();
    await expect.element(textbox("Folder")).toHaveValue("/mine");
    await expect.element(textbox("Managed only")).not.toBeInTheDocument();
  });

  it("returns to idle once another client saves the draft", async () => {
    const host = connected();
    await button("Custom").click();
    await textbox("Folder").fill("/mine");
    host.publish({ dir: { mode: "custom", path: "/mine" } });
    await expect.element(saveButton()).toBeDisabled();
    host.publish({ dir: managed });
    await expect.element(page.getByText("/managed")).toBeVisible();
  });

  it("previews Custom without writing", async () => {
    const host = connected();
    await button("Custom").click();
    await textbox("Folder").fill("/draft");
    await button("Default").click();
    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    await expect.element(saveButton()).toBeDisabled();
    expect(host.sent).toEqual([]);
  });

  it("copies the managed path", async () => {
    const host = connected({ dir: managed });
    await button("Copy Folder").click();
    await expect.poll(() => host.copied).toEqual(["Folder"]);
    expect(await getStringAsync()).toBe("/managed");
  });

  it("shows a toggle off by its default, with what it does, until the user saves it on", async () => {
    const recording = recordingWriter();
    renderInHost(
      <ProviderSettingsForm
        settings={OPT_IN_SETTINGS}
        values={OPT_IN_SETTINGS.values}
        writer={recording.writer}
      />,
    );

    const toggle = page.getByRole("switch", { name: "Refresh usage automatically" });
    await expect.element(page.getByText("Runs agy usage every 15 minutes.")).toBeVisible();
    await expect.element(toggle).not.toBeChecked();
    await toggle.click();
    await saveButton().click();
    await expect.poll(() => recording.saved).toEqual([[{ key: "autoRefreshUsage", value: true }]]);
  });

  it("reflects select, toggle and text saves without a provider refresh", async () => {
    const host = connected();
    await choose("Sign-in: Account", "API key");
    await textbox("Base URL").fill("https://example.test");
    const toggle = page.getByRole("switch", { name: "Share skills" });
    await toggle.click();

    await saveButton().click();
    await host.answer();

    await expect.element(toggle).toBeChecked();
    await expect.element(textbox("Base URL")).toHaveValue("https://example.test");
    await expect.element(saveButton()).toBeDisabled();
  });
});
