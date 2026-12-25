import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Page } from "../fixtures";
import { gotoAppShell } from "./app";
import { addConnectedHostAndReload } from "./hosts";
import { startIsolatedHostDaemon } from "./isolated-host-daemon";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { pluginRequirements, withInstalledPreparedPlugins } from "./plugin-fixture";
import { parseWsJsonFrame } from "./ws-frames";

const id = "host-clients";
const contract = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const identify = defineRpc({ name: "host.identify", input: z.object({}), output: z.object({ host: z.string() }) });`;
const source = `import { useHosts, getPaseoClient, useHostRpc, usePaseo } from "@getpaseo/plugin/client";
import { identify } from "./shared/rpc";
import { useState } from "react";
import { View, Text, Pressable } from "react-native";
export default function contribute(plugin) {
  function Surface() {
    const hosts = useHosts();
    const selected = usePaseo();
    const identifyHost = useHostRpc(identify);
    const [result, setResult] = useState("");
    const [subscriptionId, setSubscriptionId] = useState("");
    async function read(serverId) {
      setResult("Loading");
      try {
        const client = serverId ? getPaseoClient(serverId) : selected;
        const { subscriptionId } = await client.agents.list({ subscribe: {} });
        setSubscriptionId(subscriptionId);
        const { config } = await client.config.get();
        setResult((serverId || "selected") + ":plugins=" + Boolean(config.pluginsEnabled));
      } catch (error) { setResult(error.message); }
    }
    async function identifyOnHost(serverId) {
      try { setResult((await identifyHost(serverId, {})).host); }
      catch (error) { setResult(error.message); }
    }
    async function disposeHost(serverId) {
      await getPaseoClient(serverId).dispose();
      setResult("Disposed:" + serverId);
    }
    return <View>
      {hosts.map(host => <View key={host.serverId}>
        <Text>{host.label + ":" + host.status}</Text>
        <Pressable accessibilityRole="button" onPress={() => identifyOnHost(host.serverId)}><Text>{"Identify " + host.label}</Text></Pressable>
        <Pressable accessibilityRole="button" onPress={() => disposeHost(host.serverId)}><Text>{"Dispose " + host.label}</Text></Pressable>
        <Pressable accessibilityRole="button" onPress={() => read(host.serverId)}><Text>{"Read " + host.label}</Text></Pressable>
      </View>)}
      <Pressable accessibilityRole="button" onPress={() => read()}><Text>Read selected</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => read("missing")}><Text>Read missing</Text></Pressable>
      <Text>{result}</Text>
      <Text>{"Agents subscription:" + subscriptionId}</Text>
    </View>;
  }
  plugin.addSurface("main", Surface);
  plugin.addSidebarItem({ id: "main", title: "Host clients", icon: "Server", surface: "main" });
  return () => {};
}`;

function observeSubscriptionReleases(page: Page, port: number) {
  const released = new Set<string>();
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).port !== String(port)) return;
    socket.on("framesent", ({ payload }) => {
      const frame = parseWsJsonFrame<{
        type?: unknown;
        message?: { type?: unknown; subscriptionId?: string };
      }>(payload);
      if (
        frame?.type === "session" &&
        frame.message?.type === "subscription.release.request" &&
        typeof frame.message.subscriptionId === "string"
      )
        released.add(frame.message.subscriptionId);
    });
  });
  return { has: (subscriptionId: string) => released.has(subscriptionId) };
}

export async function openHostClients(page: Page) {
  await page.getByRole("button", { name: "Host clients", exact: true }).click();
}
export async function readHost(page: Page, label: string, result: string) {
  await page.getByRole("button", { name: `Read ${label}`, exact: true }).click();
  await expect(page.getByText(result, { exact: true }).filter({ visible: true })).toBeVisible();
}

export async function withHostClientsScenario(
  page: Page,
  run: (hosts: {
    serverId: string;
    identify(label: string, result: string): Promise<void>;
    installSecondaryPlugin(): Promise<void>;
    expectOnline: () => Promise<void>;
    reloadAndExpectObservationReleased: () => Promise<void>;
    disposeSecondaryAndExpectObservationReleased: () => Promise<void>;
    restartSecondary: () => Promise<void>;
    disconnectSecondary: () => Promise<void>;
    useCompactLayout: () => Promise<void>;
  }) => Promise<void>,
) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-hosts-"));
  async function prepare(label: string) {
    const pluginPath = path.join(directory, label);
    await mkdir(path.join(pluginPath, "shared"), { recursive: true });
    await writeFile(
      path.join(pluginPath, "paseo-plugin.json"),
      JSON.stringify({ id, requirements: pluginRequirements }),
    );
    await writeFile(path.join(pluginPath, "index.client.tsx"), source);
    await writeFile(path.join(pluginPath, "shared/rpc.ts"), contract);
    await writeFile(
      path.join(pluginPath, "index.server.ts"),
      `import { identify } from "./shared/rpc";
