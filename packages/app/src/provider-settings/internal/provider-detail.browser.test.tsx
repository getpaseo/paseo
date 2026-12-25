import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { View } from "react-native";
import { expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { useSessionStore } from "@/stores/session-store";
import type { ProviderEntry } from "./provider-config";
import { ProviderDetail, type ProviderDetailState } from "./provider-detail";
import {
  ProviderHeaderActions,
  ProviderHeaderRename,
  ProviderHeaderStatus,
} from "./provider-header";
import { ProviderStatusLine } from "./provider-status-line";
import { renderInHost } from "./render-in-host";

const config = MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: false } });
const stay = () => {};
const toast: ToastApi = { copied: stay, show: () => stay, error: stay };

function connectHost(queryClient: QueryClient, serverId: string, providerInstances = true) {
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null);
  onTestFinished(() => store.clearSession(serverId));
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: serverId,
    version: null,
    features: { providerInstances },
  });
  queryClient.setQueryData(daemonConfigQueryKey(serverId), config);
}

const installedState: ProviderDetailState["installation"] = {
  state: {
    status: "ready",
    installation: { inspection: { status: "installed", version: "1.0.0" }, canUpdate: false },
  },
  updates: { status: "hidden" },
  action: undefined,
  refresh: stay,
  refreshing: false,
};

function found(entry: ProviderEntry): ProviderDetailState {
  return {
    provider: entry.provider,
    label: entry.provider,
    presence: { kind: "found", entry },
    canRemove: () => false,
    removing: false,
    remove: stay,
    toggling: false,
    setEnabled: stay,
    installation: installedState,
    checking: false,
    checkAgain: stay,
    renaming: false,
    startRenaming: stay,
    stopRenaming: stay,
  };
}

function settingsFields(fields: ProviderConfigField[]) {
  return { fields, values: {}, secretStatus: {} };
}

function account(
  provider: string,
  fields: ProviderConfigField[] = [{ type: "secret", key: "token", label: "Token" }],
): ProviderDetailState {
  return found({
    provider,
    status: "ready",
    enabled: true,
    instanceSettings: settingsFields(fields),
  });
}

/** The page's sections, top to bottom, by test ID. */
const SECTIONS = [
  "provider-settings-form",
  "provider-sign-in-command",
  "provider-installation",
  "provider-advanced",
  "provider-custom-models",
  "provider-model-list",
];

function shownSections(): string[] {
  const selector = SECTIONS.map((id) => `[data-testid="${id}"]`).join(",");
  return [...document.querySelectorAll<HTMLElement>(selector)].map(
    (element) => element.dataset.testid ?? "",
  );
}

const signInCommand = "claude auth login";
const url: ProviderConfigField[] = [{ type: "text", key: "url", label: "Base URL" }];

it.each([
  {
    kind: "a built-in provider",
    entry: {
      provider: "claude",
      status: "ready",
      enabled: true,
      instanceSettings: settingsFields(url),
      signInCommand,
    },
    configured: { enabled: true },
    sections: SECTIONS,
  },
  {
    kind: "a duplicate",
    entry: {
      provider: "claude-work",
      extends: "claude",
      status: "ready",
      enabled: true,
      instanceSettings: settingsFields(url),
      signInCommand,
    },
    configured: { extends: "claude" },
    sections: SECTIONS,
  },
  {
    kind: "a provider from the registry",
    entry: { provider: "goose", status: "ready", enabled: true },
    configured: { extends: "acp" },
    sections: [
      "provider-installation",
      "provider-advanced",
      "provider-custom-models",
      "provider-model-list",
    ],
  },
] as const)("orders the sections of $kind", async ({ entry, configured, sections }) => {
  const queryClient = new QueryClient();
  connectHost(queryClient, "host");
  queryClient.setQueryData(daemonConfigQueryKey("host"), {
    ...config,
    providers: { [entry.provider]: configured },
  });
  renderInHost(
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <ProviderDetail serverId="host" detail={found(entry)} />
      </ToastApiProvider>
    </QueryClientProvider>,
  );

  await expect.poll(shownSections).toEqual(sections);
});

