import { useSettingValues } from "./use-setting-values";
import { useQuery, QueryClientProvider, skipToken } from "@tanstack/react-query";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import { getStringAsync } from "expo-clipboard";
import { act } from "react";
import { describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import type {
  ProviderConfigField,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import type { ProviderSettingsWriter, SettingValue } from "./instance-settings";
import { ProviderSettingsForm } from "./provider-settings-form";
import { createDeferred } from "@/test-utils/deferred";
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
  let holding = false;
  const held: ReturnType<typeof createDeferred<void>>[] = [];
  const writer: ProviderSettingsWriter = {
    saveValue: async (key, value) => void saved.push([key, value]),
    saveSecret: async (key, value) => {
      if (holding) {
        const answer = createDeferred<void>();
        held.push(answer);
        return answer.promise;
      }
      if (refusal) throw new Error(refusal);
      secrets.push([key, value]);
    },
    isSaving: () => false,
  };
  return {
    writer,
    saved,
    secrets,
    refuseSecrets: (message: string) => {
      refusal = message;
    },
    /** Leaves later secret writes unanswered; the list holds one answer for each, oldest first. */
    holdSecrets: () => {
      holding = true;
      return held;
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
const middle = (element: Element) => rect(element).y + rect(element).height / 2;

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
    await expect.element(secretInput("Token")).toHaveAttribute("placeholder", "Not set");
    await expect.element(textbox("Base URL")).toHaveAttribute("placeholder", "Not set");
    await expect.element(button("Clear Token")).toBeDisabled();

    await secretInput("Token").fill("sk-secret");
    await button("Save Token").click();

    await expect.poll(() => host.secrets).toEqual([["token", "sk-secret"]]);
    await expect.element(secretInput("Token")).toHaveValue("");
    expect(host.saved).toEqual([]);
  });

  it("clears a stored secret", async () => {
    const host = mount({ values: { mode: "key" }, secretStatus: { token: true } });
    await expect.element(secretInput("Token")).toHaveAttribute("placeholder", STORED);

    await button("Clear Token").click();

    await expect.poll(() => host.secrets).toEqual([["token", null]]);
    expect(host.saved).toEqual([]);
  });

  it("keeps a select's field on its line, so choosing moves nothing", async () => {
    const host = mount({ fields: CREDENTIAL_FIELDS });
    const card = () => rect(page.getByTestId("provider-settings-form").element());
    const next = () => rect(page.getByRole("switch", { name: "Share skills" }).element());
    const before = { height: card().height, next: next().y };

    for (const [source, label, field] of [
      ["key", "API key", "Key"],
      ["token", "OAuth token", "Token"],
    ]) {
      host.render({ fields: CREDENTIAL_FIELDS, values: { source } });
      await expect.element(secretInput(field)).toBeVisible();

      const trigger = button(`Credential source: ${label}`).element();
      expect(middle(secretInput(field).element())).toBeCloseTo(middle(trigger), 0);
      expect(card().height).toBe(before.height);
      expect(next().y).toBe(before.next);
    }
  });

  it("keeps the label on the select's line when the field beside it is refused", async () => {
    const host = mount({ fields: CREDENTIAL_FIELDS, values: { source: "key" } });
    host.refuseSecrets("Secret store is read-only");

    await secretInput("Key").fill("sk-secret");
    await button("Save Key").click();
    await expect.element(page.getByRole("alert")).toHaveTextContent("Secret store is read-only");

    const label = page.getByText("Credential source", { exact: true }).element();
    const trigger = button("Credential source: API key").element();
    expect(middle(label)).toBeCloseTo(middle(trigger), 0);
  });

  it("comes back clean when a refused field left its line and returned", async () => {
    const host = mount({ fields: CREDENTIAL_FIELDS, values: { source: "key" } });
    host.refuseSecrets("Secret store is read-only");
    await secretInput("Key").fill("sk-secret");
    await button("Save Key").click();
    await expect.element(page.getByRole("alert")).toHaveTextContent("Secret store is read-only");

    host.render({ fields: CREDENTIAL_FIELDS, values: { source: "cli" } });
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    host.render({ fields: CREDENTIAL_FIELDS, values: { source: "key" } });

    await expect.element(secretInput("Key")).toBeVisible();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  });

  it("drops a refusal that arrives after its field left the line", async () => {
    const host = mount({ fields: CREDENTIAL_FIELDS, values: { source: "key" } });
    const answers = host.holdSecrets();
    await secretInput("Key").fill("sk-secret");
    await button("Save Key").click();
    await expect.poll(() => answers.length).toBe(1);

    host.render({ fields: CREDENTIAL_FIELDS, values: { source: "cli" } });
    host.render({ fields: CREDENTIAL_FIELDS, values: { source: "key" } });
    await act(async () => answers[0]?.reject(new Error("Secret store is read-only")));

    await expect.element(secretInput("Key")).toBeVisible();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the current refusal when an earlier stay's arrives after it", async () => {
    const host = mount({ fields: CREDENTIAL_FIELDS, values: { source: "key" } });
    const answers = host.holdSecrets();
    await secretInput("Key").fill("sk-first");
    await button("Save Key").click();
    await expect.poll(() => answers.length).toBe(1);

    host.render({ fields: CREDENTIAL_FIELDS, values: { source: "cli" } });
    host.render({ fields: CREDENTIAL_FIELDS, values: { source: "key" } });
    await secretInput("Key").fill("sk-second");
    await button("Save Key").click();
    await expect.poll(() => answers.length).toBe(2);
    await act(async () => answers[1]?.reject(new Error("Second refusal")));
    await act(async () => answers[0]?.reject(new Error("First refusal")));

    await expect.element(page.getByRole("alert")).toHaveTextContent("Second refusal");
  });

  it("wraps a refusal that has no place to break inside the card", async () => {
    const host = mount({ fields: CREDENTIAL_FIELDS, values: { source: "key" } });
    const refusal = `Refused by https://secrets.example.test/${"a".repeat(300)}`;
    host.refuseSecrets(refusal);
    await secretInput("Key").fill("sk-secret");
    await button("Save Key").click();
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
    const values = useSettingValues({
      serverId: "host",
      providerId: "claude-work",
      fields: settings.fields,
    });
    if (!data) return null;
    return <ProviderSettingsForm settings={settings} values={values} writer={writer} />;
  }
  const { api, copied } = recordingToast();
  let sheet = 0;
  const tree = () => (
    <QueryClientProvider key={sheet} client={host.queryClient}>
      <ToastApiProvider api={api}>
        <Connected writer={host.writer()} />
      </ToastApiProvider>
    </QueryClientProvider>
  );
  const rerender = renderInHost(tree());
  let index = 0;
  return {
    ...host,
    copied,
    /** Closes the form and opens a new one over the same host, writes under way and all. */
    reopen() {
      sheet += 1;
      rerender(tree());
    },
    publish: (stored: Record<string, unknown>) =>
      host.queryClient.setQueryData(host.key, host.config(stored)),

    async answer(error?: string) {
      await expect.poll(() => host.answers.length).toBe(index + 1);
      host.answers[index++]?.(error);
    },
  };
}

describe("config-backed settings", () => {
  it("clears an invalid stored directory directly with Default", async () => {
    const host = connected({ dir: { mode: "custom", path: "" } });
    await button("Default").click();
    await host.answer();
    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    expect(host.sent).toEqual([{}]);
  });
  it("previews edits to a saved Custom path before Save", async () => {
    const host = connected({ dir: custom });
    await textbox("Folder").fill("/new");
    await expect.element(textbox("Work only")).toBeVisible();
    expect(host.sent).toEqual([]);
  });
  it("saves a Custom path only on Save and keeps refused input", async () => {
    const host = connected();
    await button("Custom").click();
    const save = button("Save Folder");
    await expect.element(save).toBeDisabled();
    await textbox("Folder").fill(" /new ");
    await expect.element(textbox("Work only")).toBeVisible();
    expect(host.sent).toEqual([]);
    await save.click();
    await expect.element(save).toBeDisabled();
    await expect.element(textbox("Folder")).toHaveAttribute("readonly");
    await host.answer("invalid path");
    await expect.element(page.getByRole("alert")).toHaveTextContent("invalid path");
    await expect.element(textbox("Folder")).toHaveValue(" /new ");
    await save.click();
    await host.answer();
    await expect.element(textbox("Folder")).toHaveValue("/new");
    await expect.element(textbox("Work only")).toBeVisible();
    await expect.element(save).toBeDisabled();
  });
  it("shows a picked option and its field before the host answers", async () => {
    const host = connected();
    await choose("Sign-in: Account", "API key");
    await expect.element(button("Sign-in: API key")).toBeVisible();
    await expect.element(textbox("Base URL")).toBeVisible();
    await host.answer();
    await expect.element(button("Sign-in: API key")).toBeVisible();
  });
  it("goes back to the stored option and says why when the host refuses it", async () => {
    const host = connected();
    await choose("Sign-in: Account", "API key");
    await expect.element(button("Sign-in: API key")).toBeVisible();
    await host.answer("config is read-only");
    await expect.element(button("Sign-in: Account")).toBeVisible();
    await expect.element(page.getByRole("alert")).toHaveTextContent("config is read-only");
    await expect.element(textbox("Base URL")).not.toBeInTheDocument();
  });
  it("flips a toggle before the host answers and flips it back when refused", async () => {
    const host = connected();
    const toggle = page.getByRole("switch", { name: "Share skills" });
    await toggle.click();
    await expect.element(toggle).toBeChecked();
    await host.answer("config is read-only");
    await expect.element(toggle).not.toBeChecked();
    await expect.element(page.getByRole("alert")).toHaveTextContent("config is read-only");
  });
  it("shows a pick in the press that made it, before any timer runs", () => {
    connected();
    const toggle = page.getByRole("switch", { name: "Share skills" }).element() as HTMLElement;
    const managedMode = button("Managed").element() as HTMLElement;

    act(() => managedMode.click());
    expect(managedMode.getAttribute("aria-selected")).toBe("true");

    act(() => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });
  it("takes another folder choice while one is pending, showing each at once", async () => {
    const host = connected();
    await button("Managed").click();
    await expect.element(button("Managed")).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByText("/managed")).toBeVisible();
    await button("Default").click();
    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByText("/managed")).not.toBeInTheDocument();
    await host.answer();
    await host.answer();
    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    expect(host.sent).toEqual([{ dir: managed }, {}]);
  });
  it("keeps the last folder choice made while a custom path is saving", async () => {
    const host = connected();
    await button("Custom").click();
    await textbox("Folder").fill("/new");
    await button("Save Folder").click();

    await button("Default").click();
    await host.answer();
    await host.answer();

    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    expect(host.sent).toEqual([{ dir: { mode: "custom", path: "/new" } }, {}]);
  });
  it("keeps the last folder choice made in a form reopened while a custom path saves", async () => {
    const host = connected();
    await button("Custom").click();
    await textbox("Folder").fill("/new");
    await button("Save Folder").click();

    host.reopen();
    await button("Custom").click();
    await button("Default").click();
    await host.answer();
    await host.answer();

    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    expect(host.sent).toEqual([{ dir: { mode: "custom", path: "/new" } }, {}]);
  });
  it("reports only the last folder choice when an earlier one is refused", async () => {
    const host = connected();
    await button("Managed").click();
    await button("Default").click();
    await host.answer("config is read-only");
    await host.answer();

    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  });
  it("previews Custom over Managed without writing, and goes back when refused", async () => {
    const host = connected();
    await button("Managed").click();
    await host.answer();
    const dependent = textbox("Managed only");
    await expect.element(dependent).toBeVisible();
    await button("Custom").click();
    await expect.element(dependent).not.toBeInTheDocument();
    await button("Managed").click();
    await expect.element(dependent).toBeVisible();
    expect(host.sent).toEqual([{ dir: managed }]);
    await button("Default").click();
    await host.answer("refused");
    await expect.element(page.getByRole("alert")).toHaveTextContent("refused");
    await expect.element(page.getByText("/managed")).toBeVisible();
    await button("Custom").click();
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await button("Default").click();
    await host.answer();
    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    expect(host.sent.at(-1)).toEqual({});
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
    await expect.element(button("Save Folder")).toBeDisabled();
    host.publish({ dir: managed });
    await expect.element(page.getByText("/managed")).toBeVisible();
  });
  it("previews Custom without writing", async () => {
    const host = connected();
    await button("Custom").click();
    await textbox("Folder").fill("/draft");
    await button("Default").click();
    await expect.element(button("Default")).toHaveAttribute("aria-selected", "true");
    expect(host.sent).toEqual([]);
  });
  it("copies the managed path", async () => {
    const host = connected({ dir: managed });
    await button("Copy Folder").click();
    await expect.poll(() => host.copied).toEqual(["Folder"]);
    expect(await getStringAsync()).toBe("/managed");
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
