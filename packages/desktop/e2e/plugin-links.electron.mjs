import fs from "node:fs";
import path from "node:path";
import { expect } from "@playwright/test";

const VSCODE_LOCATION_URL = "vscode://vscode-remote/ssh-remote+qa-box/home/user/repo";
const VSCODE_WINDOW_OPEN_URL = "vscode://vscode-remote/ssh-remote+qa-box/home/user/other";
const VSCODE_SDK_OPEN_URL = "vscode://vscode-remote/ssh-remote+qa-box/home/user/sdk";
const CURSOR_CANCELLED_URL = "cursor://file/tmp/cancelled.ts";
const BLOCKED_FILE_URL = "file:///etc/passwd";
const BLOCKED_MSDT_URL = "ms-msdt:/id%20PCWDiagnostic";
const BLOCKED_PASEO_PAIR_URL = "paseo://pair#offer=evil-token";
const INTERNAL_SETTINGS_URL = "paseo://settings/general";
const INTERNAL_OPEN_PROJECT_URL = "paseo://open-project";
const INTERNAL_SCHEDULES_URL = "paseo://schedules";

export function seedPluginLinks(paseoHome, workspaceId, url, remoteWorkspaceId) {
  const directory = path.join(paseoHome, "link-plugin");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id: "link-check", requirements: { paseo: ">=0.8.0" } }),
  );
  fs.writeFileSync(
    path.join(directory, "index.client.tsx"),
    `
import { useState } from "react";
import { Linking, View, Text, Pressable } from "react-native";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
function Links({ navigation }) {
  const [result, setResult] = useState("Ready");
  const [showSandboxEscape, setShowSandboxEscape] = useState(false);
  return <View>
    <Text>{result}</Text>
    <Pressable accessibilityRole="button" onPress={() => { window.open(${JSON.stringify(url)}, "_blank", "noopener,noreferrer"); }}><Text>Open with window.open</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => Linking.openURL(${JSON.stringify(url)})}><Text>Open with Linking</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={async () => { try { await openExternalUrl(${JSON.stringify(url)}); setResult("Opened externally"); } catch (error) { setResult(String(error)); } }}><Text>Open externally</Text></Pressable>
    {ExternalLink ? <ExternalLink href={${JSON.stringify(url)}}>Documentation link</ExternalLink> : null}
    <Pressable accessibilityRole="button" onPress={() => { window.location.href = ${JSON.stringify(url)}; }}><Text>Navigate cross-origin via location</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => { window.location.href = ${JSON.stringify(VSCODE_LOCATION_URL)}; }}><Text>Open vscode via location</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => { window.open(${JSON.stringify(VSCODE_WINDOW_OPEN_URL)}, "paseo-remote-editor"); }}><Text>Open vscode via window.open</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => openExternalUrl(${JSON.stringify(VSCODE_SDK_OPEN_URL)})}><Text>Open vscode via openExternalUrl</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => { window.location.href = ${JSON.stringify(CURSOR_CANCELLED_URL)}; }}><Text>Open cursor via location</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => openExternalUrl(${JSON.stringify(INTERNAL_SETTINGS_URL)})}><Text>Open internal settings via openExternalUrl</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => { window.open(${JSON.stringify(INTERNAL_OPEN_PROJECT_URL)}, "_blank"); }}><Text>Open internal home via window.open</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => { window.location.href = ${JSON.stringify(INTERNAL_SCHEDULES_URL)}; }}><Text>Open internal schedules via location</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => openExternalUrl(${JSON.stringify(BLOCKED_PASEO_PAIR_URL)})}><Text>Open blocked paseo pair via openExternalUrl</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => { window.open(${JSON.stringify(BLOCKED_PASEO_PAIR_URL)}, "_blank"); }}><Text>Open blocked paseo pair via window.open</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => { window.location.href = ${JSON.stringify(BLOCKED_FILE_URL)}; }}><Text>Open blocked file via location</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => { window.open(${JSON.stringify(BLOCKED_FILE_URL)}, "_blank"); }}><Text>Open blocked file via window.open</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => { window.open(${JSON.stringify(BLOCKED_MSDT_URL)}, "_blank"); }}><Text>Open blocked ms-msdt via window.open</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => setShowSandboxEscape(true)}><Text>Trigger sandboxed iframe external link</Text></Pressable>
    {showSandboxEscape ? <iframe title="sandbox-escape" sandbox="allow-scripts" src="data:text/html,${encodeURIComponent('<script>window.location.href="vscode://sandbox/escape";</script>')}" style={{ width: 1, height: 1, border: 0 }} /> : null}
    {showSandboxEscape ? <iframe title="sandbox-paseo-escape" sandbox="allow-scripts" src="data:text/html,${encodeURIComponent('<script>window.location.href="paseo://settings/general";</script>')}" style={{ width: 1, height: 1, border: 0 }} /> : null}
    <Pressable accessibilityRole="button" onPress={() => navigation.openBrowser({ url: ${JSON.stringify(url)}, workspaceId: ${JSON.stringify(remoteWorkspaceId)}, serverId: "plugin-links-remote" })}><Text>Open remote workspace browser</Text></Pressable>
    <Text role="status">{navigation.openBrowser ? "Browser available" : "Browser unavailable"}</Text>
    <Pressable accessibilityRole="button" onPress={() => navigation.openBrowser({ url: ${JSON.stringify(url)}, workspaceId: ${JSON.stringify(workspaceId)} })}><Text>Open workspace browser</Text></Pressable>
  </View>;
}
export default function(client) { client.addSurface("main", Links); client.addSidebarItem({ id: "links", title: "Plugin links QA", icon: "Link", surface: "main" }); return () => {}; }
`,
  );
  const configPath = path.join(paseoHome, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.pluginsEnabled = true;
  config.plugins = { "link-check": { source: "directory", path: directory, enabled: true } };
  fs.writeFileSync(configPath, JSON.stringify(config));
}

