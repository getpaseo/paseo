import { glob, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import { connectAsOwner } from "./host-owner";
import { pluginRequirements } from "./plugin-fixture";
import type { SharedHost } from "./shared-host-chat";

const PLUGIN_ID = "scope-members";

/** Limits everyone who joins the host to the shared chat's directory, some of them to reading. */
export async function scopeMembersToSharedChat(
  host: SharedHost,
  options: { readOnly?: readonly string[] } = {},
): Promise<{ remove(): Promise<void> }> {
  const directory = await mkdtemp(path.join(tmpdir(), `paseo-${PLUGIN_ID}-`));
  const remove = () => rm(directory, { recursive: true, force: true });
  try {
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: PLUGIN_ID, requirements: pluginRequirements }),
    );
    await writeFile(
      path.join(directory, "index.server.ts"),
      `import type { PluginServerContext } from "@getpaseo/plugin/server";
const readOnly = ${JSON.stringify(options.readOnly ?? [])};
export default function contribute(server: PluginServerContext) {
  server.addHook("access.admit.before", async (_event, ctx) => ({
    type: "allow",
    scope: { pathPrefixes: [${JSON.stringify(host.agent.cwd)}] },
    ...(readOnly.includes(ctx.account.label)
      ? { permissions: ["daemon.read", "workspace.read"] }
      : {}),
  }));
  return () => {};
}
`,
    );
    const client = await connectAsOwner(host.daemon, "cid_e2e_scope_members");
    try {
      await client.patchDaemonConfig({ pluginsEnabled: true });
      await client.installDirectoryPlugin(directory);
    } finally {
      await client.close();
    }
  } catch (error) {
    await remove();
    throw error;
  }
  return { remove };
}

/** The owner sends an image to the shared chat; resolves with where the host saved it. */
export async function sendImageAsOwner(
  host: SharedHost,
  text: string,
  image: { name: string; mimeType: string; buffer: Buffer },
): Promise<string> {
  const client = await connectAsOwner(host.daemon, "cid_e2e_image_owner");
  try {
    const { file, error } = await client.uploadFile({
      fileName: image.name,
      mimeType: image.mimeType,
      bytes: image.buffer,
    });
    if (!file) throw new Error(`Host refused ${image.name}: ${error}`);
    await client.sendAgentMessage(host.agent.agentId, text, {
      attachments: [{ ...file, role: "image" }],
    });
    await client.waitForFinish(host.agent.agentId, 30_000);
    return file.path;
  } finally {
    await client.close();
  }
}

export function sentMessage(page: Page, text: string): Locator {
  return page.getByTestId("user-message").filter({ visible: true, hasText: text });
}

/** Passes once the browser has decoded an image of this width inside the locator. */
export async function expectImageLoaded(container: Locator, width: number): Promise<void> {
  await expect
    .poll(
      () =>
        container
          .locator("img")
          .evaluateAll((images) => images.map((image) => (image as HTMLImageElement).naturalWidth)),
      { timeout: 30_000 },
    )
    .toContain(width);
}

/** The bytes the host saved for the only upload with this file name. */
export async function readSavedUpload(host: SharedHost, fileName: string): Promise<Buffer> {
  const matches: string[] = [];
  const uploads = path.join(host.daemon.paseoHome, "uploads");
  for await (const match of glob(`*/${fileName}`, { cwd: uploads })) matches.push(match);
  expect(matches).toHaveLength(1);
  return readFile(path.join(uploads, matches[0]));
}