it.each([
  { status: { kind: "available" }, line: "Available", errorTone: false },
  { status: { kind: "checking" }, line: "Checking...", errorTone: false },
  { status: { kind: "removing" }, line: "Removing...", errorTone: false },
  { status: { kind: "notInstalled" }, line: "Not installed", errorTone: false },
  { status: { kind: "disabled" }, line: "Disabled", errorTone: false },
  {
    status: { kind: "secretRequired", field: "OAuth token" },
    line: "Needs OAuth token",
    errorTone: false,
  },
  {
    status: { kind: "unavailable", error: "spawn ENOENT" },
    line: "Claude isn't available",
    errorTone: true,
  },
] as const)("says $line on the status line", async ({ status, line, errorTone }) => {
  renderInHost(
    <ToastApiProvider api={toast}>
      <ProviderStatusLine label="Claude" status={status} refresh={null} />
    </ToastApiProvider>,
  );

  await expect.element(page.getByTestId("provider-status")).toHaveTextContent(line);
  expect(page.getByTestId("settings-row-error-dot").elements()).toHaveLength(errorTone ? 1 : 0);
});

/** Claude with a required secret that is not set. */
function tokenless(status: ProviderEntry["status"]): ProviderEntry {
  const fields = [{ type: "secret", key: "token", label: "Token", required: true }] as const;
  return {
    provider: "claude",
    status,
    enabled: true,
    instanceSettings: settingsFields([...fields]),
  };
}

it.each([
  { when: "the host started a check", status: "loading", instances: true, line: "Checking..." },
  { when: "a secret is unset", status: "error", instances: true, line: "Needs Token" },
  { when: "the host cannot save it", status: "error", instances: false, line: "isn't available" },
] as const)("says $line when $when", async ({ status, instances, line }) => {
  const queryClient = new QueryClient();
  connectHost(queryClient, "host", instances);
  const entry = tokenless(status);
  renderInHost(
    <ToastApiProvider api={toast}>
      <ProviderHeaderStatus serverId="host" detail={found(entry)} entry={entry} />
    </ToastApiProvider>,
  );

  await expect.element(page.getByTestId("provider-status")).toHaveTextContent(line);
});

const rejectedKey = {
  kind: "unavailable",
  error: "claude exited with code 1\nAPI Error: 401 invalid x-api-key",
} as const;

it("opens the host's whole error from the status line", async () => {
  renderInHost(
    <ToastApiProvider api={toast}>
      <ProviderStatusLine label="Claude" status={rejectedKey} refresh={null} />
    </ToastApiProvider>,
  );

  await page.getByRole("button", { name: "Claude isn't available" }).click();

  const error = page.getByTestId("provider-error");
  await expect
    .element(error)
    .toHaveTextContent(/claude exited with code 1.*API Error: 401 invalid x-api-key/);
});

it("drops a typed secret when the same detail moves to another account", async () => {
  const queryClient = new QueryClient();
  connectHost(queryClient, "laptop");
  connectHost(queryClient, "server");
  const detail = (serverId: string, provider: string) => (
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <ProviderDetail serverId={serverId} detail={account(provider)} />
      </ToastApiProvider>
    </QueryClientProvider>
  );
  const rerender = renderInHost(detail("laptop", "work"));
  const token = page.getByRole("textbox", { name: "Token", exact: true });

  await token.fill("sk-for-work");
  rerender(detail("laptop", "client"));
  await expect.element(token).toHaveValue("");

  await token.fill("sk-for-laptop");
  rerender(detail("server", "client"));
  await expect.element(token).toHaveValue("");
});

