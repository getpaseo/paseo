import { waitForSettledPosition } from "../support/helpers/sheet-layout";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Dialog, Locator } from "@playwright/test";
import {
  npmPluginPackages,
  startNpmRegistry,
} from "../../../../scripts/test-support/npm-registry.mjs";
import overviewCorpus from "../../../protocol/tests/fixtures/plugin-overview.json";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import {
  allowPluginExecution,
  approveClientPluginsInUi,
  cancelPluginExecutionBypassConfirm,
  confirmPluginExecutionBypass,
  declinePluginExecution,
  expectExecutedPluginMarkers,
  expectChangedPluginCodePrompt,
  expectExecutedPluginMarkersContain,
  expectPluginApprovalPrompt,
  expectPluginExecutionBypass,
  getExecutedPluginMarkers,
  openPluginExecutionBypassConfirm,
  pluginApprovalSheet,
  pluginExecutionBypassConfirmModal,
  pluginExecutionBypassSwitch,
  reloadKeepingPersistedState,
  setPluginExecutionBypass,
  withInstalledClientPlugins,
  type ClientProbePluginSpec,
} from "../support/helpers/plugin-execution-approval";
import { chooseFromPhoneMore } from "../support/helpers/phone-sidebar";
import {
  copyPluginExample,
  pluginRequirements,
  withInstalledPreparedPlugins,
} from "../support/helpers/plugin-fixture";
import {
  backToPlugins,
  clearSearch,
  closePluginLogs,
  expectGalleryMenuWithoutSourceInstall,
  expectNoPluginRequiredBadge,
  chooseMenuItem,
  expectMenuItems,
  expectMenuItemsDisabled,
  expectPluginFailed,
  expectPluginHealthy,
  expectPluginOff,
  expectPluginOn,
  expectPluginPageActionPending,
  expectPluginPageOff,
  expectPluginPageOn,
  expectPluginRemoved,
  expectPluginRequiredBadge,
  expectPluginsOff,
  expectPluginsOn,
  expectPluginsRoute,
  expectSourceInstallFailed,
  expectSourceInstallTurnsPluginsOn,
  expectSourceInstalled,
  expectToast,
  expectUpdateAvailable,
  installFromSource,
  openHostPlugins,
  openPluginLogs,
  openPluginPage,
  openPluginPageActions,
  openPluginRowMenu,
  openPlugins,
  openSourceInstall,
  pluginRow,
  pluginRowLook,
  pluginRowMenu,
  reloadPluginFromPage,
  removePluginFromPage,
  searchInstalled,
  selectInstalledTab,
  selectPluginPageAction,
  selectPluginRowAction,
  submitSourceInstall,
  changePluginRequiredFromPage,
  pluginSwitch,
  turnOffPluginsFromMenu,
  turnOnPluginsFromAlert,
  turnOnPluginsFromMenu,
  turnPluginOff,
  turnPluginOn,
  turnPluginPageOff,
  turnPluginPageOn,
  updatePlugin,
} from "../support/helpers/plugin-gallery";
import { answerDialog } from "../support/helpers/dialog";
import { readHost, withHostClientsScenario } from "../support/helpers/plugin-hosts";
import { expectProviderIcon, readIconPaths } from "../support/helpers/plugin-provider-icons";
import {
  editRetainedDraft,
  expectChangedPlugin,
  expectRemovedPlugin,
  expectRetainedDraft,
  expectStoredPluginTitle,
  hideRetainedPreferences,
  showRetainedPreferences,
  withRetainedPlugin,
} from "../support/helpers/plugin-reconnect";
import {
  correctRequirementAndReload,
  expectAppMismatch,
  openRequirementHost,
  rejectDaemonMismatch,
  withRequirementHost,
} from "../support/helpers/plugin-requirements";
import {
  changeMetadataFromAnotherClient,
  discardTitle,
  editTitle,
  expectActionsMenuWithoutSettings,
  expectConflictPreservesDraft,
  expectNamedPluginRow,
  expectSavedTitle,
  expectSettingsFollowPluginSwitch,
  expectSettingsHidden,
  expectSettingsTab,
  expectSettingsUnavailable,
  expectTitleRequired,
  groupByWorkspace,
  hideMetadata,
  openCompactDisplaySettings,
  openDisplaySettings,
  openTabbedSettings,
  openTabbedSettingsLink,
  reloadSavedDisplaySettings,
  replaceTitle,
  returnAndReopenSettings,
  returnToPluginsPage,
  saveTitle,
  selectSettingsTab,
  withSettingsPlugins,
} from "../support/helpers/plugin-settings";
import { verifyPluginTranslations } from "../support/helpers/plugin-translations";
import { openCompactSidebar } from "../support/helpers/usage-sidebar-item";
import { createWsTextFrameDecoder, parseWsJsonFrame } from "../support/helpers/ws-frames";

// ---------------------------------------------------------------------------
// Management & npm registry test fixture
// ---------------------------------------------------------------------------

interface PluginEnvironment {
  client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;
  directory: string;
}

const managementTest = test.extend<
  { pluginEnvironment: PluginEnvironment },
  { npmRegistry: Awaited<ReturnType<typeof startNpmRegistry>> }
>({
  pluginEnvironment: async ({ e2eWorker: _e2eWorker }, provide) => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugins-e2e-"));
    const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
    const previous = await client.getDaemonConfig();
    try {
      await provide({ client, directory });
    } finally {
      try {
        const current = await client.getDaemonConfig();
        const existingIds = new Set(Object.keys(previous.config.plugins ?? {}));
        for (const id of Object.keys(current.config.plugins ?? {})) {
          if (!existingIds.has(id)) await client.removePlugin(id);
        }
      } finally {
        try {
          await client.patchDaemonConfig({
            pluginsEnabled: previous.config.pluginsEnabled ?? false,
          });
        } finally {
          try {
            await client.close();
          } finally {
            await rm(directory, { recursive: true, force: true });
          }
        }
      }
    }
  },
  npmRegistry: [
    async ({ browserName: _browserName }, provide) => {
      const registry = await startNpmRegistry(npmPluginPackages());
      try {
        await provide(registry);
      } finally {
        await registry.close();
      }
    },
    { scope: "worker" },
  ],
  e2eDaemonEnvironment: [
    async ({ npmRegistry }, provide) => {
      await provide(npmRegistry.env);
    },
    { scope: "worker" },
  ],
});

// ---------------------------------------------------------------------------
// Management helpers
// ---------------------------------------------------------------------------

interface ServerInfo {
  status?: unknown;
  features?: Record<string, unknown>;
  permissions?: string[];
}

/** Changes what the host says about itself on its way to the app. */
async function rewriteServerInfo(page: Page, rewrite: (info: ServerInfo) => void): Promise<void> {
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const envelope = parseWsJsonFrame<{
        message?: { type?: unknown; payload?: ServerInfo };
      }>(message);
      if (
        envelope?.message?.type === "status" &&
        envelope.message.payload?.status === "server_info" &&
        envelope.message.payload.features
      ) {
        rewrite(envelope.message.payload);
        browser.send(JSON.stringify(envelope));
        return;
      }
      browser.send(message);
    });
  });
}

async function advertisePluginCapabilities(
  page: Page,
  features: Record<string, boolean | undefined>,
): Promise<void> {
  await rewriteServerInfo(page, (info) => Object.assign(info.features!, features));
}

function observePluginCatalog(page: Page) {
  let responses = 0;
  page.on("websocket", (socket) => {
    const decode = createWsTextFrameDecoder();
    socket.on("framereceived", ({ payload }) => {
      const text = decode(payload);
      if (text === null) return;
      try {
        const envelope = JSON.parse(text) as {
          type?: unknown;
          message?: { type?: unknown };
        };
        const message = envelope.type === "session" ? envelope.message : envelope;
        if (message?.type === "plugin.catalog.get.response") responses += 1;
      } catch {
        return;
      }
    });
  });
  return {
    waitForInitialFetch: async () => {
      await expect.poll(() => responses).toBeGreaterThan(0);
    },
  };
}

function pluginSource(title: string, renderError?: string): string {
  return `import React from "react";
import { Text } from "react-native";
export default function contribute(plugin) {
  function Surface() {
    ${renderError ? `throw new Error(${JSON.stringify(renderError)});` : ""}
    const cleanups = Number(globalThis.sessionStorage?.getItem("paseo-plugin-cleanups") || "0");
    return <Text>${title} cleanup {cleanups}</Text>;
  }
  plugin.addSurface("main", Surface);
  plugin.addSidebarItem({ id: "main", title: ${JSON.stringify(title)}, icon: "Blocks", surface: "main" });
  ${
    renderError
      ? `function HealthySurface() { return <Text>Healthy contribution</Text>; }
  plugin.addSurface("healthy", HealthySurface);
  plugin.addSidebarItem({ id: "healthy", title: "Healthy surface", icon: "Blocks", surface: "healthy" });`
      : ""
  }
  return () => {
    const storage = globalThis.sessionStorage;
    if (storage) {
      const cleanups = Number(storage.getItem("paseo-plugin-cleanups") || "0");
      storage.setItem("paseo-plugin-cleanups", String(cleanups + 1));
    }
  };
}`;
}

