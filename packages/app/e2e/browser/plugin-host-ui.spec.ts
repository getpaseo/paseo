import {
  withRetainedPlugin,
  editRetainedDraft,
  expectRetainedDraft,
  expectStoredPluginTitle,
  hideRetainedPreferences,
  showRetainedPreferences,
  expectChangedPlugin,
  expectRemovedPlugin,
} from "../support/helpers/plugin-reconnect";
import { verifyPluginTranslations } from "../support/helpers/plugin-translations";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { copyPluginExample, pluginRequirements } from "../support/helpers/plugin-fixture";
import { expectProviderIcon, readIconPaths } from "../support/helpers/plugin-provider-icons";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { waitForSettledPosition } from "../support/helpers/sheet-layout";

const PLUGIN_ID = "plugin-host-ui-e2e";
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const PLUGIN_SOURCE = `import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, Modal, ProviderIcon, useToast, Markdown, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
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

async function openHostUiPlugin(page: Page): Promise<void> {
  await gotoAppShell(page);
  await approveClientPluginsInUi(page, [PLUGIN_ID, "provider-direct-example"]);
  await page.getByRole("button", { name: "Host UI", exact: true }).click();
}

async function useNonCompactLayout(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1100, height: 800 });
}

async function useCompactLayout(page: Page): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
}

async function openPluginModal(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Open plugin modal", exact: true }).click();
}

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

async function expectCenteredPluginDialog(page: Page): Promise<void> {
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Edit plugin issue", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Plugin modal contexts ready", { exact: true })).toBeVisible();
  await expectPluginMarkdown(dialog);
}

async function closeCenteredPluginDialog(page: Page): Promise<void> {
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(dialog).not.toBeVisible();
}

async function expectCompactPluginSheet(page: Page): Promise<void> {
  await expect(page.getByText("Edit plugin issue", { exact: true })).toBeVisible();
  await expect(page.getByText("Plugin modal contexts ready", { exact: true })).toBeVisible();
  await expectPluginMarkdown(page);
}

async function savePluginIssue(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Save issue", exact: true }).click();
  await expect(page.getByText("Issue saved", { exact: true })).toBeVisible();
  await expect(page.getByText("Plugin modal contexts ready", { exact: true })).not.toBeVisible();
}

test("plugin host UI renders provider icons and preserves modal contexts", async ({ page }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-host-ui-e2e-"));
  const providerPlugin = await copyPluginExample("provider-direct");
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previousConfig = await client.getDaemonConfig();
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
  );
  const beforePath = path.join(directory, "before.png");
  const afterPath = path.join(directory, "after.png");
  const afterFileUrl = pathToFileURL(afterPath).href;
  await writeFile(beforePath, TINY_PNG);
  await writeFile(afterPath, TINY_PNG);
  const audio = await readFile(path.resolve(__dirname, "../../assets/audio/thinking-tone.wav"));
  await writeFile(
    path.join(directory, "index.client.tsx"),
    `const AUDIO_BASE64 = ${JSON.stringify(audio.toString("base64"))};\nconst SCREENSHOT_PATH = ${JSON.stringify(beforePath)};\nconst SCREENSHOT_FILE_URL = ${JSON.stringify(afterFileUrl)};\n${PLUGIN_SOURCE}`,
  );

  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(providerPlugin.directory);
    await client.installDirectoryPlugin(directory);
    await useNonCompactLayout(page);
    await openHostUiPlugin(page);

    await test.step("ProviderIcon renders built-in, daemon plugin SVG, and fallback icons", async () => {
      const providerIconPaths = await readIconPaths(page, providerPlugin.directory);
      await expectProviderIcon(page.getByTestId("plugin-provider-icon-plugin"), providerIconPaths);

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
      await openPluginModal(page);
      await expectCenteredPluginDialog(page);
      await closeCenteredPluginDialog(page);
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
      const before = (await actions.boundingBox())!.y;
      await scroll.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      expect(await scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      expect((await actions.boundingBox())!.y).toBe(before);
      await expect(page.getByTestId("sized-input")).toBeVisible();
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
    });

    await test.step("compact layouts preserve host contexts inside a sheet", async () => {
      await useCompactLayout(page);
      await openPluginModal(page);
      await expectCompactPluginSheet(page);
      await savePluginIssue(page);
    });

    await test.step("compact sheets keep sized modal scrolling and actions visible", async () => {
      await page.getByRole("button", { name: "Open sized modal" }).click();
      const title = page.getByText("Sized modal", { exact: true });
      await expect(title).toBeInViewport();
      await waitForSettledPosition(title);
      const actions = page.getByTestId("sized-actions");
      const scroll = page.getByTestId("sized-scroll");
      await expect(actions).toBeInViewport();
      const before = (await actions.boundingBox())!.y;
      await scroll.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      expect(await scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      expect((await actions.boundingBox())!.y).toBe(before);
      await expect(page.getByTestId("sized-input")).toBeInViewport();
      await page.getByRole("button", { name: "Close", exact: true }).last().click();
      await expect(title).not.toBeVisible();
    });
  } finally {
    await client.removePlugin(PLUGIN_ID).catch(() => undefined);
    await client.removePlugin("provider-direct-example").catch(() => undefined);
    await client
      .patchDaemonConfig({ pluginsEnabled: previousConfig.config.pluginsEnabled ?? false })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
    await providerPlugin.cleanup();
  }
});

async function playPluginAudio(page: Page, button: string, result: string) {
  await page.getByRole("button", { name: button, exact: true }).click();
  await expect(page.getByText(result, { exact: true })).toBeVisible();
}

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
