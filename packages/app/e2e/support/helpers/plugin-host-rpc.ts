import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Page } from "../fixtures";
import { gotoAppShell } from "./app";
import { addConnectedHostAndReload } from "./hosts";
import { startIsolatedHostDaemon } from "./isolated-host-daemon";
import { connectNewWorkspaceDaemonClient } from "./new-workspace";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { pluginRequirements } from "./plugin-fixture";
import { showScreenOnHost } from "./plugin-shortcuts";

const id = "host-rpc";

const rpcSource = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
export const whoami = defineRpc({ name: "whoami", input: z.object({}), output: z.object({ name: z.string() }) });`;

const clientSource = `import { whoami } from "./shared/rpc";
import { useState } from "react";
import { View, Text, Pressable } from "react-native";
export default function contribute(client) {
  function Surface({ host: surfaceHost }) {
    const [hosts, setHosts] = useState([]);
    const [result, setResult] = useState("");
    async function call(host) {
      try {
        const { name } = await client.rpc(whoami, {}, host === undefined ? undefined : { host });
        setResult("Answered by " + name);
      } catch (error) { setResult(error.message); }
    }
    return <View>
      <Text>{"Surface host:" + surfaceHost.label}</Text>
      <Pressable accessibilityRole="button" onPress={() => setHosts(client.hosts())}><Text>List hosts</Text></Pressable>
      {hosts.map(host => <View key={host.id}>
        <Text>{host.label + ":" + (host.connected ? "connected" : "disconnected") + ":" + (host.isThisDevice ? "this-device" : "other-device")}</Text>
        <Pressable accessibilityRole="button" onPress={() => call(host.id)}><Text>{"Call " + host.label}</Text></Pressable>
      </View>)}
      <Pressable accessibilityRole="button" onPress={() => call()}><Text>Call default</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => call("missing")}><Text>Call missing</Text></Pressable>
      <Text>{result}</Text>
    </View>;
  }
  client.addSurface("main", Surface);
  client.addSidebarItem({ id: "main", title: "Host RPC", icon: "Server", surface: "main" });
  return () => {};
}`;

/** One plugin id on two hosts; each host's server answers with its own name. */
async function writePlugin(directory: string, name: string): Promise<void> {
  await mkdir(path.join(directory, "shared"), { recursive: true });
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: pluginRequirements }),
  );
  await writeFile(path.join(directory, "shared/rpc.ts"), rpcSource);
  await writeFile(
    path.join(directory, "index.server.ts"),
    `import { whoami } from "./shared/rpc"; export default function contribute(server) { server.handle(whoami, async () => ({ name: ${JSON.stringify(name)} })); return () => {}; }`,
  );
  await writeFile(path.join(directory, "index.client.tsx"), clientSource);
}

async function openHostRpc(page: Page) {
  await page.getByRole("button", { name: "Host RPC", exact: true }).first().click();
}

export async function installHostRpcScenario(page: Page) {
  const primaryDirectory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-host-rpc-a-"));
  const secondaryDirectory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-host-rpc-b-"));
  const primary = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const secondary = await startIsolatedHostDaemon("plugin-host-rpc-secondary");
  const remote = await connectNewWorkspaceDaemonClient({
    port: secondary.port,
    ownProjects: false,
  });
  const previous = await primary.getDaemonConfig();
  let secondaryOpen = true;
  async function close() {
    if (secondaryOpen) {
      await remote.close().catch(() => undefined);
      await secondary.close();
    }
    await primary.removePlugin(id).catch(() => undefined);
    await primary.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false });
    await primary.close();
    await rm(primaryDirectory, { recursive: true, force: true });
    await rm(secondaryDirectory, { recursive: true, force: true });
  }
  try {
    await writePlugin(primaryDirectory, "Primary");
    await writePlugin(secondaryDirectory, "Secondary");
    await primary.patchDaemonConfig({ pluginsEnabled: true });
    await primary.installDirectoryPlugin(primaryDirectory);
    await remote.patchDaemonConfig({ pluginsEnabled: true });
    await remote.installDirectoryPlugin(secondaryDirectory);
    await gotoAppShell(page);
    await approveClientPluginsInUi(page, [id]);
    await addConnectedHostAndReload(page, {
      serverId: secondary.serverId,
      label: "Secondary",
      port: secondary.port,
      primaryLabel: "Primary",
    });
    await approveClientPluginsInUi(page, [id]);
    await openHostRpc(page);
    // Render the surface from the primary installation, so disconnecting the secondary host
    // leaves it mounted.
    await showScreenOnHost(page, "Primary");
    await expect(
      page.getByText("Surface host:Primary", { exact: true }).filter({ visible: true }),
    ).toBeVisible();
  } catch (error) {
    await close();
    throw error;
  }

  async function listHosts() {
    await page.getByRole("button", { name: "List hosts", exact: true }).click();
  }

  return {
    serverId: secondary.serverId,
    close,
    async expectHosts(lines: readonly string[]) {
      await expect
        .poll(
          async () => {
            await listHosts();
            const found = await Promise.all(
              lines.map((line) =>
                page.getByText(line, { exact: true }).filter({ visible: true }).count(),
              ),
            );
            return found.every((count) => count > 0);
          },
          { timeout: 30_000 },
        )
        .toBe(true);
    },
    async call(target: string, result: string) {
      await page.getByRole("button", { name: `Call ${target}`, exact: true }).click();
      await expect(page.getByText(result, { exact: true }).filter({ visible: true })).toBeVisible();
    },
    async disconnectSecondary() {
      secondaryOpen = false;
      await remote.close().catch(() => undefined);
      await secondary.close();
    },
  };
}