async function openCompactPlugins(page: Page): Promise<void> {
  await openCompactSidebar(page);
  await chooseFromPhoneMore(page, "Plugins");
  await expect(page.getByRole("button", { name: /^Installed/ })).toBeVisible();
}

async function openPluginPageFromPlugins(page: Page, name: string): Promise<void> {
  await openPlugins(page);
  await openPluginPage(page, name);
}

async function expectContributionBody(page: Page, expectedBody: string): Promise<void> {
  const body = page.getByText(expectedBody, { exact: true }).filter({ visible: true });
  await expect(body).toHaveCount(1);
  await expect(body).toBeVisible();
}

async function openContribution(page: Page, title: string, expectedBody: string): Promise<void> {
  await page.getByRole("button", { name: title, exact: true }).click();
  await expectContributionBody(page, expectedBody);
}

async function reloadActiveContribution(
  page: Page,
  client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>,
  expectedBody: string,
): Promise<void> {
  await client.reloadPlugin("e2e-plugin");
  await approveClientPluginsInUi(page, ["e2e-plugin"]);
  await expectContributionBody(page, expectedBody);
}

async function expectContributionRemoved(page: Page, title: string): Promise<void> {
  await expect(page.getByRole("button", { name: title, exact: true })).not.toBeVisible();
}

async function expectPluginSourceDocsOpen(page: Page): Promise<void> {
  const requestedPage = page
    .context()
    .waitForEvent(
      "request",
      (request) => request.isNavigationRequest() && request.url().startsWith("https://paseo.sh/"),
    );
  const docsPagePromise = page.context().waitForEvent("page");
  await page.getByRole("link", { name: "Docs", exact: true }).click();
  const request = await requestedPage;
  const docsPage = await docsPagePromise;
  try {
    expect(new URL(request.url()).pathname).toBe("/docs/plugins/reference");
    // The deployed site can redirect while the matching website change is still in this PR.
    await docsPage.waitForURL(
      (url) => url.origin === "https://paseo.sh" && url.hash === "#plugin-sources",
      { waitUntil: "commit" },
    );
  } finally {
    await docsPage.close();
  }
}

function commitAll(repository: string, message: string): void {
  execFileSync("git", ["add", "-A"], { cwd: repository, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", message], { cwd: repository, stdio: "ignore" });
}

/** A new commit on the remote is an update for a plugin installed from that Git repository. */
async function publishGitPluginChange(repository: string, title: string): Promise<void> {
  await writeFile(path.join(repository, "index.client.tsx"), pluginSource(title));
  commitAll(repository, title);
}

async function createGitPluginRepository(root: string): Promise<string> {
  const repository = path.join(root, "repository");
  await mkdir(repository);
  await writeFile(
    path.join(repository, "paseo-plugin.json"),
    JSON.stringify({
      id: "git-e2e-plugin",
      description: "Adds review tools from a Git repository",
      requirements: pluginRequirements,
    }),
  );
  await writeFile(path.join(repository, "index.client.tsx"), pluginSource("Git plugin"));
  execFileSync("git", ["init", "-b", "main"], { cwd: repository, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Paseo Tests"], {
    cwd: repository,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.email", "paseo@example.test"], {
    cwd: repository,
    stdio: "ignore",
  });
  execFileSync("git", ["add", "-A"], { cwd: repository, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repository, stdio: "ignore" });
  return repository;
}

async function createDirectoryPlugin(
  root: string,
  id: string,
  description: string | undefined,
  title: string,
): Promise<string> {
  const directory = await mkdtemp(path.join(root, "plugin-row-"));
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id, description, requirements: pluginRequirements }),
  );
  await writeFile(
    path.join(directory, "index.client.tsx"),
    `import React from "react";
import { Text } from "react-native";
export default function contribute(plugin) {
  function Surface() { return <Text>${title}</Text>; }
  plugin.addSurface("main", Surface);
  plugin.addSidebarItem({ id: "main", title: ${JSON.stringify(title)}, icon: "Blocks", surface: "main" });
  return () => undefined;
}`,
  );
  return directory;
}

/** Build command that holds the plugin lifecycle queue until the test writes the release file. */
const gatedBuildCommand = [
  'const fs = require("node:fs");',
  'fs.writeFileSync(process.argv[1], "started");',
  "const wait = () => {",
  "  if (fs.existsSync(process.argv[2])) return;",
  "  setTimeout(wait, 50);",
  "};",
  "wait();",
].join("\n");

async function createGatedBuildRepository(
  root: string,
  gate: { started: string; release: string },
): Promise<string> {
  const repository = path.join(root, "gated-repository");
  await mkdir(repository);
  await writeFile(
    path.join(repository, "paseo-plugin.json"),
    JSON.stringify({
      id: "gated-build-plugin",
      description: "Holds the plugin lifecycle queue while its build waits",
      requirements: pluginRequirements,
      build: [[process.execPath, "-e", gatedBuildCommand, gate.started, gate.release]],
    }),
  );
  await writeFile(path.join(repository, "index.client.tsx"), pluginSource("Gated build plugin"));
  execFileSync("git", ["init", "-b", "main"], { cwd: repository, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Paseo Tests"], {
    cwd: repository,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.email", "paseo@example.test"], {
    cwd: repository,
    stdio: "ignore",
  });
  execFileSync("git", ["add", "-A"], { cwd: repository, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: repository, stdio: "ignore" });
  return repository;
}

async function installFailedPlugin(
  client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>,
  directory: string,
): Promise<void> {
  await client.installPluginSource({ source: directory });
  await writeFile(path.join(directory, "index.client.tsx"), "export default broken !!!");
  await client.reloadPlugin("failed-preview-plugin");
}

async function openPluginsAtWidth(page: Page, width: number) {
  if (width < 600) await openCompactPlugins(page);
  else await openPlugins(page);
}

/** The row's description and source both appear on the installed row. */
async function expectSourceHierarchy(
  page: Page,
  pluginId: string,
  description: string,
  source: string,
) {
  const row = pluginRow(page, pluginId);
  await expect(row.getByText(description, { exact: true })).toBeVisible();
  await expect(row.getByText(source, { exact: true })).toBeVisible();
}

/** Waits for the reload request and the daemon's answer on the wire, so a scenario can measure it. */
function observePluginReload(page: Page) {
  const requests: number[] = [];
  const responses: number[] = [];
  const isSessionMessage = (payload: string | Buffer, type: string): boolean => {
    const envelope = parseWsJsonFrame<{ type?: unknown; message?: { type?: unknown } }>(payload);
    if (!envelope) return false;
    const message = envelope.type === "session" ? envelope.message : envelope;
    return message?.type === type;
  };
  page.on("websocket", (socket) => {
    // The reload request travels client -> daemon (outbound); the answer comes back inbound.
    socket.on("framesent", ({ payload }) => {
      if (isSessionMessage(payload, "plugin.reload.request")) requests.push(Date.now());
    });
    socket.on("framereceived", ({ payload }) => {
      if (isSessionMessage(payload, "plugin.reload.response")) responses.push(Date.now());
    });
  });
  return {
    waitForRequest: () => expect.poll(() => requests.length, { timeout: 30_000 }).toBe(1),
    waitForResponse: () => expect.poll(() => responses.length, { timeout: 120_000 }).toBe(1),
    requestCount: () => requests.length,
  };
}

/** Starts a gated git install that holds the daemon's plugin lifecycle queue until it is released. */
async function holdPluginLifecycleQueue(
  client: PluginEnvironment["client"],
  root: string,
): Promise<{ release: () => Promise<void>; settle: () => Promise<void> }> {
  const gate = {
    started: path.join(root, "build-started"),
    release: path.join(root, "build-release"),
  };
  const repository = await createGatedBuildRepository(root, gate);
  const install = client.installPluginSource({ source: `git:${pathToFileURL(repository).href}` });
  const installDrained = install.catch(() => undefined);
  const finish = async () => {
    await writeFile(gate.release, "go").catch(() => undefined);
    await installDrained;
  };
  try {
    await Promise.race([
      expect.poll(() => existsSync(gate.started), { timeout: 30_000 }).toBe(true),
      install,
    ]);
  } catch (error) {
    await finish();
    throw error;
  }
  return {
    release: () => writeFile(gate.release, "go"),
    settle: finish,
  };
}

// ---------------------------------------------------------------------------
// Approval & Host UI helpers
// ---------------------------------------------------------------------------

const ALPHA: ClientProbePluginSpec = {
  id: "alpha-probe",
  name: "Alpha Probe",
  sidebarTitle: "Alpha Probe",
  markerKey: "alpha-probe",
};

