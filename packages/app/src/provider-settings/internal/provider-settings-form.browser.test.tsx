import { QueryClientProvider, skipToken, useQuery } from "@tanstack/react-query";
import type { MutableDaemonConfig } from "@getpaseo/protocol/messages";
import type {
  ProviderConfigField,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import { getStringAsync } from "expo-clipboard";
import { describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import type { ProviderSettingsWriter, SettingValue } from "./instance-settings";
import { ProviderSettingsForm } from "./provider-settings-form";
import { recordingToast, renderInHost } from "./render-in-host";
import { hostWith } from "./settings-host";
import { useShownSettings } from "./use-shown-settings";

const FIELDS: ProviderConfigField[] = [
  { type: "directory", key: "dir", label: "Config folder" },
  {
    type: "toggle",
    key: "share",
    label: "Share skills",
    default: false,
    visibleWhen: { key: "dir", equals: { mode: "managed" } },
  },
  {
    type: "select",
    key: "mode",
    label: "Credential source",
    default: "account",
    options: [
      { value: "account", label: "CLI login", description: "Use your subscription" },
      { value: "key", label: "API key" },
    ],
  },
  { type: "secret", key: "token", label: "API key", visibleWhen: { key: "mode", equals: ["key"] } },
  { type: "text", key: "url", label: "Base URL" },
];

function settingsFor(
  change: Partial<ProviderInstanceSettingsSnapshot>,
): ProviderInstanceSettingsSnapshot {
  return { fields: FIELDS, values: {}, secretStatus: {}, ...change };
}

function recordingWriter() {
  const saved: Record<string, SettingValue | undefined>[] = [];
  const secrets: Record<string, string | null>[] = [];
  const order: string[] = [];
  let secretRefusal: string | null = null;
  let valueRefusal: string | null = null;
  const writer: ProviderSettingsWriter = {
    saveValues: async (updates) => {
      order.push("config");
      if (valueRefusal) throw new Error(valueRefusal);
      saved.push(updates);
    },
    saveSecrets: async (updates) => {
      order.push("secrets");
      if (secretRefusal) throw new Error(secretRefusal);
      secrets.push(updates);
    },
    isSaving: () => false,
  };
  return {
    writer,
    saved,
    secrets,
    order,
    refuseSecrets: (message: string | null) => {
      secretRefusal = message;
    },
    refuseValues: (message: string | null) => {
      valueRefusal = message;
    },
  };
}

function dirtyRecorder() {
  const history: boolean[] = [];
  const onDirtyChange = (dirty: boolean) => {
    history.push(dirty);
  };
  return { history, onDirtyChange };
}

function mount(initial: Partial<ProviderInstanceSettingsSnapshot> = {}) {
  const recording = recordingWriter();
  const dirty = dirtyRecorder();
  const form = (change: Partial<ProviderInstanceSettingsSnapshot>) => {
    const settings = settingsFor(change);
    return (
      <ProviderSettingsForm
        settings={settings}
        values={settings.values}
        writer={recording.writer}
        onDirtyChange={dirty.onDirtyChange}
      />
    );
  };
  const rerender = renderInHost(form(initial));
  return {
    ...recording,
    dirtyHistory: dirty.history,
    isDirty: () => dirty.history.at(-1) ?? false,
    render: (change: Partial<ProviderInstanceSettingsSnapshot>) => rerender(form(change)),
  };
}

const textbox = (name: string) => page.getByRole("textbox", { name, exact: true });
const button = (name: string) => page.getByRole("button", { name, exact: true });
const secretInput = (name: string) => page.getByLabelText(name, { exact: true });
const saveButton = () => page.getByTestId("provider-settings-save-button");
const STORED = "••••••••";

async function choose(trigger: string, option: string) {
  await button(trigger).click();
  await page.getByText(option, { exact: true }).last().click();
}

describe("ProviderSettingsForm (explicit Save)", () => {
  it("holds Config folder, Share skills, and Credential source locally until Save is clicked", async () => {
    const host = mount();
    await expect.element(saveButton()).toBeDisabled();
    expect(host.isDirty()).toBe(false);

    await button("Managed").click();
    await page.getByRole("switch", { name: "Share skills" }).click();
    await choose("Credential source: CLI login", "API key");

    // Nothing written to live config or secrets while browsing/editing.
    expect(host.saved).toEqual([]);
    expect(host.secrets).toEqual([]);
    expect(host.isDirty()).toBe(true);
    await expect.element(saveButton()).toBeEnabled();
    await expect.element(secretInput("API key")).toBeVisible();
  });

  it("removes per-field Save buttons inside the Settings card", async () => {
    mount({ values: { dir: { mode: "custom", path: "/old" }, mode: "key" } });

    await expect.element(button("Save Config folder")).not.toBeInTheDocument();
    await expect.element(button("Save Base URL")).not.toBeInTheDocument();
    await expect.element(button("Save API key")).not.toBeInTheDocument();
    await expect.element(saveButton()).toBeVisible();
    await expect.element(saveButton()).toBeDisabled();
  });

  it("writes secrets BEFORE patching config when switching to API key + pasting a key", async () => {
    const host = mount({ values: { mode: "account" }, secretStatus: { token: false } });

    await choose("Credential source: CLI login", "API key");
    await secretInput("API key").fill("sk-first");
    await textbox("Base URL").fill("https://gateway.test");
    await saveButton().click();

    await expect.poll(() => host.order).toEqual(["secrets", "config"]);
    expect(host.secrets).toEqual([{ token: "sk-first" }]);
    expect(host.saved).toEqual([{ mode: "key", url: "https://gateway.test" }]);
    host.render({
      values: { mode: "key", url: "https://gateway.test" },
      secretStatus: { token: true },
    });
    await expect.element(secretInput("API key")).toHaveValue("");
    await expect.element(secretInput("API key")).toHaveAttribute("placeholder", STORED);
    await expect.element(saveButton()).toBeDisabled();
  });

  it("clears a stored secret only after Save, and Undo restores clean state", async () => {
    const host = mount({ values: { mode: "key" }, secretStatus: { token: true } });
    await expect.element(secretInput("API key")).toHaveAttribute("placeholder", STORED);

    await button("Clear API key").click();
    expect(host.secrets).toEqual([]);
    expect(host.isDirty()).toBe(true);
    await expect.element(page.getByText("Will clear on Save")).toBeVisible();
    await expect.element(saveButton()).toBeEnabled();

    await button("Undo clear API key").click();
    expect(host.isDirty()).toBe(false);
    await expect.element(saveButton()).toBeDisabled();
    await expect.element(secretInput("API key")).toHaveAttribute("placeholder", STORED);

    await button("Clear API key").click();
    await saveButton().click();
    await expect.poll(() => host.secrets).toEqual([{ token: null }]);
    expect(host.saved).toEqual([]);
  });

  it("keeps the full draft and does not patch config when writing secrets fails", async () => {
    const host = mount({ values: { mode: "account" }, secretStatus: { token: false } });
    host.refuseSecrets("Secret store is read-only");

    await choose("Credential source: CLI login", "API key");
    await secretInput("API key").fill("sk-secret");
    await saveButton().click();

    await expect.element(page.getByRole("alert")).toHaveTextContent("Secret store is read-only");
    expect(host.order).toEqual(["secrets"]);
    expect(host.saved).toEqual([]);
    expect(host.isDirty()).toBe(true);
    await expect.element(secretInput("API key")).toHaveValue("sk-secret");
    await expect.element(saveButton()).toBeEnabled();
  });

  it("keeps unsaved config edits when secrets succeed and config patch fails, so retry sends config only", async () => {
    const host = mount({ values: { mode: "account" }, secretStatus: { token: false } });
    host.refuseValues("Config is read-only");

    await choose("Credential source: CLI login", "API key");
    await secretInput("API key").fill("sk-secret");
    await saveButton().click();

    await expect.element(page.getByRole("alert")).toHaveTextContent("Config is read-only");
    expect(host.order).toEqual(["secrets", "config"]);
    expect(host.secrets).toEqual([{ token: "sk-secret" }]);
    expect(host.isDirty()).toBe(true);

    // Host reports the secret as saved; retrying only sends config.
    host.refuseValues(null);
    host.render({ values: { mode: "account" }, secretStatus: { token: true } });
    await saveButton().click();

    await expect.poll(() => host.order).toEqual(["secrets", "config", "config"]);
    expect(host.saved).toEqual([{ mode: "key" }]);
  });

  it("disables Save when Custom folder path is empty while keeping dirty state", async () => {
    const host = mount();

    await button("Custom").click();
    expect(host.isDirty()).toBe(true);
    await expect.element(saveButton()).toBeDisabled();

    await textbox("Config folder").fill(" /tmp/custom ");
    await expect.element(saveButton()).toBeEnabled();
    await saveButton().click();

    await expect.poll(() => host.saved).toEqual([{ dir: { mode: "custom", path: "/tmp/custom" } }]);
  });

  it("copies the managed folder path", async () => {
    const host = hostWith({ dir: { mode: "managed" } });
    const settings = settingsFor({ managedDirPath: "/managed" });
    const { api, copied } = recordingToast();

    function Connected() {
      const { data } = useQuery<MutableDaemonConfig>({ queryKey: host.key, queryFn: skipToken });
      const { values } = useShownSettings({
        serverId: "host",
        providerId: "claude-work",
        settings,
      });
      if (!data) return null;
      return <ProviderSettingsForm settings={settings} values={values} writer={host.writer()} />;
    }

    renderInHost(
      <QueryClientProvider client={host.queryClient}>
        <ToastApiProvider api={api}>
          <Connected />
        </ToastApiProvider>
      </QueryClientProvider>,
    );

    await button("Copy Config folder").click();
    await expect.poll(() => copied).toEqual(["Config folder"]);
    expect(await getStringAsync()).toBe("/managed");
  });
});