it("follows accepted config for the selected account without a catalog refresh", async () => {
  const client = new QueryClient();
  connectHost(client, "host");
  const detail = account("work", [{ type: "text", key: "url", label: "Base URL" }]);
  renderInHost(
    <QueryClientProvider client={client}>
      <ToastApiProvider api={toast}>
        <ProviderDetail serverId="host" detail={detail} />
      </ToastApiProvider>
    </QueryClientProvider>,
  );
  const input = page.getByRole("textbox", { name: "Base URL" });
  await expect.element(input).toHaveValue("");
  client.setQueryData(daemonConfigQueryKey("host"), {
    ...config,
    providers: { work: { instanceSettings: { url: "https://work.example" } } },
  });
  await expect.element(input).toHaveValue("https://work.example");
});

const HEADER_ROW = { flexDirection: "row", gap: 16 } as const;

/** A header's name controls, with the rename state its frame holds. */
function RenamableHeader({ entry }: { entry: ProviderEntry }) {
  const [renaming, setRenaming] = useState(false);
  const detail = useMemo<ProviderDetailState>(
    () => ({
      ...found(entry),
      label: entry.label ?? entry.provider,
      renaming,
      startRenaming: () => setRenaming(true),
      stopRenaming: () => setRenaming(false),
    }),
    [entry, renaming],
  );
  return (
    <View style={HEADER_ROW}>
      <ProviderHeaderRename serverId="host" detail={detail} entry={entry} />
      <ProviderHeaderActions
        serverId="host"
        detail={detail}
        entry={entry}
        frame="page"
        onOpenProvider={stay}
      />
    </View>
  );
}

const work: ProviderEntry = {
  provider: "claude-work",
  extends: "claude",
  label: "Claude Work",
  status: "ready",
  enabled: true,
};

function renderHeader(entry: ProviderEntry) {
  const queryClient = new QueryClient();
  connectHost(queryClient, "host");
  queryClient.setQueryData(daemonConfigQueryKey("host"), {
    ...config,
    providers: {
      "claude-work": { extends: "claude", label: "Claude Work", description: "Client work" },
    },
  });
  renderInHost(
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <RenamableHeader entry={entry} />
      </ToastApiProvider>
    </QueryClientProvider>,
  );
}

const nameField = () => page.getByRole("textbox", { name: "Name", exact: true });
const descriptionField = () =>
  page.getByRole("textbox", { name: "Description for agents", exact: true });
const save = () => page.getByTestId("provider-rename-save");

it("opens the rename sheet on what the host holds, and saves only a named change", async () => {
  renderHeader(work);

  await page.getByRole("button", { name: "Rename Claude Work" }).click();

  await expect.element(nameField()).toHaveValue("Claude Work");
  await expect.element(descriptionField()).toHaveValue("Client work");
  await expect.element(descriptionField()).toHaveAttribute("placeholder", "Optional");
  await expect.element(save()).toBeDisabled();
  await descriptionField().fill("");
  await expect.element(save()).toBeEnabled();
  await nameField().fill("   ");
  await expect.element(save()).toBeDisabled();
});

it("keeps the rename sheet and what was typed when the host cannot be reached", async () => {
  renderHeader(work);
  await page.getByRole("button", { name: "Rename Claude Work" }).click();
  await nameField().fill("Client account");

  await save().click();

  await expect.element(page.getByText("Host is not connected")).toBeVisible();
  await expect.element(nameField()).toHaveValue("Client account");
});

it("gives a built-in provider no pencil and no Rename", async () => {
  renderHeader({ provider: "claude", label: "Claude", status: "ready", enabled: true });

  await page.getByRole("button", { name: "Claude actions" }).click();

  await expect.element(page.getByRole("menuitem", { name: "Diagnostic report" })).toBeVisible();
  expect(page.getByRole("menuitem", { name: "Rename" }).elements()).toHaveLength(0);
  expect(page.getByRole("button", { name: "Rename Claude" }).elements()).toHaveLength(0);
});