const BETA: ClientProbePluginSpec = {
  id: "beta-probe",
  name: "Beta Probe",
  sidebarTitle: "Beta Probe",
  markerKey: "beta-probe",
};

const GAMMA: ClientProbePluginSpec = {
  id: "gamma-probe",
  name: "Gamma Probe",
  sidebarTitle: "Gamma Probe",
  markerKey: "gamma-probe",
};

const HOST_UI_PLUGIN_ID = "plugin-host-ui-e2e";
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const HOST_UI_PLUGIN_SOURCE = `import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, Modal, Markdown, ProviderIcon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import React, { useState } from "react";
import { Pressable, Text, View } from "react-native";

function ModalBody({ onSaved }) {
  usePaseo();
  useQueryClient();
  const toast = useToast();

  function save() {
    toast.show("Issue saved", { variant: "success" });
    onSaved();
  }

  return <View>
    <Text>Plugin modal contexts ready</Text>
    <Markdown>{"## Plugin report"}</Markdown>
    <Markdown>{"Checks **passed**. [Documentation](https://paseo.sh/docs/plugins)"}</Markdown>
    <Markdown>{"![Modal preview](" + SCREENSHOT_PATH + ")"}</Markdown>
    <Markdown>{""}</Markdown>
    <Pressable accessibilityRole="button" onPress={save}>
      <Text>Save issue</Text>
    </Pressable>
  </View>;
}

function Surface({ host, theme, playAudio }) {
  const [audioStatus, setAudioStatus] = useState("Audio ready");
  async function play(base64) {
    setAudioStatus("Playing audio");
    try { await playAudio({ base64, mimeType: "audio/wav" }); setAudioStatus("Audio finished"); }
    catch { setAudioStatus("Audio rejected"); }
  }
  const [open, setOpen] = useState(false);
  const [sizingOpen, setSizingOpen] = useState(false);
  const [long, setLong] = useState(false);
  return <View>
    <View testID="plugin-provider-icon-builtin">
      <ProviderIcon provider="codex" size={18} color={theme.colors.foreground} />
    </View>
    <View testID="plugin-provider-icon-plugin">
      <ProviderIcon provider="direct-example" hostId={host.id} size={18} color={theme.colors.foreground} />
    </View>
    <View testID="plugin-provider-icon-fallback">
      <ProviderIcon provider="unknown-provider-e2e" size={18} color={theme.colors.foreground} />
    </View>
    <View testID="plugin-provider-icon-bot-ref">
      <Icon name="Bot" size={18} color={theme.colors.foreground} />
    </View>
    <Text>{audioStatus}</Text>
    <Markdown>{"![Before](" + SCREENSHOT_PATH + ")\\n\\n![After](" + SCREENSHOT_FILE_URL + ")"}</Markdown>
    <Pressable accessibilityRole="button" onPress={() => setSizingOpen(true)}><Text>Open sized modal</Text></Pressable>
    <Modal title="Sized modal" open={sizingOpen} onOpenChange={setSizingOpen}>
      <Modal.Content scrollable={false} desktopSizing="content" contentContainerStyle={{ flexShrink: 1, minHeight: 0, padding: 0, gap: 0 }}>
        <View style={{ flexShrink: 1, minHeight: 0 }}>
          <ScrollView testID="sized-scroll" style={{ flexShrink: 1, minHeight: 0 }} contentContainerStyle={{ padding: 16 }}>
            <Pressable accessibilityRole="button" onPress={() => setLong(!long)}><Text>Toggle length</Text></Pressable>
            <View style={{ height: long ? 1600 : 100 }}><Text>Question content</Text></View>
            <TextInput testID="sized-input" multiline style={{ height: 60, resize: "vertical" }} />
          </ScrollView>
          <View testID="sized-actions" style={{ height: 56 }}><Text>Fixed actions</Text></View>
        </View>
      </Modal.Content>
    </Modal>
    <Pressable accessibilityRole="button" onPress={() => play(AUDIO_BASE64)}><Text>Play plugin audio</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => play("UklGRg==")}><Text>Play invalid audio</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => setOpen(true)}>
      <View style={{ flexDirection: "row" }}>
        <Icon name="Pencil" size={18} />
        <Text>Open plugin modal</Text>
      </View>
    </Pressable>
    <Modal
      title="Edit plugin issue"
      icon={<Icon name="Pencil" size={18} />}
      open={open}
      onOpenChange={setOpen}
    >
      <Modal.Content>
        <ModalBody onSaved={() => setOpen(false)} />
      </Modal.Content>
    </Modal>
  </View>;
}

export default function contribute(plugin) {
  plugin.addSurface("main", (props) => <Surface {...props} playAudio={plugin.playAudio} />);
  plugin.addSidebarItem({
    id: "main",
    title: "Host UI",
    icon: "PanelsTopLeft",
    surface: "main",
  });
  return () => {};
}`;

async function expectLoadedMarkdownImage(scope: Page | Locator, alt: string): Promise<void> {
  const image = scope.getByAltText(alt, { exact: true });
  await expect(image).toBeVisible();
  await expect
    .poll(() =>
      image.evaluate((node) => {
        const img = node as HTMLImageElement;
        return {
          isBlob: img.src.startsWith("blob:"),
          complete: img.complete,
          naturalWidth: img.naturalWidth,
        };
      }),
    )
    .toEqual({ isBlob: true, complete: true, naturalWidth: 1 });
}

async function expectPluginMarkdown(scope: Page | Locator): Promise<void> {
  await expect(scope.getByRole("heading", { name: "Plugin report" })).toBeVisible();
  await expect(scope.getByText("Checks passed.", { exact: false })).toBeVisible();
  await expect(scope.getByRole("link", { name: "Documentation", exact: true })).toHaveAttribute(
    "href",
    "https://paseo.sh/docs/plugins",
  );
  await expectLoadedMarkdownImage(scope, "Modal preview");
  await expect(scope.getByText("Image unavailable")).toHaveCount(0);
}

async function playPluginAudio(page: Page, button: string, result: string) {
  await page.getByRole("button", { name: button, exact: true }).click();
  await expect(page.getByText(result, { exact: true })).toBeVisible();
}

// ---------------------------------------------------------------------------
// Plugin management tests
// ---------------------------------------------------------------------------

