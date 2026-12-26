import type { ProviderConfigField } from "@getpaseo/protocol/provider-config";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useCallback } from "react";
import { expect, it, onTestFinished } from "vitest";
import { page } from "vitest/browser";
import { MutableDaemonConfigSchema } from "@getpaseo/protocol/messages";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { ProviderCommandSheet } from "./provider-command-sheet";
import { ProviderEditSheet, useProviderEdit } from "./provider-edit-sheet";
import type { ProviderEntry } from "./provider-config";
import { ProviderDetail, type ProviderDetailState } from "./provider-detail";
import { ProviderHeaderRename, ProviderHeaderStatus } from "./provider-header";
import { ProviderRenameSheet } from "./provider-rename-sheet";
import { ProviderStatusLine } from "./provider-status-line";
import { renderInHost } from "./render-in-host";
import type { ProviderSettingsWriterDeps } from "./instance-settings";
import { hostWith } from "./settings-host";

const config = MutableDaemonConfigSchema.parse({ mcp: { injectIntoAgents: false } });
const stay = () => {};
const toast: ToastApi = { copied: stay, show: () => stay, error: stay };

function connectSession(serverId: string, providerInstances = true) {
  const store = useSessionStore.getState();
  store.initializeSession(serverId, null);
  onTestFinished(() => store.clearSession(serverId));
  store.updateSessionServerInfo(serverId, {
    serverId,
    hostname: serverId,
    version: null,
    features: { providerInstances },
  });
}

/** A session with the host, and a config that sets nothing. */
function connectHost(queryClient: QueryClient, serverId: string, providerInstances = true) {
  connectSession(serverId, providerInstances);
  queryClient.setQueryData(daemonConfigQueryKey(serverId), config);
}

const installedState: ProviderDetailState["installation"] = {
  beforeAsking: { state: { status: "loading" }, updates: { status: "hidden" } },
  state: {
    status: "ready",
    installation: { inspection: { status: "installed", version: "1.0.0" }, canUpdate: false },
  },
  updates: { status: "hidden" },
  action: undefined,
  refresh: async () => {},
};

