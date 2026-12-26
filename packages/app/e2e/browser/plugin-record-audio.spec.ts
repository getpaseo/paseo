import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { approveClientPluginsInUi } from "../support/helpers/plugin-execution-approval";
import { pluginRequirements } from "../support/helpers/plugin-fixture";

// Chromium's fake capture device plays a periodic beep, so a real recording has non-zero samples.
test.use({ channel: "chromium", launchOptions: { args: ["--use-fake-device-for-media-stream"] } });

const PLUGIN_ID = "plugin-record-audio-e2e";

const PLUGIN_SOURCE = `import React, { useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";

function Recorder({ recordAudio }) {
  const [status, setStatus] = useState("Idle");
  const [stats, setStats] = useState("");
  const controller = useRef(null);
  const totals = useRef({ chunks: 0, bytes: 0, peak: 0 });

  function start() {
    const abort = new AbortController();
    controller.current = abort;
    totals.current = { chunks: 0, bytes: 0, peak: 0 };
    setStatus("Recording");
    recordAudio((pcm) => {
      const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
      let peak = totals.current.peak;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      totals.current = {
        chunks: totals.current.chunks + 1,
        bytes: totals.current.bytes + pcm.byteLength,
        peak,
      };
    }, abort.signal).then(
      () => {
        const t = totals.current;
        setStats(t.chunks + " chunks, " + t.bytes + " bytes, peak " + t.peak);
        setStatus("Recording finished");
      },
      (error) => setStatus("Recording failed: " + error.reason),
    );
  }

  function startSecond() {
    recordAudio(() => {}, new AbortController().signal).then(
      () => setStatus("Second recording finished"),
      (error) => setStatus("Second recording failed: " + error.reason),
    );
  }

  return <View>
    <Text>{status}</Text>
    <Text testID="record-audio-stats">{stats}</Text>
    <Pressable accessibilityRole="button" onPress={start}><Text>Start recording</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={startSecond}><Text>Start second recording</Text></Pressable>
    <Pressable accessibilityRole="button" onPress={() => controller.current?.abort()}><Text>Stop recording</Text></Pressable>
  </View>;
}

export default function contribute(plugin) {
  plugin.addSurface("main", () => <Recorder recordAudio={plugin.recordAudio} />);
  plugin.addSidebarItem({ id: "main", title: "Recorder", icon: "Mic", surface: "main" });
  return () => {};
}`;

async function controlMicrophonePermission(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  const origin = new URL(page.url()).origin;
  return async (setting: "denied" | "granted") => {
    await cdp.send("Browser.setPermission", {
      permission: { name: "microphone" },
      setting,
      origin,
      browserContextId: targetInfo.browserContextId,
    });
  };
}

function press(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true }).click();
}

test("plugin records 16 kHz PCM from the microphone, one recording at a time", async ({ page }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-record-audio-e2e-"));
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previousConfig = await client.getDaemonConfig();
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
  );
  await writeFile(path.join(directory, "index.client.tsx"), PLUGIN_SOURCE);

  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(directory);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [PLUGIN_ID]);
    await page.getByRole("button", { name: "Recorder", exact: true }).click();
    const setMicrophonePermission = await controlMicrophonePermission(page);

    await test.step("a denied microphone rejects with permissionDenied", async () => {
      await setMicrophonePermission("denied");
      await press(page, "Start recording");
      await expect(
        page.getByText("Recording failed: permissionDenied", { exact: true }),
      ).toBeVisible();
    });

    await test.step("a granted microphone streams audio until the signal aborts", async () => {
      await setMicrophonePermission("granted");
      await press(page, "Start recording");
      await expect(page.getByText("Recording", { exact: true })).toBeVisible();

      await test.step("a second recording is refused while the first runs", async () => {
        await press(page, "Start second recording");
        await expect(
          page.getByText("Second recording failed: busy", { exact: true }),
        ).toBeVisible();
      });

      await page.waitForTimeout(1500);
      await press(page, "Stop recording");
      await expect(page.getByText("Recording finished", { exact: true })).toBeVisible();

      const stats = await page.getByTestId("record-audio-stats").innerText();
      const match = /^(\d+) chunks, (\d+) bytes, peak (\d+)$/.exec(stats);
      expect(match, stats).not.toBeNull();
      const [chunks, bytes, peak] = match!.slice(1).map(Number);
      // At least ~1.5 s at 16 kHz mono PCM16 (32,000 bytes per second), allowing for start-up.
      expect(chunks).toBeGreaterThan(5);
      expect(bytes % 2).toBe(0);
      expect(bytes).toBeGreaterThan(32_000);
      expect(bytes).toBeLessThan(32_000 * 10);
      expect(peak).toBeGreaterThan(0);
    });

    await test.step("the microphone is free again after the recording stops", async () => {
      await press(page, "Start recording");
      await expect(page.getByText("Recording", { exact: true })).toBeVisible();
      await press(page, "Stop recording");
      await expect(page.getByText("Recording finished", { exact: true })).toBeVisible();
    });
  } finally {
    await client.removePlugin(PLUGIN_ID).catch(() => undefined);
    await client
      .patchDaemonConfig({ pluginsEnabled: previousConfig.config.pluginsEnabled ?? false })
      .catch(() => undefined);
    await client.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});