export default function contribute(server) {
  server.handle(identify, async () => ({ host: ${JSON.stringify(label + " RPC")} }));
  return () => {};
}`,
    );
    return pluginPath;
  }
  try {
    await withInstalledPreparedPlugins(
      [{ id, directory: await prepare("Primary") }],
      async ({ client: primary }) => {
        const secondary = await startIsolatedHostDaemon("plugin-hosts-secondary");
        const remote = await connectNewWorkspaceDaemonClient({
          port: secondary.port,
          ownProjects: false,
        });
        const releases = observeSubscriptionReleases(page, secondary.port);
        try {
          await remote.patchDaemonConfig({ pluginsEnabled: false });
          await gotoAppShell(page);
          await approveClientPluginsInUi(page, [id]);
          await openHostClients(page);
          await addConnectedHostAndReload(page, {
            serverId: secondary.serverId,
            label: "Secondary",
            port: secondary.port,
            primaryLabel: "Primary",
          });
          await openHostClients(page);

          async function expectObservationReleased(action: () => Promise<unknown>) {
            const text = await page
              .getByText(/^Agents subscription:/)
              .filter({ visible: true })
              .innerText();
            const subscriptionId = text.slice("Agents subscription:".length);
            expect(subscriptionId).not.toBe("");
            expect(releases.has(subscriptionId)).toBe(false);
            await action();
            await expect.poll(() => releases.has(subscriptionId)).toBe(true);
          }

          await run({
            serverId: secondary.serverId,
            async identify(label: string, result: string) {
              await page.getByRole("button", { name: `Identify ${label}`, exact: true }).click();
              await expect(
                page.getByText(result, { exact: true }).filter({ visible: true }),
              ).toBeVisible();
            },
            async installSecondaryPlugin() {
              await remote.patchDaemonConfig({ pluginsEnabled: true });
              await remote.installDirectoryPlugin(await prepare("Secondary"));
              await approveClientPluginsInUi(page, [id]);
            },
            async expectOnline() {
              await expect(
                page.getByText("Primary:online", { exact: true }).filter({ visible: true }),
              ).toBeVisible();
              await expect(
                page.getByText("Secondary:online", { exact: true }).filter({ visible: true }),
              ).toBeVisible({ timeout: 30_000 });
            },
            reloadAndExpectObservationReleased: () =>
              expectObservationReleased(() => primary.reloadPlugin(id)),
            async disposeSecondaryAndExpectObservationReleased() {
              await expectObservationReleased(() =>
                page
                  .getByRole("button", {
                    name: "Dispose Secondary",
                    exact: true,
                  })
                  .click(),
              );
              await expect(
                page
                  .getByText(`Disposed:${secondary.serverId}`, { exact: true })
                  .filter({ visible: true }),
              ).toBeVisible();
            },
            restartSecondary: () => secondary.restart(),
            async disconnectSecondary() {
              await secondary.close();
              await expect(
                page.getByText(/^Secondary:(offline|error|connecting)$/).filter({ visible: true }),
              ).toBeVisible();
            },
            useCompactLayout: () => page.setViewportSize({ width: 390, height: 844 }),
          });
        } finally {
          await remote.close().catch(() => undefined);
          await secondary.close();
        }
      },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
