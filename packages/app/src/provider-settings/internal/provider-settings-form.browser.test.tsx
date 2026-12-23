import { getStringAsync } from "expo-clipboard";
import { act } from "react";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { providersSnapshotQueryKey } from "@/hooks/use-providers-snapshot";
import { useSessionStore } from "@/stores/session-store";
import { InstanceSheet } from "./instance-sheet";
import { describe, expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import type {
  ProviderConfigField,
  ProviderInstanceSettingsSnapshot,
} from "@getpaseo/protocol/provider-config";
import type { ProviderSettingsWriter, SettingValue } from "./instance-settings";
import { ProviderSettingsForm } from "./provider-settings-form";
import { renderInHost } from "./render-in-host";

function noop() {}
const toast = { copied: noop, show: () => noop, error: noop };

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

function mount(initial: Partial<ProviderInstanceSettingsSnapshot> = {}) {
  const recording = recordingWriter();
  const form = (change: Partial<ProviderInstanceSettingsSnapshot>) => (
    <ToastApiProvider api={toast}>
      <ProviderSettingsForm settings={settingsFor(change)} writer={recording.writer} />
    </ToastApiProvider>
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

describe("ProviderSettingsForm directory settings", () => {
  it("switches directory modes and only saves a trimmed custom path on request", async () => {
    const managedDirPath = "/home/" + "x".repeat(300);
    const settings: Partial<ProviderInstanceSettingsSnapshot> = {
      managedDirPath,
      fields: [
        { type: "directory", label: "Folder", key: "configDir", defaultLabel: "~/default" },
        {
          type: "toggle",
          label: "Share",
          key: "share",
          visibleWhen: { key: "configDir", equals: { mode: "managed" } },
        },
      ],
    };
    const host = mount(settings);
    await expect.element(page.getByText("Uses ~/default")).toBeVisible();
    await page.getByText("Managed", { exact: true }).click();
    expect(host.saved).toEqual([["configDir", { mode: "managed" }]]);
    await expect.element(page.getByText("Share")).toBeVisible();
    host.render({ ...settings, values: { configDir: { mode: "managed" } } });
    await expect.element(page.getByText("Share")).toBeVisible();
    const path = page.getByText(managedDirPath).element();
    expect(path.getBoundingClientRect().height).toBeGreaterThan(24);
    await button("Copy Folder").click();
    expect(await getStringAsync()).toBe(managedDirPath);
    await page.getByText("Custom", { exact: true }).click();
    await expect.element(page.getByText("Share")).not.toBeInTheDocument();
    await textbox("Folder").fill("   ");
    await expect.element(button("Save Folder")).toBeDisabled();
    await textbox("Folder").fill(" /work ");
    expect(host.saved).toHaveLength(1);
    await button("Save Folder").click();
    expect(host.saved.at(-1)).toEqual(["configDir", { mode: "custom", path: "/work" }]);
    host.render({ ...settings, values: { configDir: { mode: "custom", path: "/work" } } });
    await expect.element(button("Save Folder")).toBeDisabled();
    await page.getByText("Default", { exact: true }).click();
    expect(host.saved.at(-1)).toEqual(["configDir", undefined]);
    host.render(settings);
    await expect.element(page.getByText("Share")).not.toBeInTheDocument();
  });
  it("keeps a newer Custom draft when the previous Managed write fails", async () => {
    let rejectWrite!: (error: Error) => void;
    const write = new Promise<void>((_, reject) => {
      rejectWrite = reject;
    });
    const { writer, saved } = recordingWriter();
    const record = writer.saveValue;
    writer.saveValue = async (key, value) => {
      await record(key, value);
      return write;
    };
    const settings = settingsFor({
      fields: [{ type: "directory", label: "Folder", key: "configDir" }],
    });
    renderInHost(
      <ToastApiProvider api={toast}>
        <ProviderSettingsForm settings={settings} writer={writer} />
      </ToastApiProvider>,
    );
    await page.getByText("Managed", { exact: true }).click();
    await page.getByText("Custom", { exact: true }).click();
    await textbox("Folder").fill("/keep");
    expect(saved).toEqual([["configDir", { mode: "managed" }]]);
    await act(async () => {
      rejectWrite(new Error("Managed unavailable"));
      await write.catch(noop);
    });
    await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
    await expect.element(textbox("Folder")).toHaveValue("/keep");
    await textbox("Folder").fill("/keep/editing");
    await expect.element(button("Save Folder")).toBeEnabled();
  });

  it("saves the existing Custom draft through the replacement connection", async () => {
    const first = recordingWriter(),
      second = recordingWriter();
    const settings = settingsFor({
      fields: [{ type: "directory", label: "Folder", key: "configDir" }],
    });
    const form = (writer: ProviderSettingsWriter) => (
      <ToastApiProvider api={toast}>
        <ProviderSettingsForm settings={settings} writer={writer} />
      </ToastApiProvider>
    );
    const render = renderInHost(form(first.writer));
    await page.getByText("Custom", { exact: true }).click();
    await textbox("Folder").fill("/keep");
    render(form(second.writer));
    await button("Save Folder").click();
    expect(second.saved).toEqual([["configDir", { mode: "custom", path: "/keep" }]]);
    expect(first.saved).toEqual([]);
  });
});
describe("InstanceSheet", () => {
  it("updates the full name example when the base changes", async () => {
    const bases = [
      { provider: "a", label: "Alpha" },
      { provider: "b", label: "Beta" },
    ];
    const client = new QueryClient();
    const store = useSessionStore.getState();
    store.initializeSession("test", null);
    onTestFinished(() => store.clearSession("test"));
    store.updateSessionServerInfo("test", {
      serverId: "test",
      hostname: "test",
      version: null,
      features: { providerInstances: true, providersSnapshot: true },
    });
    client.setQueryData(
      daemonConfigQueryKey("test"),
      MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: false } }),
    );
    client.setQueryData(providersSnapshotQueryKey("test", null), { entries: bases });
    renderInHost(
      <QueryClientProvider client={client}>
        <ToastApiProvider api={toast}>
          <InstanceSheet
            serverId="test"
            visible
            initialBaseId="a"
            onClose={noop}
            onCreated={noop}
          />
        </ToastApiProvider>
      </QueryClientProvider>,
    );
    await expect.element(page.getByPlaceholder("e.g. Alpha (Work)")).toBeVisible();
    await page.getByText("Alpha", { exact: true }).click();
    await page.getByText("Beta", { exact: true }).click();
    await expect.element(page.getByPlaceholder("e.g. Beta (Work)")).toBeVisible();
  });
});