function found(entry: ProviderEntry): ProviderDetailState {
  return {
    provider: entry.provider,
    label: entry.provider,
    presence: { kind: "found", entry },
    canRemove: () => false,
    removing: false,
    remove: stay,
    enabled: entry.enabled,
    toggling: false,
    setEnabled: stay,
    installation: installedState,
    checking: false,
    checkAgain: stay,
    renameSheet: { visible: false, opening: 0 },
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
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <ProviderHeaderStatus serverId="host" detail={found(entry)} entry={entry} />
      </ToastApiProvider>
    </QueryClientProvider>,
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

const work: ProviderEntry = {
  provider: "claude-work",
  extends: "claude",
  label: "Claude Work",
  status: "ready",
  enabled: true,
};
const workDetail: ProviderDetailState = { ...found(work), label: "Claude Work" };
const workConfig = {
  ...config,
  providers: {
    "claude-work": { extends: "claude", label: "Claude Work", description: "Client work" },
  },
};

/** The rename sheet, open, on a host that cannot be reached to write. */
function renderRenameSheet() {
  const queryClient = new QueryClient();
  connectHost(queryClient, "host");
  queryClient.setQueryData(daemonConfigQueryKey("host"), workConfig);
  renderInHost(
    <QueryClientProvider client={queryClient}>
      <ProviderRenameSheet serverId="host" entry={work} visible opening={1} onClose={stay} />
    </QueryClientProvider>,
  );
}

const nameField = () => page.getByRole("textbox", { name: "Name", exact: true });
const descriptionField = () =>
  page.getByRole("textbox", { name: "Description for agents", exact: true });
const save = () => page.getByTestId("provider-rename-save");

it("opens the rename sheet on what the host holds, and saves only a named change", async () => {
  renderRenameSheet();

  await expect.element(nameField()).toHaveValue("Claude Work");
  await expect.element(descriptionField()).toHaveValue("Client work");
  await expect.element(descriptionField()).toHaveAttribute("placeholder", "Optional");
  await expect.element(save()).toBeDisabled();
  await descriptionField().fill("");
  await expect.element(save()).toBeEnabled();
  await nameField().fill("   ");
  await expect.element(save()).toBeDisabled();
});

it("keeps the rename sheet and what was typed until the name changes", async () => {
  renderRenameSheet();
  await nameField().fill("Client account");

  await save().click();

  await expect.element(page.getByText("Host is not connected")).toBeVisible();
  await expect.element(nameField()).toHaveValue("Client account");
  await nameField().fill("Client accounts");

  await expect.element(page.getByText("Host is not connected")).not.toBeInTheDocument();
});

const myAgentConfig = {
  ...config,
  providers: {
    "my-agent": { extends: "acp", label: "My agent", command: ["my-agent", "--acp"] },
  },
};

/** The Edit command sheet, open, on a host that cannot be reached to write. */
function renderCommandSheet() {
  const queryClient = new QueryClient();
  connectHost(queryClient, "host");
  queryClient.setQueryData(daemonConfigQueryKey("host"), myAgentConfig);
  const sheet = (visible: boolean) => (
    <QueryClientProvider client={queryClient}>
      <ProviderCommandSheet
        serverId="host"
        providerId="my-agent"
        visible={visible}
        opening={1}
        onClose={stay}
      />
    </QueryClientProvider>
  );
  const rerender = renderInHost(sheet(true));
  return { close: () => rerender(sheet(false)) };
}

const commandField = () => page.getByRole("textbox", { name: "Launch command", exact: true });
const saveCommand = () => page.getByTestId("provider-command-save");

it("keeps the typed command when the host cannot be reached, until it changes", async () => {
  renderCommandSheet();
  await commandField().fill("my-agent --acp --verbose");

  await saveCommand().click();

  await expect.element(page.getByText("Host is not connected")).toBeVisible();
  await expect.element(commandField()).toHaveValue("my-agent --acp --verbose");
  await commandField().fill("my-agent --acp --quiet");
  await expect.element(page.getByText("Host is not connected")).not.toBeInTheDocument();
});

it("keeps the typed command while the sheet closes", async () => {
  const sheet = renderCommandSheet();
  await commandField().fill("my-agent --acp --verbose");
  const field = commandField().element() as HTMLTextAreaElement;

  sheet.close();

  expect(field.isConnected).toBe(true);
  expect(field.value).toBe("my-agent --acp --verbose");
});

/** An edit sheet whose write lands and whose owner leaves it on screen, as while it closes. */
function SavedSheet({ onClose }: { onClose: () => void }) {
  const edit = useProviderEdit({ open: () => ({}), write: () => Promise.resolve(), onClose });
  const { save: write } = edit;
  const submit = useCallback(() => write(null), [write]);
  return (
    <ProviderEditSheet
      edit={edit}
      title="Edit"
      testID="provider-edit"
      visible
      canSave
      onSave={submit}
    >
      {null}
    </ProviderEditSheet>
  );
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve));

it("keeps Save and Cancel as they were once the write lands, while the sheet closes", async () => {
  const queryClient = new QueryClient();
  const closed = Promise.withResolvers<void>();
  renderInHost(
    <QueryClientProvider client={queryClient}>
      <SavedSheet onClose={closed.resolve} />
    </QueryClientProvider>,
  );

  // act holds React's renders until the save has landed and its news has gone out, then commits.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  onTestFinished(() => void Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false }));
  await act(async () => {
    await page.getByTestId("provider-edit-save").click();
    await closed.promise;
    // The query client tells its observers in a task of its own.
    await nextTask();
  });

  await expect.element(page.getByTestId("provider-edit-save")).toBeDisabled();
  await expect.element(page.getByTestId("provider-edit-cancel")).toBeDisabled();
});

it("offers the pencil once the host's config says what a rename would replace", async () => {
  const queryClient = new QueryClient();
  connectHost(queryClient, "host");
  queryClient.removeQueries({ queryKey: daemonConfigQueryKey("host") });
  renderInHost(
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <ProviderHeaderRename serverId="host" detail={workDetail} entry={work} />
        <ProviderHeaderStatus serverId="host" detail={workDetail} entry={work} />
      </ToastApiProvider>
    </QueryClientProvider>,
  );
  const pencil = page.getByRole("button", { name: "Rename Claude Work" });
  await expect.element(page.getByTestId("provider-status")).toBeVisible();
  expect(pencil.elements()).toHaveLength(0);

  queryClient.setQueryData(daemonConfigQueryKey("host"), workConfig);

  await expect.element(pencil).toBeVisible();
});

function claudeAccount({ removing }: { removing: boolean }): ProviderDetailState {
  return { ...account("claude", []), removing };
}

/** Claude's detail with these variables, on a host that cannot be reached to write. */
function renderVariables(env: Record<string, string> | undefined, { removing = false } = {}) {
  const queryClient = new QueryClient();
  connectHost(queryClient, "host");
  queryClient.setQueryData(daemonConfigQueryKey("host"), {
    ...config,
    providers: env ? { claude: { env } } : {},
  });
  renderInHost(
    <QueryClientProvider client={queryClient}>
      <ToastApiProvider api={toast}>
        <ProviderDetail serverId="host" detail={claudeAccount({ removing })} />
      </ToastApiProvider>
    </QueryClientProvider>,
  );
}

const advanced = () => page.getByTestId("provider-advanced");
const addVariable = () => page.getByRole("button", { name: "Add variable", exact: true });
const variableName = () => page.getByRole("textbox", { name: "Name", exact: true });
const variableValue = () => page.getByRole("textbox", { name: "Value", exact: true });
const saveVariable = () => page.getByTestId("provider-variable-save");

it("shows Advanced open for a provider with no config entry", async () => {
  renderVariables(undefined);

  await expect.element(advanced()).toHaveTextContent(/Launch command.*Default/);
  await expect.element(advanced()).toHaveTextContent("Environment variables");
  await expect.element(addVariable()).toBeVisible();
});

it("lists each variable's name and value", async () => {
  renderVariables({ HTTPS_PROXY: "http://proxy.example.test:8080", QUIET: "" });

  await expect
    .element(advanced())
    .toHaveTextContent(/HTTPS_PROXY.*http:\/\/proxy\.example\.test:8080.*QUIET.*Empty/);
});

it("saves a variable only once it has a name no other variable has", async () => {
  renderVariables({ REGION: "eu" });
  await addVariable().click();
  await expect.element(saveVariable()).toBeDisabled();

  await variableName().fill("   ");
  await expect.element(saveVariable()).toBeDisabled();
  await variableName().fill("REGION");
  await expect.element(page.getByText("A variable with this name already exists")).toBeVisible();
  await expect.element(saveVariable()).toBeDisabled();
  await variableName().fill("ZONE");
  await expect.element(saveVariable()).toBeEnabled();
});

it("says why a name with = in it cannot be saved", async () => {
  renderVariables(undefined);
  await addVariable().click();

  await variableName().fill("BASE_URL=https://proxy.example.test");

  await expect.element(page.getByText("A name can't contain =")).toBeVisible();
  await expect.element(saveVariable()).toBeDisabled();
});

it("changes no variable while the provider is being removed", async () => {
  renderVariables({ REGION: "eu" }, { removing: true });

  await expect.element(addVariable()).toBeDisabled();
  await expect
    .element(page.getByTestId("provider-variable-row-REGION").getByRole("button"))
    .toBeDisabled();
});

it("keeps the variable sheet and what was typed until it changes", async () => {
  renderVariables(undefined);
  await addVariable().click();
  await variableName().fill("REGION");
  await variableValue().fill("eu");

  await saveVariable().click();

  await expect.element(page.getByText("Host is not connected")).toBeVisible();
  await expect.element(variableName()).toHaveValue("REGION");
  await expect.element(variableValue()).toHaveValue("eu");
  await variableValue().fill("us");

  await expect.element(page.getByText("Host is not connected")).not.toBeInTheDocument();
});

const credentialFields: ProviderConfigField[] = [
  {
    type: "select",
    key: "credentialSource",
    label: "Credential source",
    default: "cli_login",
    options: [
      { value: "cli_login", label: "CLI login" },
      { value: "api_key", label: "API key" },
    ],
  },
  {
    type: "secret",
    key: "apiKey",
    label: "API key",
    required: true,
    visibleWhen: { key: "credentialSource", equals: "api_key" },
  },
];

/** The host does not inspect a provider that is missing a required key. */
function awaitingKey(entry: ProviderEntry): ProviderDetailState {
  return { ...found(entry), installation: { ...installedState, state: { status: "unsupported" } } };
}

type PageClient = NonNullable<ProviderSettingsWriterDeps["client"]>;

/** The part of the runtime store the page reads: the host's client. */
function storeWith(client: PageClient): HostRuntimeStore {
  const runtime: { client: PageClient } = { client };
  return {
    subscribe: () => () => {},
    getSnapshot: () => runtime,
  } as unknown as HostRuntimeStore;
}

function headerFor(detail: ProviderDetailState, entry: ProviderEntry) {
  return <ProviderHeaderStatus serverId="host" detail={detail} entry={entry} />;
}

/**
 * Claude Work as its host last published it, on a host that answers no write. The host reports a
 * provider that needs a key as failing, and nothing about its installation.
 */
function renderClaudeWork({ source, keyStored }: { source: string; keyStored: boolean }) {
  const host = hostWith({ credentialSource: source });
  host.holdSecretReplies();
  connectSession("host");
  const hostNeedsKey = source === "api_key" && !keyStored;
  const entry: ProviderEntry = {
    provider: "claude-work",
    extends: "claude",
    status: hostNeedsKey ? "error" : "ready",
    enabled: true,
    fetchedAt: "2026-01-01T00:00:00.000Z",
    instanceSettings: {
      fields: credentialFields,
      values: { credentialSource: source },
      secretStatus: { apiKey: keyStored },
    },
  };
  const detail = hostNeedsKey ? awaitingKey(entry) : found(entry);
  const header = headerFor(detail, entry);
  const store = storeWith(host.client);
  renderInHost(
    <HostRuntimeStoreProvider store={store}>
      <QueryClientProvider client={host.queryClient}>
        <ToastApiProvider api={toast}>
          {header}
          <ProviderDetail serverId="host" detail={detail} />
        </ToastApiProvider>
      </QueryClientProvider>
    </HostRuntimeStoreProvider>,
  );
}

async function chooseSource(from: string, to: string) {
  await page.getByRole("button", { name: `Credential source: ${from}` }).click();
  await page.getByText(to, { exact: true }).last().click();
}

const WITHOUT_A_KEY = ["provider-settings-form", "provider-advanced", "provider-custom-models"];
const RUNNING = [
  "provider-settings-form",
  "provider-installation",
  "provider-advanced",
  "provider-custom-models",
  "provider-model-list",
];
/** Installation holds its place; the models wait for the provider to run again. */
const AWAITING_HOST = [
  "provider-settings-form",
  "provider-installation",
  "provider-advanced",
  "provider-custom-models",
];

const statusLine = () => page.getByTestId("provider-status");
const modelList = () => page.getByTestId("provider-model-list");
const saveSettings = () => page.getByTestId("provider-settings-save-button");

it("keeps running sections and daemon config untouched while browsing options before Save", async () => {
  renderClaudeWork({ source: "cli_login", keyStored: false });
  await expect.poll(shownSections).toEqual(RUNNING);
  await expect.element(modelList()).toHaveTextContent("Checked");
  await expect.element(statusLine()).not.toHaveTextContent("Checked");

  await chooseSource("CLI login", "API key");

  await expect.poll(shownSections).toEqual(RUNNING);
  await expect.element(saveSettings()).toBeEnabled();
  await expect.element(page.getByLabelText("API key", { exact: true })).toBeVisible();
});

it("drops what needs a key only once a change to a source without one is saved", async () => {
  renderClaudeWork({ source: "cli_login", keyStored: false });
  await expect.poll(shownSections).toEqual(RUNNING);

  await chooseSource("CLI login", "API key");
  await saveSettings().click();

  await expect.poll(shownSections).toEqual(WITHOUT_A_KEY);
  await expect.element(statusLine()).toHaveTextContent("Checked");
  await expect.element(modelList()).not.toBeInTheDocument();
});

it("holds Installation's place once switching to a source that needs no key is saved", async () => {
  renderClaudeWork({ source: "api_key", keyStored: false });
  await expect.poll(shownSections).toEqual(WITHOUT_A_KEY);

  await chooseSource("API key", "CLI login");
  await expect.poll(shownSections).toEqual(WITHOUT_A_KEY);
  await saveSettings().click();

  await expect.poll(shownSections).toEqual(AWAITING_HOST);
  await expect.element(page.getByTestId("provider-installation")).toHaveTextContent("Checking");
});

it("holds Installation's place while the first key is being saved", async () => {
  renderClaudeWork({ source: "api_key", keyStored: false });
  await expect.poll(shownSections).toEqual(WITHOUT_A_KEY);

  await page.getByLabelText("API key", { exact: true }).fill("sk-test");
  await saveSettings().click();

  await expect.poll(shownSections).toEqual(AWAITING_HOST);
});

it("drops what needs a key only once clearing a saved key is saved", async () => {
  renderClaudeWork({ source: "api_key", keyStored: true });
  await expect.poll(shownSections).toEqual(RUNNING);

  await page.getByRole("button", { name: "Clear API key" }).click();
  await expect.poll(shownSections).toEqual(RUNNING);
  await saveSettings().click();

  await expect.poll(shownSections).toEqual(WITHOUT_A_KEY);
});