export async function runPluginLinksRegression({
  page,
  remotePort,
  workspaceId,
  remoteWorkspaceId,
  url,
  artifactDir,
  externalOpenLog,
  evaluateMain,
}) {
  const pluginEntry = page.getByRole("button", { name: "Plugin links QA", exact: true });
  await expect(pluginEntry).toBeVisible({ timeout: 90_000 });
  await page.evaluate((port) => {
    const key = "@paseo:daemon-registry";
    const registry = JSON.parse(localStorage.getItem(key));
    const endpoint = `127.0.0.1:${port}`;
    const connection = { id: `direct:${endpoint}`, type: "directTcp", endpoint };
    const now = new Date().toISOString();
    registry.push({
      serverId: "plugin-links-remote",
      label: "Remote browser host",
      connections: [connection],
      preferredConnectionId: connection.id,
      createdAt: now,
      updatedAt: now,
    });
    localStorage.setItem(key, JSON.stringify(registry));
  }, remotePort);
  await page.reload();
  await pluginEntry.click();
  const popups = [];
  page.on("popup", (openedPopup) => popups.push(openedPopup));
  await clickPluginLink(page, "Open with window.open");
  await clickPluginLink(page, "Open with Linking");
  await clickPluginLink(page, "Open externally");
  await expect(page.getByText("Opened externally", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Documentation link", exact: true }).click();
  // Cross-origin main-window navigation is prevented and opens externally without leaving Paseo.
  await clickLocationLink(page, "Navigate cross-origin via location");
  const expectedWebUrls = [url, url, url, url, url];
  await expectExternalLinkHandoffs({
    externalOpenLog,
    expectedUrls: expectedWebUrls,
    popups,
  });
  await expect(pluginEntry).toBeVisible();

  const externalProtocolPrompts = await runCustomProtocolConsentChecks({
    page,
    pluginEntry,
    externalOpenLog,
    baseUrls: expectedWebUrls,
    popups,
    evaluateMain,
  });

  await expect(page.getByRole("status").filter({ hasText: "Browser available" })).toBeVisible();
  await page.getByRole("button", { name: "Open workspace browser", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/workspace/${workspaceId}`));
  await expectPresentedBrowser(page, url);
  expect(popups).toHaveLength(0);
  await page.screenshot({ path: path.join(artifactDir, "plugin-workspace-browser.png") });
  await pluginEntry.click();
  await page.getByRole("button", { name: "Open remote workspace browser", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/h/plugin-links-remote/workspace/${remoteWorkspaceId}`));
  await expectPresentedBrowser(page, url);
  await page.screenshot({ path: path.join(artifactDir, "plugin-remote-workspace-browser.png") });
  return {
    remoteWorkspaceId,
    externalPopups: popups.length,
    externalProtocolPrompts,
    workspaceId,
    url,
  };
}

async function runCustomProtocolConsentChecks({
  page,
  pluginEntry,
  externalOpenLog,
  baseUrls,
  popups,
  evaluateMain,
}) {
  if (!evaluateMain) {
    return [];
  }

  await evaluateMain(`
    const electron = process.mainModule.require("electron");
    globalThis.__paseoTestOriginalShowMessageBox = electron.dialog.showMessageBox.bind(electron.dialog);
    globalThis.__paseoTestExternalPrompts = [];
    electron.dialog.showMessageBox = async (winOrOptions, maybeOptions) => {
      const options = maybeOptions ?? winOrOptions;
      globalThis.__paseoTestExternalPrompts.push({
        title: options.title,
        message: options.message,
        detail: options.detail,
        buttons: options.buttons,
        defaultId: options.defaultId,
        cancelId: options.cancelId,
        checkboxLabel: options.checkboxLabel,
        checkboxChecked: options.checkboxChecked,
      });
      if (typeof options.detail === "string" && options.detail.startsWith("vscode://")) {
        return { response: 1, checkboxChecked: true };
      }
      return { response: 0, checkboxChecked: false };
    };
  `);

  try {
    // 1. window.location.href = "vscode://..." prompts exactly once, remembers vscode:, and reaches the OS.
    const appOrigin = await page.evaluate(() => window.location.origin);
    await clickLocationLink(page, "Open vscode via location");
    await expect
      .poll(() => evaluateMain("return globalThis.__paseoTestExternalPrompts.length;"))
      .toBe(1);
    const afterFirstVscode = [...baseUrls, VSCODE_LOCATION_URL];
    await expectExternalLinkHandoffs({
      externalOpenLog,
      expectedUrls: afterFirstVscode,
      popups,
    });

    // 2. window.open("vscode://...") and openExternalUrl("vscode://...") reuse remembered vscode: without prompting.
    await clickPluginLink(page, "Open vscode via window.open");
    await clickPluginLink(page, "Open vscode via openExternalUrl");
    const afterRememberedVscode = [
      ...afterFirstVscode,
      VSCODE_WINDOW_OPEN_URL,
      VSCODE_SDK_OPEN_URL,
    ];
    await expectExternalLinkHandoffs({
      externalOpenLog,
      expectedUrls: afterRememberedVscode,
      popups,
    });
    expect(await evaluateMain("return globalThis.__paseoTestExternalPrompts.length;")).toBe(1);

    // 3. Cancelled custom scheme prompts once and never reaches the OS.
    await clickLocationLink(page, "Open cursor via location");
    await expect
      .poll(() => evaluateMain("return globalThis.__paseoTestExternalPrompts.length;"))
      .toBe(2);

    // 4. Hard-blocked schemes, unroutable paseo://pair, and sandboxed iframes never prompt, navigate, or reach the OS.
    await clickPluginLink(page, "Open blocked paseo pair via openExternalUrl");
    await clickPluginLink(page, "Open blocked paseo pair via window.open");
    await clickLocationLink(page, "Open blocked file via location");
    await clickPluginLink(page, "Open blocked file via window.open");
    await clickPluginLink(page, "Open blocked ms-msdt via window.open");
    await clickPluginLink(page, "Trigger sandboxed iframe external link");
    await page.waitForTimeout(400);
    expect(await evaluateMain("return globalThis.__paseoTestExternalPrompts.length;")).toBe(2);
    await expectExternalLinkHandoffs({
      externalOpenLog,
      expectedUrls: afterRememberedVscode,
      popups,
    });

    // 5. Navigable paseo:// links route in-app via openExternalUrl, window.open, and location without leaving the app origin.
    await clickPluginLink(page, "Open internal settings via openExternalUrl");
    await expect(page).toHaveURL(/\/settings\/general$/);
    expect(await page.evaluate(() => window.location.origin)).toBe(appOrigin);

    await page.goBack();
    await expect(page).toHaveURL(/\/plugin\/link-check\//);
    await clickPluginLink(page, "Open internal home via window.open");
    await expect(page).toHaveURL(/\/open-project$/);
    expect(await page.evaluate(() => window.location.origin)).toBe(appOrigin);

    await page.goBack();
    await expect(page).toHaveURL(/\/plugin\/link-check\//);
    await clickPluginLink(page, "Open internal schedules via location");
    await expect(page).toHaveURL(/\/schedules$/);
    expect(await page.evaluate(() => window.location.origin)).toBe(appOrigin);

    await page.goBack();
    await expect(page).toHaveURL(/\/plugin\/link-check\//);

    expect(await evaluateMain("return globalThis.__paseoTestExternalPrompts.length;")).toBe(2);
    await expectExternalLinkHandoffs({
      externalOpenLog,
      expectedUrls: afterRememberedVscode,
      popups,
    });

    // 6. Resetting remembered approvals in Settings clears vscode: so openExternalUrl("vscode://...") prompts again.
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const sidebar = page.locator('[data-testid="settings-sidebar"]:visible');
    await sidebar.waitFor({ state: "visible" });
    await sidebar.getByRole("button", { name: "General", exact: true }).click();

    const row = page.locator('[data-testid="settings-external-app-links-row"]:visible');
    await expect(row).toContainText("Always allowed: vscode:");
    const resetButton = page.locator('[data-testid="settings-external-app-links-reset"]:visible');
    await resetButton.click();
    await expect(row).toContainText("Ask before opening custom app links");

    await page.locator('[data-testid="settings-back-to-workspace"]:visible').click();
    await pluginEntry.click();

    await clickPluginLink(page, "Open vscode via openExternalUrl");
    await expect
      .poll(() => evaluateMain("return globalThis.__paseoTestExternalPrompts.length;"))
      .toBe(3);
    const afterResetVscode = [...afterRememberedVscode, VSCODE_SDK_OPEN_URL];
    await expectExternalLinkHandoffs({
      externalOpenLog,
      expectedUrls: afterResetVscode,
      popups,
    });

    const prompts = await evaluateMain("return globalThis.__paseoTestExternalPrompts;");
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toMatchObject({
      detail: VSCODE_LOCATION_URL,
      checkboxLabel: "Always allow vscode: links",
      buttons: ["Cancel", "Open"],
      defaultId: 0,
      cancelId: 0,
    });
    expect(prompts[1]).toMatchObject({
      detail: CURSOR_CANCELLED_URL,
      checkboxLabel: "Always allow cursor: links",
    });
    expect(prompts[2]).toMatchObject({
      detail: VSCODE_SDK_OPEN_URL,
      checkboxLabel: "Always allow vscode: links",
    });
    return prompts;
  } finally {
    await page
      .evaluate(() => window.paseoDesktop?.opener?.resetAllowedProtocols?.())
      .catch(() => undefined);
    await evaluateMain(`
      const electron = process.mainModule.require("electron");
      if (globalThis.__paseoTestOriginalShowMessageBox) {
        electron.dialog.showMessageBox = globalThis.__paseoTestOriginalShowMessageBox;
        delete globalThis.__paseoTestOriginalShowMessageBox;
      }
      delete globalThis.__paseoTestExternalPrompts;
    `);
  }
}

function clickPluginLink(page, name) {
  return page.getByRole("button", { name, exact: true }).click({ noWaitAfter: true });
}

// Electron's will-navigate preventDefault() cancels cross-document location assignments before
// a network request starts, leaving Playwright's CDP frameRequestedNavigation tracker pending
// until navigatedWithinDocument fires. A no-op replaceState clears only that test tracker.
async function clickLocationLink(page, name) {
  await clickPluginLink(page, name);
  await page.evaluate(() => history.replaceState(history.state, "", window.location.href));
}

async function expectExternalLinkHandoffs({ externalOpenLog, expectedUrls, popups }) {
  expect(popups).toHaveLength(0);
  if (externalOpenLog) {
    await expect
      .poll(() => fs.readFileSync(externalOpenLog, "utf8").trim().split("\n").filter(Boolean))
      .toEqual(expectedUrls);
  }
}

async function expectPresentedBrowser(page, url) {
  await expect
    .poll(() =>
      page
        .locator("webview")
        .evaluateAll((views) =>
          views
            .filter((view) => view.parentElement?.getAttribute("aria-hidden") === "false")
            .map((view) => view.getURL()),
        ),
    )
    .toEqual([url]);
}