managementTest(
  "installs, reloads, recovers, disables, and removes a trusted local plugin",
  async ({ page, pluginEnvironment }) => {
    managementTest.setTimeout(120_000);
    const directory = await mkdtemp(path.join(pluginEnvironment.directory, "local-"));
    const disabledDirectory = await createDirectoryPlugin(
      pluginEnvironment.directory,
      "disabled-preview-plugin-with-a-long-name",
      "Keeps optional previews off until this plugin is enabled",
      "Preview plugin",
    );
    const failedDirectory = await createDirectoryPlugin(
      pluginEnvironment.directory,
      "failed-preview-plugin",
      "Demonstrates a plugin that needs attention",
      "Failed preview plugin",
    );
    const { client } = pluginEnvironment;
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({
        id: "e2e-plugin",
        description: "Exercises the complete local plugin lifecycle",
        requirements: pluginRequirements,
      }),
    );
    await writeFile(path.join(directory, "index.client.tsx"), pluginSource("Plugin v1"));
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installPluginSource({ source: disabledDirectory });
    await client.disablePlugin("disabled-preview-plugin-with-a-long-name");
    await installFailedPlugin(client, failedDirectory);

    await test.step("toggles plugins on/off, installs local source, searches, and views logs", async () => {
      const catalog = observePluginCatalog(page);
      await gotoAppShell(page);
      await approveClientPluginsInUi(page, ["failed-preview-plugin"]);
      await openPlugins(page);
      await catalog.waitForInitialFetch();
      await expectPluginFailed(page, "failed-preview-plugin");

      await client.patchDaemonConfig({ pluginsEnabled: false });
      await expectPluginsOff(page);
      await turnOnPluginsFromAlert(page);
      await turnOffPluginsFromMenu(page);
      await turnOnPluginsFromMenu(page);

      await openSourceInstall(page);
      await expectPluginSourceDocsOpen(page);
      await submitSourceInstall(page, directory);
      await expectSourceInstalled(page, "e2e-plugin");
      await approveClientPluginsInUi(page, ["e2e-plugin"]);
      await expectPluginOn(page, "e2e-plugin");
      await expectPluginHealthy(page, "e2e-plugin");
      await expect(page.getByText("Exercises the complete local plugin lifecycle")).toBeVisible();
      await expect(
        page.getByText("Keeps optional previews off until this plugin is enabled"),
      ).toBeVisible();
      await expect(page.getByText("Demonstrates a plugin that needs attention")).toBeVisible();
      await expectPluginOff(page, "disabled-preview-plugin-with-a-long-name");
      await expectPluginFailed(page, "failed-preview-plugin");

      await searchInstalled(page, "needs attention");
      await expect(pluginRow(page, "failed-preview-plugin")).toBeVisible();
      await expect(pluginRow(page, "e2e-plugin")).toHaveCount(0);
      await clearSearch(page);
      await expect(pluginRow(page, "e2e-plugin")).toBeVisible();

      await openPluginPage(page, "e2e-plugin");
      await openPluginPageActions(page, "e2e-plugin");
      await page.keyboard.press("Escape");
      await openPluginLogs(page, "e2e-plugin");
      await closePluginLogs(page);
      await openContribution(page, "Plugin v1", "Plugin v1 cleanup 0");
    });

    await test.step("reloads code updates, isolates render errors, and recovers from syntax errors", async () => {
      await openPluginPageFromPlugins(page, "e2e-plugin");
      await reloadPluginFromPage(page, "e2e-plugin");
      await openContribution(page, "Plugin v1", "Plugin v1 cleanup 1");

      await writeFile(path.join(directory, "index.client.tsx"), pluginSource("Plugin v2"));
      await openPluginPageFromPlugins(page, "e2e-plugin");
      await reloadPluginFromPage(page, "e2e-plugin");
      await approveClientPluginsInUi(page, ["e2e-plugin"]);
      await openContribution(page, "Plugin v2", "Plugin v2 cleanup 2");
      await expect(page.getByRole("button", { name: "Plugin v1", exact: true })).not.toBeVisible();

      await writeFile(
        path.join(directory, "index.client.tsx"),
        pluginSource("Broken surface", "render exploded"),
      );
      await openPluginPageFromPlugins(page, "e2e-plugin");
      await reloadPluginFromPage(page, "e2e-plugin");
      await approveClientPluginsInUi(page, ["e2e-plugin"]);
      await openContribution(page, "Broken surface", "Plugin failed: render exploded");
      await openContribution(page, "Healthy surface", "Healthy contribution");
      await openContribution(page, "Broken surface", "Plugin failed: render exploded");

      await writeFile(path.join(directory, "index.client.tsx"), pluginSource("Recovered surface"));
      await reloadActiveContribution(page, client, "Recovered surface cleanup 4");
      await expect(
        page.getByRole("button", { name: "Broken surface", exact: true }),
      ).not.toBeVisible();

      await writeFile(path.join(directory, "index.client.tsx"), "export default broken syntax !!!");
      await openPluginPageFromPlugins(page, "e2e-plugin");
      await selectPluginPageAction(page, "e2e-plugin", "Reload");
      await expectToast(page, "Request failed");
      await backToPlugins(page, "e2e-plugin");
      await expectPluginFailed(page, "e2e-plugin");
      await expectContributionRemoved(page, "Recovered surface");

      await writeFile(path.join(directory, "index.client.tsx"), pluginSource("Plugin v3"));
      await openPluginPageFromPlugins(page, "e2e-plugin");
      await reloadPluginFromPage(page, "e2e-plugin");
      await approveClientPluginsInUi(page, ["e2e-plugin"]);
      await backToPlugins(page, "e2e-plugin");
      await expectPluginHealthy(page, "e2e-plugin");
      await openContribution(page, "Plugin v3", "Plugin v3 cleanup 5");
    });

    await test.step("disables, re-enables, removes, and reinstalls the plugin", async () => {
      await openPlugins(page);
      await turnPluginOff(page, "e2e-plugin");
      await expectContributionRemoved(page, "Plugin v3");

      await openPlugins(page);
      await turnPluginOn(page, "e2e-plugin");
      await openContribution(page, "Plugin v3", "Plugin v3 cleanup 6");

      await openPluginPageFromPlugins(page, "e2e-plugin");
      await removePluginFromPage(page, "e2e-plugin");
      await expectPluginsRoute(page);
      await expectPluginRemoved(page, "e2e-plugin");

      await installFromSource(page, directory, "e2e-plugin");
      await approveClientPluginsInUi(page, ["e2e-plugin"]);
      await expectPluginOn(page, "e2e-plugin");
      await gotoAppShell(page);
      await openContribution(page, "Plugin v3", "Plugin v3 cleanup 7");
    });
  },
);

managementTest(
  "installs a Git source after a failed source remains editable, then updates it",
  async ({ page, pluginEnvironment }) => {
    managementTest.setTimeout(120_000);
    const root = pluginEnvironment.directory;
    const repository = await createGitPluginRepository(root);
    const longDirectory = await createDirectoryPlugin(
      pluginEnvironment.directory,
      "compact-plugin-with-a-realistically-long-name",
      "Shows how a realistically long plugin description wraps on a compact screen",
      "Compact long plugin",
    );
    const disabledDirectory = await createDirectoryPlugin(
      pluginEnvironment.directory,
      "compact-disabled-plugin",
      "Remains installed and ready to enable later",
      "Compact disabled plugin",
    );
    const missingSource = path.join(root, "missing-plugin");
    const { client } = pluginEnvironment;

    await page.setViewportSize({ width: 390, height: 844 });
    await client.installPluginSource({ source: longDirectory });
    await client.installPluginSource({ source: disabledDirectory });
    await client.disablePlugin("compact-disabled-plugin");
    await gotoAppShell(page);
    await openCompactPlugins(page);
    await client.patchDaemonConfig({ pluginsEnabled: false });
    await expectPluginsOff(page);

    await test.step("failed source keeps input editable and retrying with Git repository installs", async () => {
      await openSourceInstall(page);
      await expectSourceInstallTurnsPluginsOn(page);
      await submitSourceInstall(page, missingSource);
      await expectSourceInstallFailed(
        page,
        missingSource,
        `Plugin directory does not exist: ${missingSource}`,
      );

      await submitSourceInstall(page, pathToFileURL(repository).href);
      await expectSourceInstalled(page, "git-e2e-plugin");
      await approveClientPluginsInUi(page, [
        "compact-plugin-with-a-realistically-long-name",
        "git-e2e-plugin",
      ]);
      await expectPluginsOn(page);
      await expectPluginOn(page, "git-e2e-plugin");
      await expect(
        page.getByText(
          "Shows how a realistically long plugin description wraps on a compact screen",
        ),
      ).toBeVisible();
      await expectPluginOff(page, "compact-disabled-plugin");
    });

    await test.step("updates the Git plugin and surfaces failed updates with Retry", async () => {
      await publishGitPluginChange(repository, "Git plugin v2");
      await page.reload();
      await expectUpdateAvailable(page, "git-e2e-plugin");
      await updatePlugin(page, "git-e2e-plugin");
      await approveClientPluginsInUi(page, ["git-e2e-plugin"]);
      await expectPluginOn(page, "git-e2e-plugin");

      await openPluginPage(page, "git-e2e-plugin");
      await openPluginPageActions(page, "git-e2e-plugin");
      await expect(page.getByRole("menuitem", { name: "Uninstall", exact: true })).toBeInViewport({
        ratio: 1,
      });
      await page.keyboard.press("Escape");

      await publishGitPluginChange(repository, "Git plugin v3");
      await page.reload();
      const update = page.getByRole("button", { name: "Update", exact: true });
      await expect(update).toBeVisible();
      // Remove the advertised commit from the fixture. A file:// remote can still serve an
      // amended-away commit by SHA while its object remains in the repository.
      execFileSync("git", ["commit", "--amend", "-m", "Git plugin v3, amended"], {
        cwd: repository,
        stdio: "ignore",
      });
      execFileSync("git", ["-c", "gc.reflogExpireUnreachable=now", "gc", "--prune=now"], {
        cwd: repository,
        stdio: "ignore",
      });
      await update.click();
      await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
      await expect(page.getByText(/Git command failed/)).toBeVisible();
    });
  },
);

for (const sourceSupport of [undefined, false]) {
  managementTest(
    `keeps installed plugins manageable without source capability (${sourceSupport})`,
    async ({ page, pluginEnvironment }) => {
      const directory = await createDirectoryPlugin(
        pluginEnvironment.directory,
        "legacy-source-plugin",
        undefined,
        "Legacy plugin",
      );
      const { client } = pluginEnvironment;
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installPluginSource({ source: directory });
      await advertisePluginCapabilities(page, {
        pluginSourceInstallation: sourceSupport,
        pluginGitManagement: true,
      });
      await gotoAppShell(page);
      await approveClientPluginsInUi(page, ["legacy-source-plugin"]);
      await openPlugins(page);

      await expect(
        pluginRow(page, "legacy-source-plugin").getByText(directory, { exact: true }),
      ).toBeVisible();
      await expectGalleryMenuWithoutSourceInstall(page);
      await openPluginPage(page, "legacy-source-plugin");
      await reloadPluginFromPage(page, "legacy-source-plugin");
    },
  );
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  managementTest(
    `installs an npm source and manages it at ${viewport.width}px`,
    async ({ page, pluginEnvironment }) => {
      const { client } = pluginEnvironment;
      await page.setViewportSize(viewport);
      await advertisePluginCapabilities(page, { pluginGitManagement: false });
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await gotoAppShell(page);
      await openPluginsAtWidth(page, viewport.width);
      await selectInstalledTab(page);

      await openSourceInstall(page);
      await submitSourceInstall(page, "npm:missing-plugin");
      await expectSourceInstallFailed(page, "npm:missing-plugin", "404");
      await submitSourceInstall(page, "npm:@paseo-fixture/review@^2.0.0");
      await expectSourceInstalled(page, "npm-review");
      await expectPluginOn(page, "npm-review");
      await expectSourceHierarchy(
        page,
        "npm-review",
        "Installed from the npm fixture registry",
        "npm:@paseo-fixture/review · 2.0.0",
      );

      await openPluginPage(page, "npm-review");
      await reloadPluginFromPage(page, "npm-review");
      await removePluginFromPage(page, "npm-review");
      await expectPluginsRoute(page);
      await expectPluginRemoved(page, "npm-review");
    },
  );
}

managementTest(
  "renders installed-plugin descriptions as plain text",
  async ({ page, pluginEnvironment }) => {
    const description = overviewCorpus.map(({ markdown }) => markdown).join("\n\n");
    const directory = await createDirectoryPlugin(
      pluginEnvironment.directory,
      "plain-text-plugin",
      description,
      "Plain text plugin",
    );
    await pluginEnvironment.client.installPluginSource({ source: directory });
    await gotoAppShell(page);
    await openPlugins(page);
    const text = page.getByText(description, { exact: true });
    await expect(text).toBeVisible();
    // This field must remain a text node, with no Markdown links, images, or HTML children.
    expect(await text.evaluate((element) => element.childElementCount)).toBe(0);
  },
);

// The >60s RPC deadline contract is covered with fake timers in
// packages/client/src/daemon-client.test.ts; this E2E test verifies the UI pending/settlement flow
// against a real blocked daemon lifecycle queue without idling 66 wall-clock seconds.
managementTest(
  "keeps Reload pending while the plugin queue is busy",
  async ({ page, pluginEnvironment }) => {
    managementTest.setTimeout(120_000);
    const { client, directory } = pluginEnvironment;
    const pluginDirectory = await createDirectoryPlugin(
      directory,
      "e2e-plugin",
      "Exercises the complete local plugin lifecycle",
      "Plugin v1",
    );

    // Observe before the app loads: its daemon socket comes up with the page.
    const reload = observePluginReload(page);
    await gotoAppShell(page);
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installPluginSource({ source: pluginDirectory });
    await approveClientPluginsInUi(page, ["e2e-plugin"]);
    await openPlugins(page);
    await expectPluginOn(page, "e2e-plugin");
    await openPluginPage(page, "e2e-plugin");

    const queue = await holdPluginLifecycleQueue(client, directory);
    try {
      await selectPluginPageAction(page, "e2e-plugin", "Reload");
      await reload.waitForRequest();
      // Pending: the plugin's controls stay disabled with no premature error toast.
      await expectPluginPageActionPending(page, "e2e-plugin");
      await expect(page.getByTestId("app-toast-message")).toHaveCount(0);

      await queue.release();
      await approveClientPluginsInUi(page, ["gated-build-plugin"]);
      // The daemon's answer only arrives once the plugin really started again.
      await reload.waitForResponse();
      expect(reload.requestCount()).toBe(1);
      await expectToast(page, "Reloaded e2e-plugin");
      await expectPluginPageOn(page, "e2e-plugin");
    } finally {
      await queue.settle();
    }
  },
);

managementTest(
  "toggles Required from the plugin actions menu, shows badges, and degrades cleanly on older hosts",
  async ({ page, pluginEnvironment }) => {
    const { client, directory } = pluginEnvironment;
    const pluginDirectory = await createDirectoryPlugin(
      directory,
      "required-e2e",
      "Required plugin toggle test",
      "Required v1",
    );

    await gotoAppShell(page);
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installPluginSource({ source: pluginDirectory });
    await approveClientPluginsInUi(page, ["required-e2e"]);
    await openPlugins(page);
    await expectPluginOn(page, "required-e2e");
    await expectNoPluginRequiredBadge(page, "required-e2e");

    await openPluginPage(page, "required-e2e");
    await changePluginRequiredFromPage(page, "required-e2e", "Mark required");
    await expectToast(page, "Marked required-e2e as required");
    await expect(
      page.getByText("required", { exact: true }).filter({ visible: true }),
    ).toBeVisible();

    await backToPlugins(page, "required-e2e");
    await expectPluginRequiredBadge(page, "required-e2e");

    await openPluginPage(page, "required-e2e");
    await changePluginRequiredFromPage(page, "required-e2e", "Unmark required");
    await expectToast(page, "required-e2e is no longer required");
    await backToPlugins(page, "required-e2e");
    await expectNoPluginRequiredBadge(page, "required-e2e");

    // Older daemon without pluginRequired hides the menu item cleanly.
    await advertisePluginCapabilities(page, { pluginRequired: false });
    await gotoAppShell(page);
    await openPlugins(page);
    await openPluginPage(page, "required-e2e");
    await openPluginPageActions(page, "required-e2e");
    await expect(page.getByRole("menuitem", { name: /required/ })).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: "Reload", exact: true })).toBeVisible();
  },
);

managementTest(
  "asks before disabling or uninstalling a required plugin",
  async ({ page, pluginEnvironment }) => {
    const { client, directory } = pluginEnvironment;
    const id = "required-e2e";
    const pluginDirectory = await createDirectoryPlugin(
      directory,
      id,
      "Required plugin confirmation test",
      "Required v1",
    );
    const question =
      `Disable ${id}?\n\n${id} is marked as required. Disabling it removes that mark, ` +
      "so new and reopened agents can run without it.";
    const stored = async () => (await client.listPlugins()).find((plugin) => plugin.id === id);
    const disableFromRow = () => selectPluginRowAction(page, id, "Disable");
    const disableFromPage = () => pluginSwitch(page, id, "Disable").click();

    await gotoAppShell(page);
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installPluginSource({ source: pluginDirectory });
    await client.setPluginRequired(id, true);
    await approveClientPluginsInUi(page, [id]);
    await openPlugins(page);
    await expectPluginRequiredBadge(page, id);

    await test.step("cancelling on the list leaves it enabled and required", async () => {
      expect(await answerDialog(page, "dismiss", disableFromRow)).toBe(question);
      await expectPluginOn(page, id);
      await expectPluginRequiredBadge(page, id);
      expect(await stored()).toMatchObject({ enabled: true, required: true });
    });

    await test.step("confirming on the list disables it", async () => {
      await answerDialog(page, "accept", disableFromRow);
      await expectPluginOff(page, id);
      await expectNoPluginRequiredBadge(page, id);
      expect(await stored()).toMatchObject({ enabled: false });
    });

    await test.step("its page asks the same way", async () => {
      await turnPluginOn(page, id);
      await client.setPluginRequired(id, true);
      await expectPluginRequiredBadge(page, id);
      await openPluginPage(page, id);
      expect(await answerDialog(page, "dismiss", disableFromPage)).toBe(question);
      await expectPluginPageOn(page, id);
      expect(await stored()).toMatchObject({ enabled: true, required: true });
      await answerDialog(page, "accept", disableFromPage);
      await expectPluginPageOff(page, id);
      expect(await stored()).toMatchObject({ enabled: false });
    });

    await test.step("a plugin that is not required disables at once", async () => {
      await turnPluginPageOn(page, id);
      const unprompted: string[] = [];
      const record = (dialog: Dialog) => {
        unprompted.push(dialog.message());
        void dialog.dismiss();
      };
      page.on("dialog", record);
      try {
        await turnPluginPageOff(page, id);
        expect(unprompted).toEqual([]);
      } finally {
        page.off("dialog", record);
      }
    });

    await test.step("uninstalling says that it is required", async () => {
      await turnPluginPageOn(page, id);
      await client.setPluginRequired(id, true);
      await expect(
        page.getByText("required", { exact: true }).filter({ visible: true }),
      ).toBeVisible();
      const uninstall = () => selectPluginPageAction(page, id, "Uninstall");
      expect(await answerDialog(page, "dismiss", uninstall)).toBe(
        `Uninstall ${id}?\n\nIts download and settings on this host are deleted.\n\n` +
          `${id} is marked as required. New and reopened agents can run without it.`,
      );
      expect(await stored()).toMatchObject({ enabled: true, required: true });
    });
  },
);

// ---------------------------------------------------------------------------
// The installed row with one host
// ---------------------------------------------------------------------------

const ROW_MENU = ["Logs", "Reload", /^Mark required/, "Block on this device", "Uninstall"] as const;

// The ⋯ is a pointer-sized target in a wide window and a finger-sized one on a phone.
for (const viewport of [
  { width: 1280, height: 900, minTarget: 20 },
  { width: 390, height: 844, minTarget: 44 },
]) {
  managementTest(
    `turns a plugin off and on from its row's menu at ${viewport.width}px`,
    async ({ page, pluginEnvironment }) => {
      const { client, directory } = pluginEnvironment;
      const id = "row-menu-plugin";
      const pluginDirectory = await createDirectoryPlugin(
        directory,
        id,
        "Row menu test plugin",
        "Row menu",
      );
      await page.setViewportSize(viewport);
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installPluginSource({ source: pluginDirectory });
      await gotoAppShell(page);
      await approveClientPluginsInUi(page, [id]);
      await openPluginsAtWidth(page, viewport.width);

      const row = pluginRow(page, id);
      const look = () => pluginRowLook(page, id, { name: id, description: "Row menu test plugin" });

      await expectPluginOn(page, id);
      await expect(row.getByRole("switch")).toHaveCount(0);
      const enabled = await look();
      const trigger = (await pluginRowMenu(page, id).boundingBox())!;
      expect(trigger.width).toBeGreaterThanOrEqual(viewport.minTarget);
      expect(trigger.height).toBeGreaterThanOrEqual(viewport.minTarget);

      await openPluginRowMenu(page, id);
      await expectMenuItems(page, ["Disable", ...ROW_MENU]);
      await chooseMenuItem(page, "Disable");
      await expectPluginOff(page, id);
      await expect(page.getByTestId("app-toast-message")).toHaveCount(0);
      const disabled = await look();
      expect(disabled.name).not.toBe(enabled.name);
      expect(disabled.description).toBe(enabled.description);
      expect(disabled.height).toBe(enabled.height);

      await openPluginRowMenu(page, id);
      await expectMenuItems(page, ["Enable", ...ROW_MENU]);
      await expectMenuItemsDisabled(page, ["Reload", /^Mark required/]);
      await chooseMenuItem(page, "Enable");
      await expectPluginOn(page, id);
      expect(await look()).toEqual(enabled);

      // Using the menu and what it opens never opens the row underneath.
      await selectPluginRowAction(page, id, "Logs");
      const logsTitle = page.getByText(`Logs: ${id}`, { exact: true });
      await expect(logsTitle).toBeVisible();
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(logsTitle).toBeHidden();
      await expectPluginsRoute(page);

      await row.getByText(id, { exact: true }).click();
      await expect(page.getByTestId("plugin-page-name")).toHaveText(id);
      await expectPluginPageOn(page, id);
    },
  );
}

managementTest(
  "offers an account that cannot manage the host only this device's choices",
  async ({ page, pluginEnvironment }) => {
    const { client, directory } = pluginEnvironment;
    const running = await createDirectoryPlugin(directory, "running-plugin", undefined, "Running");
    const disabled = await createDirectoryPlugin(directory, "off-plugin", undefined, "Off");
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installPluginSource({ source: running });
    await client.installPluginSource({ source: disabled });
    await client.disablePlugin("off-plugin");
    await rewriteServerInfo(page, (info) => {
      info.permissions = ["daemon.read", "workspace.read"];
    });
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, ["running-plugin"]);
    await openPlugins(page);

    await expectPluginOff(page, "off-plugin");
    await expect(pluginRowMenu(page, "off-plugin")).toHaveCount(0);
    await openPluginRowMenu(page, "running-plugin");
    await expectMenuItems(page, ["Block on this device"]);
  },
);

managementTest(
  "shows a row's change while the host is busy",
  async ({ page, pluginEnvironment }) => {
    managementTest.setTimeout(120_000);
    const { client, directory } = pluginEnvironment;
    const id = "e2e-plugin";
    const pluginDirectory = await createDirectoryPlugin(directory, id, undefined, "Plugin v1");
    await gotoAppShell(page);
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installPluginSource({ source: pluginDirectory });
    await approveClientPluginsInUi(page, [id]);
    await openPlugins(page);
    await expectPluginOn(page, id);

    const queue = await holdPluginLifecycleQueue(client, directory);
    try {
      await selectPluginRowAction(page, id, "Disable");
      const row = pluginRow(page, id);
      await expect(pluginRowMenu(page, id).getByRole("progressbar")).toBeVisible();
      await expect(row).toContainText("Disabling…");
      await queue.release();
      await approveClientPluginsInUi(page, ["gated-build-plugin"]);
      await expectPluginOff(page, id);
      await expect(row.getByRole("progressbar")).toHaveCount(0);
      await expect(row).not.toContainText("Disabling…");
    } finally {
      await queue.settle();
    }
  },
);

managementTest(
  "shows a failed plugin's change on its row instead of the old error",
  async ({ page, pluginEnvironment }) => {
    managementTest.setTimeout(120_000);
    const { client, directory } = pluginEnvironment;
    const id = "failed-preview-plugin";
    const pluginDirectory = await createDirectoryPlugin(directory, id, undefined, "Plugin v1");
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await installFailedPlugin(client, pluginDirectory);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [id]);
    await openPlugins(page);
    await expectPluginFailed(page, id);
    const row = pluginRow(page, id);
    const error = row.getByText("broken", { exact: false });
    await expect(error).toBeVisible();

    const queue = await holdPluginLifecycleQueue(client, directory);
    try {
      await selectPluginRowAction(page, id, "Reload");
      await expect(row).toContainText("Reloading…");
      await expect(error).toHaveCount(0);
      await queue.release();
      await approveClientPluginsInUi(page, ["gated-build-plugin"]);
      await expect(row).not.toContainText("Reloading…");
      await expect(error).toBeVisible();
    } finally {
      await queue.settle();
    }
  },
);

// ---------------------------------------------------------------------------
// Plugin settings tests
// ---------------------------------------------------------------------------

test("plugin settings persist display preferences, validate titles, and navigate tabbed screens", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await withSettingsPlugins(async () => {
    await test.step("display preferences survive a reload", async () => {
      await openDisplaySettings(page);
      await groupByWorkspace(page);
      await hideMetadata(page);
      await reloadSavedDisplaySettings(page);
    });

    await test.step("invalid titles stay editable until a valid title is saved", async () => {
      await editTitle(page, "");
      await saveTitle(page);
      await expectTitleRequired(page);
      await replaceTitle(page, "My monitor");
      await saveTitle(page);
      await expectSavedTitle(page, "My monitor");
    });

    await test.step("Back to plugins returns from a plugin page", async () => {
      await returnToPluginsPage(page);
    });

    await test.step("plugin pages open from their row and show a tab per settings screen", async () => {
      await expectNamedPluginRow(page);
      await openTabbedSettings(page);
      await expectActionsMenuWithoutSettings(page);
      await selectSettingsTab(page, "Advanced");
      await selectSettingsTab(page, "General");
      await returnToPluginsPage(page);
      await expectSettingsFollowPluginSwitch(page);
    });
  });
});

test("another client's save preserves a conflicting draft", async ({ page }) => {
  test.setTimeout(120_000);
  await withSettingsPlugins(async () => {
    await openDisplaySettings(page);
    await editTitle(page, "Unsaved title");
    await changeMetadataFromAnotherClient(page);
    await saveTitle(page);
    await expectConflictPreservesDraft(page, "Unsaved title");
    await discardTitle(page);
  });
});

test("a settings screen link opens its tab, unavailable while the plugin is off", async ({
  page,
}) => {
  await withSettingsPlugins(async ({ client }) => {
    await openTabbedSettingsLink(page, "Advanced");
    await client.disablePlugin("settings-tabs");
    await expectSettingsUnavailable(page);
    await client.enablePlugin("settings-tabs");
    await expectSettingsTab(page, "Advanced");
  });
});

test.describe("compact plugin settings", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("Back and plugin re-enable restore the settings screen", async ({ page }) => {
    await withSettingsPlugins(async ({ client }) => {
      await openCompactDisplaySettings(page);
      await groupByWorkspace(page);
      await hideMetadata(page);
      await returnAndReopenSettings(page);
      await client.disablePlugin("settings-example");
      await expectSettingsHidden(page);
      await client.enablePlugin("settings-example");
      await reloadSavedDisplaySettings(page);
    });
  });
});

// ---------------------------------------------------------------------------
// Plugin requirements tests
// ---------------------------------------------------------------------------

test("shows which runtime is incompatible and recovers after the requirement is corrected", async ({
  page,
}) => {
  await withRequirementHost(async (requirementHost) => {
    await openRequirementHost(page, requirementHost);
    await expectAppMismatch(page);
    await correctRequirementAndReload(page, requirementHost, { approvePrompt: true });
    await rejectDaemonMismatch(page, requirementHost);
    await correctRequirementAndReload(page, requirementHost);
  });
});

// ---------------------------------------------------------------------------
// Plugin execution approval tests
// ---------------------------------------------------------------------------

test("prompts before running new or changed client plugin code, persists decisions, and lets settings allow or block it", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });

  await withInstalledClientPlugins([ALPHA, BETA, GAMMA], async ({ changeCode }) => {
    await gotoAppShell(page);

    await test.step("no client plugin executes before user approval", async () => {
      await expectPluginApprovalPrompt(page, { pluginId: ALPHA.id, progress: "1 of 3" });
      expect(await getExecutedPluginMarkers(page)).toEqual([]);
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toHaveCount(0);
      await expect(page.getByText(BETA.sidebarTitle, { exact: true })).toHaveCount(0);
      await expect(page.getByText(GAMMA.sidebarTitle, { exact: true })).toHaveCount(0);
    });

    await test.step("approving the first advances in place to the next prompt", async () => {
      await allowPluginExecution(page);
      await expectPluginApprovalPrompt(page, { pluginId: BETA.id, progress: "2 of 3" });
      await expectExecutedPluginMarkers(page, [ALPHA.markerKey]);
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toBeVisible();
      await expect(page.getByText(BETA.sidebarTitle, { exact: true })).toHaveCount(0);
    });

    await test.step("declining the second and approving the third settles cleanly", async () => {
      await declinePluginExecution(page);
      await expectPluginApprovalPrompt(page, { pluginId: GAMMA.id, progress: "3 of 3" });
      expect(await getExecutedPluginMarkers(page)).toEqual([ALPHA.markerKey]);

      await allowPluginExecution(page);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      await expectExecutedPluginMarkers(page, [ALPHA.markerKey, GAMMA.markerKey]);
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toBeVisible();
      await expect(page.getByText(GAMMA.sidebarTitle, { exact: true })).toBeVisible();
      await expect(page.getByText(BETA.sidebarTitle, { exact: true })).toHaveCount(0);
    });

    await test.step("reloading keeps approved plugins active and declined blocked without re-prompting", async () => {
      await reloadKeepingPersistedState(page);
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(page.getByText(GAMMA.sidebarTitle, { exact: true })).toBeVisible();
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      expect(await getExecutedPluginMarkers(page)).toEqual([ALPHA.markerKey, GAMMA.markerKey]);
      await expect(page.getByText(BETA.sidebarTitle, { exact: true })).toHaveCount(0);
    });

    await test.step("changed code stops the plugin and runs only once it is allowed", async () => {
      await changeCode({ ...ALPHA, markerKey: "alpha-probe-v2" });
      await expectChangedPluginCodePrompt(page, { pluginId: ALPHA.id });
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toHaveCount(0);
      expect(await getExecutedPluginMarkers(page)).toEqual([ALPHA.markerKey, GAMMA.markerKey]);

      await allowPluginExecution(page);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      await expectExecutedPluginMarkers(page, [ALPHA.markerKey, GAMMA.markerKey, "alpha-probe-v2"]);
      await expect(page.getByText(ALPHA.sidebarTitle, { exact: true })).toBeVisible();
    });

    await test.step("declining changed code blocks the plugin", async () => {
      await changeCode({ ...GAMMA, markerKey: "gamma-probe-v2" });
      await expectChangedPluginCodePrompt(page, { pluginId: GAMMA.id });

      await declinePluginExecution(page);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      await expect(page.getByText(GAMMA.sidebarTitle, { exact: true })).toHaveCount(0);
      expect(await getExecutedPluginMarkers(page)).not.toContain("gamma-probe-v2");
    });

    await test.step("settings surfaces the declined plugin and lets the user allow or block it", async () => {
      await openSettings(page);
      await openHostPlugins(page);
      await expect(page.getByTestId(`plugin-row-${BETA.id}`)).toContainText("blocked");
      await openPluginPage(page, BETA.name, BETA.id);
      await expect(page.getByTestId("plugin-client-blocked-alert")).toBeVisible();

      await page.getByTestId("plugin-client-execution-allow").click();
      await expect(page.getByTestId("plugin-client-blocked-alert")).toHaveCount(0);
      await expectExecutedPluginMarkersContain(page, BETA.markerKey);

      await openPluginPageActions(page, BETA.name);
      await page.getByRole("menuitem", { name: "Block on this device", exact: true }).click();
      await expect(page.getByTestId("plugin-client-blocked-alert")).toBeVisible();
    });
  });
});

test("presents the queued approval bottom sheet on compact viewports and closes on dismiss", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });

  await withInstalledClientPlugins([ALPHA, BETA], async () => {
    await gotoAppShell(page);

    await test.step("shows the first prompt in a compact bottom sheet", async () => {
      await expectPluginApprovalPrompt(page, { pluginId: ALPHA.id, progress: "1 of 2" });
      expect(await getExecutedPluginMarkers(page)).toEqual([]);
    });

    await test.step("approves the first and dismisses the remaining queue cleanly", async () => {
      await allowPluginExecution(page);
      await expectPluginApprovalPrompt(page, { pluginId: BETA.id, progress: "2 of 2" });
      await expectExecutedPluginMarkers(page, [ALPHA.markerKey]);

      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      expect(await getExecutedPluginMarkers(page)).toEqual([ALPHA.markerKey]);
    });
  });
});

test("lets Settings -> General toggle bypass client plugin approval, persists across reload, and restores prompting when turned off", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });

  await withInstalledClientPlugins([ALPHA, BETA], async ({ install }) => {
    await gotoAppShell(page);

    await test.step("approve one plugin and decline the other before opening Settings -> General", async () => {
      await expectPluginApprovalPrompt(page, { pluginId: ALPHA.id, progress: "1 of 2" });
      await allowPluginExecution(page);
      await expectPluginApprovalPrompt(page, { pluginId: BETA.id, progress: "2 of 2" });
      await declinePluginExecution(page);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      await expectExecutedPluginMarkers(page, [ALPHA.markerKey]);
    });

    await test.step("General settings shows the minimal bypass toggle off by default", async () => {
      await openSettings(page);
      const row = page.getByTestId("settings-plugin-execution-bypass-row");
      await expect(row).toBeVisible();
      await expect(row).toContainText("Run plugins without asking");
      await expect(row).not.toContainText("Unsafe");
      await expect(row).toContainText(
        "Any connected host can run plugin code inside Paseo and reach your other hosts",
      );
      await expectPluginExecutionBypass(page, false);
    });

    await test.step("turning bypass on requires confirmation and canceling keeps it off", async () => {
      await openPluginExecutionBypassConfirm(page);
      const modal = pluginExecutionBypassConfirmModal(page);
      await expect(modal).toContainText("Run plugins without asking?");
      await expect(modal).toContainText(
        "Any connected host can run plugin code inside Paseo and reach your other connected hosts.",
      );
      await expectPluginExecutionBypass(page, false);
      await expect(modal.getByRole("dialog")).toBeVisible();

      await cancelPluginExecutionBypassConfirm(page);
      expect(await getExecutedPluginMarkers(page)).toEqual([ALPHA.markerKey]);
    });

    await test.step("confirming turns bypass on and runs declined and newly installed plugins without prompting", async () => {
      await openPluginExecutionBypassConfirm(page);
      await confirmPluginExecutionBypass(page);
      await expectExecutedPluginMarkersContain(page, BETA.markerKey);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);

      await install(GAMMA);
      await expectExecutedPluginMarkersContain(page, GAMMA.markerKey);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
    });

    await test.step("reloading preserves bypass on and runs all plugins without prompting", async () => {
      await reloadKeepingPersistedState(page);
      await expectPluginExecutionBypass(page, true);
      await expectExecutedPluginMarkersContain(page, ALPHA.markerKey);
      await expectExecutedPluginMarkersContain(page, BETA.markerKey);
      await expectExecutedPluginMarkersContain(page, GAMMA.markerKey);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
    });

    await test.step("turning bypass off needs no confirmation, restores prompting for unreviewed plugins, and persists across reload", async () => {
      await setPluginExecutionBypass(page, false);
      await expectPluginApprovalPrompt(page, { pluginId: GAMMA.id });
      await declinePluginExecution(page);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);

      await reloadKeepingPersistedState(page);
      await expectPluginExecutionBypass(page, false);
      await expect(pluginApprovalSheet(page)).toHaveCount(0);
      await expectExecutedPluginMarkers(page, [ALPHA.markerKey]);
    });

    await test.step("compact mobile viewport renders the General toggle and confirm sheet cleanly", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      const row = page.getByTestId("settings-plugin-execution-bypass-row");
      const toggle = pluginExecutionBypassSwitch(page);
      await expect(row).toBeVisible();
      await expect(toggle).toBeVisible();

      await openPluginExecutionBypassConfirm(page);
      await expect(pluginExecutionBypassConfirmModal(page)).toBeVisible();
      await cancelPluginExecutionBypassConfirm(page);
    });
  });
});

// ---------------------------------------------------------------------------
// Multi-host & host UI tests
// ---------------------------------------------------------------------------

test("plugin discovers offline hosts and borrows another host without installing there", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await withHostClientsScenario(page, async (hosts) => {
    await hosts.expectOnline();
    await readHost(page, "selected", "selected:plugins=true");
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await hosts.disposeSecondaryAndExpectObservationReleased();
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await readHost(page, "missing", "Unknown Paseo host: missing");
    await hosts.reloadAndExpectObservationReleased();
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await hosts.restartSecondary();
    await hosts.expectOnline();
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await hosts.useCompactLayout();
    await readHost(page, "Secondary", `${hosts.serverId}:plugins=false`);
    await hosts.disconnectSecondary();
    await readHost(page, "Secondary", `Paseo host is disconnected: ${hosts.serverId}`);
    await readHost(page, "selected", "selected:plugins=true");
  });
});

test("plugin host UI renders provider icons, Markdown images, audio playback, and preserves modal contexts", async ({
  page,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-host-ui-e2e-"));
  const providerPlugin = await copyPluginExample("provider-direct");
  try {
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: HOST_UI_PLUGIN_ID, requirements: pluginRequirements }),
    );
    const beforePath = path.join(directory, "before.png");
    const afterPath = path.join(directory, "after.png");
    const afterFileUrl = pathToFileURL(afterPath).href;
    await writeFile(beforePath, TINY_PNG);
    await writeFile(afterPath, TINY_PNG);
    const audio = await readFile(path.resolve(__dirname, "../../assets/audio/thinking-tone.wav"));
    await writeFile(
      path.join(directory, "index.client.tsx"),
      `const AUDIO_BASE64 = ${JSON.stringify(audio.toString("base64"))};\nconst SCREENSHOT_PATH = ${JSON.stringify(beforePath)};\nconst SCREENSHOT_FILE_URL = ${JSON.stringify(afterFileUrl)};\n${HOST_UI_PLUGIN_SOURCE}`,
    );

    await withInstalledPreparedPlugins(
      [
        { id: "provider-direct-example", directory: providerPlugin.directory },
        { id: HOST_UI_PLUGIN_ID, directory },
      ],
      async () => {
        await page.setViewportSize({ width: 1100, height: 800 });
        await gotoAppShell(page);
        await approveClientPluginsInUi(page, [HOST_UI_PLUGIN_ID, "provider-direct-example"]);
        await page.getByRole("button", { name: "Host UI", exact: true }).click();

        await test.step("ProviderIcon renders built-in, daemon plugin SVG, and fallback icons", async () => {
          const providerIconPaths = await readIconPaths(page, providerPlugin.directory);
          await expectProviderIcon(
            page.getByTestId("plugin-provider-icon-plugin"),
            providerIconPaths,
          );

          const builtinSvg = page.getByTestId("plugin-provider-icon-builtin").locator("svg");
          const fallbackSvg = page.getByTestId("plugin-provider-icon-fallback").locator("svg");
          const botRefSvg = page.getByTestId("plugin-provider-icon-bot-ref").locator("svg");
          await expect(builtinSvg).toBeVisible();
          await expect(fallbackSvg).toBeVisible();
          await expect(botRefSvg).toBeVisible();

          const fallbackMarkup = await fallbackSvg.innerHTML();
          const botRefMarkup = await botRefSvg.innerHTML();
          const builtinMarkup = await builtinSvg.innerHTML();
          expect(fallbackMarkup).toBe(botRefMarkup);
          expect(builtinMarkup).not.toBe(botRefMarkup);
        });

        await test.step("plugin screen Markdown renders local absolute and file:// PNG images inline", async () => {
          await expectLoadedMarkdownImage(page, "Before");
          await expectLoadedMarkdownImage(page, "After");
          await expect(page.getByText("Image unavailable")).toHaveCount(0);
        });

        await test.step("plugin audio finishes, rejects corrupt files, and recovers", async () => {
          await playPluginAudio(page, "Play plugin audio", "Audio finished");
          await playPluginAudio(page, "Play invalid audio", "Audio rejected");
          await playPluginAudio(page, "Play plugin audio", "Audio finished");
        });

        await test.step("non-compact layouts use a centered dialog", async () => {
          await page.getByRole("button", { name: "Open plugin modal", exact: true }).click();
          const dialog = page.getByRole("dialog");
          await expect(dialog.getByText("Edit plugin issue", { exact: true })).toBeVisible();
          await expect(
            dialog.getByText("Plugin modal contexts ready", { exact: true }),
          ).toBeVisible();
          await expectPluginMarkdown(dialog);
          await dialog.getByRole("button", { name: "Close", exact: true }).click();
          await expect(dialog).not.toBeVisible();
        });

        await test.step("content-sized dialogs grow to the limit and keep actions visible", async () => {
          await page.getByRole("button", { name: "Open sized modal" }).click();
          const dialog = page.getByRole("dialog");
          const actions = page.getByTestId("sized-actions");
          const scroll = page.getByTestId("sized-scroll");
          const shortHeight = (await dialog.boundingBox())!.height;
          expect(shortHeight).toBeLessThan(500);
          await expect(page.getByTestId("sized-input")).toHaveCSS("resize", "vertical");
          await page.getByRole("button", { name: "Toggle length" }).click();
          const longHeight = (await dialog.boundingBox())!.height;
          expect(longHeight).toBeGreaterThan(shortHeight);
          expect(longHeight).toBeLessThanOrEqual(800 * 0.85 + 1);
          await expect(actions).toBeVisible();
          await expectPinnedModalActions(scroll, actions);
          await expect(page.getByTestId("sized-input")).toBeVisible();
          await dialog.getByRole("button", { name: "Close", exact: true }).click();
        });

        await test.step("compact layouts preserve host contexts inside a sheet", async () => {
          await page.setViewportSize({ width: 390, height: 844 });
          await page.getByRole("button", { name: "Open plugin modal", exact: true }).click();
          await expect(page.getByText("Edit plugin issue", { exact: true })).toBeVisible();
          await expect(
            page.getByText("Plugin modal contexts ready", { exact: true }),
          ).toBeVisible();
          await expectPluginMarkdown(page);
          await page.getByRole("button", { name: "Save issue", exact: true }).click();
          await expect(page.getByText("Issue saved", { exact: true })).toBeVisible();
          await expect(
            page.getByText("Plugin modal contexts ready", { exact: true }),
          ).not.toBeVisible();
        });
        await test.step("compact sheets keep sized modal scrolling and actions visible", async () => {
          await page.getByRole("button", { name: "Open sized modal" }).click();
          const title = page.getByText("Sized modal", { exact: true });
          await expect(title).toBeInViewport();
          await waitForSettledPosition(title);
          const actions = page.getByTestId("sized-actions");
          const scroll = page.getByTestId("sized-scroll");
          await expect(actions).toBeInViewport();
          await expectPinnedModalActions(scroll, actions);
          await expect(page.getByTestId("sized-input")).toBeInViewport();
          await page.getByRole("button", { name: "Close", exact: true }).last().click();
          await expect(title).not.toBeVisible();
        });
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await providerPlugin.cleanup();
  }
});

test("plugin content and host labels follow app language without losing an open draft", async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  await verifyPluginTranslations(page, info);
});

test("retains plugin state offline and reconciles settings, changed code and removal", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await withRetainedPlugin(page, async (probe) => {
    await probe.open();
    await editRetainedDraft(page, "Connected draft", 0);

    await test.step("local plugin UI remains mounted and usable while disconnected", async () => {
      await probe.disconnect();
      await expectRetainedDraft(page, "Connected draft", 1);
      await editRetainedDraft(page, "Offline draft", 1);
      await probe.changeStoredTitle("Saved by another client");
      await expectStoredPluginTitle(page, "Agent monitor");
      await probe.reconnect();
      await expectStoredPluginTitle(page, "Saved by another client");
      await expectRetainedDraft(page, "Offline draft", 2);
    });

    await test.step("inactive settings refresh without replacing the installation", async () => {
      await hideRetainedPreferences(page);
      await probe.disconnect();
      await probe.changeStoredTitle("Saved while preferences hidden");
      await probe.reconnect();
      await showRetainedPreferences(page);
      await expectStoredPluginTitle(page, "Saved while preferences hidden");
      await expectRetainedDraft(page, "Offline draft", 2);
    });

    await test.step("changed code replaces the retained installation after reconnect", async () => {
      await probe.disconnect();
      await probe.changeCode();
      await expectRetainedDraft(page, "Offline draft", 2);
      await probe.reconnect();
      await approveClientPluginsInUi(page, ["retained-plugin-e2e"]);
      await expectChangedPlugin(page);
      await editRetainedDraft(page, "New code draft", 0);
    });

    await test.step("removal is reconciled after reconnect", async () => {
      await probe.disconnect();
      await probe.remove();
      await expectRetainedDraft(page, "New code draft", 1);
      await probe.reconnect();
      await expectRemovedPlugin(page);
    });
  });
});

async function expectPinnedModalActions(scroll: Locator, actions: Locator) {
  const before = (await actions.boundingBox())!.y;
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  expect(await scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect((await actions.boundingBox())!.y).toBe(before);
}
