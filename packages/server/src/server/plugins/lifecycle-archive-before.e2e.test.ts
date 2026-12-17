import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";

import { ProjectRemoveBlockedError } from "@getpaseo/client/internal/daemon-client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";

import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const roots: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writePlugin(input: { id: string; name?: string; source: string }): string {
  const directory = makeTempDir(`paseo-${input.id}-`);
  writeFileSync(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: input.id,
      ...(input.name ? { name: input.name } : {}),
      requirements: { paseo: ">=0.14.0" },
    }),
  );
  writeFileSync(path.join(directory, "index.server.ts"), input.source);
  return directory;
}

// Logs each archive hook call so a test can tell which hooks ran.
function guardPluginSource(body: string): string {
  return `
export default function contribute(server) {
  server.addHook("workspace.archive.before", async ({ workspace }, { signal }) => {
    console.log(JSON.stringify({ hook: "workspace.archive.before", workspaceId: workspace.id }));
    ${body}
  });
  server.addHook("workspace.archive.after", async ({ workspace }) => {
    console.log(JSON.stringify({ hook: "workspace.archive.after", workspaceId: workspace.id }));
  });
  return () => {};
}`;
}

async function startDaemon(): Promise<{ daemon: TestPaseoDaemon; client: DaemonClient }> {
  const daemon = await createTestPaseoDaemon();
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    capabilities: {
      [CLIENT_CAPS.workspaceArchiveWarnings]: true,
      [CLIENT_CAPS.projectlessWorkspaces]: true,
    },
  });
  cleanups.push(async () => {
    await client.close();
    await daemon.close();
  });
  await client.connect();
  await client.patchDaemonConfig({ pluginsEnabled: true });
  return { daemon, client };
}

async function createDirectoryWorkspace(client: DaemonClient): Promise<string> {
  const created = await client.createWorkspace({
    source: { kind: "directory", path: makeTempDir("paseo-archive-before-ws-") },
  });
  expect(created.error).toBeNull();
  return created.workspace!.id;
}

async function hookCalls(client: DaemonClient, pluginId: string, hook: string): Promise<string[]> {
  const logs = await client.getPluginLogs(pluginId);
  return logs
    .filter((entry) => entry.message.startsWith(`{"hook":"${hook}"`))
    .map((entry) => JSON.parse(entry.message).workspaceId);
}

async function activeWorkspaceIds(client: DaemonClient): Promise<string[]> {
  return (await client.fetchWorkspaces()).entries.map((entry) => entry.id);
}

test("plugin warnings block a non-forced archive, show in inspect, and force skips the hook", async () => {
  const { client } = await startDaemon();
  await client.installDirectoryPlugin(
    writePlugin({
      id: "preview-guard",
      name: "Preview Guard",
      source: guardPluginSource(`
    return {
      warnings: [{ code: "preview.live", message: "Preview " + workspace.id + " is live and will be shut down." }],
    };`),
    }),
  );
  const workspaceId = await createDirectoryWorkspace(client);
  const expectedWarning = {
    code: "preview.live",
    message: `Preview ${workspaceId} is live and will be shut down.`,
    plugin: { id: "preview-guard", name: "Preview Guard" },
  };

  const inspected = await client.inspectWorkspaceArchive([workspaceId]);
  expect(inspected.results).toEqual([{ workspaceId, warnings: [expectedWarning], error: null }]);

  const blocked = await client.archiveWorkspace(workspaceId);
  expect(blocked.archivedAt).toBeNull();
  expect(blocked.error).toBe(`Preview Guard: ${expectedWarning.message}`);
  expect(blocked.warnings).toEqual([expectedWarning]);
  expect(await activeWorkspaceIds(client)).toContain(workspaceId);
  expect(await hookCalls(client, "preview-guard", "workspace.archive.before")).toEqual([
    workspaceId,
    workspaceId,
  ]);

  const forced = await client.archiveWorkspace(workspaceId, undefined, { force: true });
  expect(forced.error).toBeNull();
  expect(forced.archivedAt).toBeTruthy();
  expect(await activeWorkspaceIds(client)).not.toContain(workspaceId);
  await expect
    .poll(() => hookCalls(client, "preview-guard", "workspace.archive.after"))
    .toEqual([workspaceId]);
  // Inspect and the blocked archive each called `before`; the forced archive did not.
  expect(await hookCalls(client, "preview-guard", "workspace.archive.before")).toEqual([
    workspaceId,
    workspaceId,
  ]);
}, 60_000);

test("plugin workspace.archive.before warning blocks non-forced project.remove.request, and force skips the hook", async () => {
  const { client } = await startDaemon();
  await client.installDirectoryPlugin(
    writePlugin({
      id: "project-guard",
      name: "Project Guard",
      source: guardPluginSource(`
    return {
      warnings: [{ code: "preview.live", message: "Preview for " + workspace.id + " is active." }],
    };`),
    }),
  );

  const projectDir = makeTempDir("paseo-archive-before-project-");
  const created = await client.createWorkspace({
    source: { kind: "directory", path: projectDir },
  });
  expect(created.error).toBeNull();
  const workspaceId = created.workspace!.id;
  const projectId = created.workspace!.projectId!;

  await expect(client.removeProject(projectId)).rejects.toSatisfy((error: unknown) => {
    expect(error).toBeInstanceOf(ProjectRemoveBlockedError);
    const blockedError = error as ProjectRemoveBlockedError;
    expect(blockedError.blocked).toEqual([
      {
        workspaceId,
        warnings: [
          {
            code: "preview.live",
            message: `Preview for ${workspaceId} is active.`,
            plugin: { id: "project-guard", name: "Project Guard" },
          },
        ],
      },
    ]);
    return true;
  });

  expect((await client.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(true);
  expect(await activeWorkspaceIds(client)).toContain(workspaceId);
  expect(await hookCalls(client, "project-guard", "workspace.archive.before")).toEqual([
    workspaceId,
  ]);

  const removed = await client.removeProject(projectId, { force: true });
  expect(removed.removedWorkspaceIds).toContain(workspaceId);
  expect((await client.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(false);
  expect(await activeWorkspaceIds(client)).not.toContain(workspaceId);
  // Forced removal skipped workspace.archive.before.
  expect(await hookCalls(client, "project-guard", "workspace.archive.before")).toEqual([
    workspaceId,
  ]);
}, 60_000);

test("a throwing or invalid plugin check becomes an overridable check_failed warning", async () => {
  const { client } = await startDaemon();
  await client.installDirectoryPlugin(
    writePlugin({
      id: "broken-guard",
      name: "Broken Guard",
      source: guardPluginSource(`throw new Error("preview service unreachable");`),
    }),
  );
  await client.installDirectoryPlugin(
    writePlugin({
      id: "invalid-guard",
      source: guardPluginSource(`return { warnings: "not a list" };`),
    }),
  );
  const workspaceId = await createDirectoryWorkspace(client);

  const inspected = await client.inspectWorkspaceArchive([workspaceId]);
  expect(inspected.results[0]?.error).toBeNull();
  expect(inspected.results[0]?.warnings).toEqual(
    expect.arrayContaining([
      {
        code: "check_failed",
        message: "Couldn't check this workspace: preview service unreachable",
        plugin: { id: "broken-guard", name: "Broken Guard" },
      },
      {
        code: "check_failed",
        message: expect.stringContaining("invalid result"),
        plugin: { id: "invalid-guard", name: "invalid-guard" },
      },
    ]),
  );
  expect(inspected.results[0]?.warnings).toHaveLength(2);

  const blocked = await client.archiveWorkspace(workspaceId);
  expect(blocked.archivedAt).toBeNull();
  expect(blocked.warnings?.map((warning) => warning.code)).toEqual([
    "check_failed",
    "check_failed",
  ]);
  expect(await activeWorkspaceIds(client)).toContain(workspaceId);

  const forced = await client.archiveWorkspace(workspaceId, undefined, { force: true });
  expect(forced.error).toBeNull();
  expect(forced.archivedAt).toBeTruthy();
}, 60_000);

test("plugins check in parallel and their warnings add up", async () => {
  const { client } = await startDaemon();
  const rendezvous = makeTempDir("paseo-archive-rendezvous-");
  // Each check waits for the other to start, so checks run one at a time would never finish.
  const meetSource = (self: string, other: string) =>
    guardPluginSource(`
    const { existsSync, writeFileSync } = await import("node:fs");
    const { setTimeout } = await import("node:timers/promises");
    writeFileSync(${JSON.stringify(path.join(rendezvous, self))}, "");
    while (!existsSync(${JSON.stringify(path.join(rendezvous, other))})) {
      await setTimeout(20, undefined, { signal });
    }
    return { warnings: [{ message: "${self} is busy." }] };`);
  await client.installDirectoryPlugin(writePlugin({ id: "alpha", source: meetSource("a", "b") }));
  await client.installDirectoryPlugin(writePlugin({ id: "beta", source: meetSource("b", "a") }));
  const workspaceId = await createDirectoryWorkspace(client);

  const blocked = await client.archiveWorkspace(workspaceId);
  expect(blocked.archivedAt).toBeNull();
  expect(blocked.warnings).toEqual(
    expect.arrayContaining([
      { message: "a is busy.", plugin: { id: "alpha", name: "alpha" } },
      { message: "b is busy.", plugin: { id: "beta", name: "beta" } },
    ]),
  );
  expect(blocked.warnings).toHaveLength(2);
}, 25_000);

test("a client without workspace_archive_warnings is still blocked by a plugin warning", async () => {
  const { daemon, client } = await startDaemon();
  await client.installDirectoryPlugin(
    writePlugin({
      id: "preview-guard",
      source: guardPluginSource(`return { warnings: [{ message: "Preview is live." }] };`),
    }),
  );
  const workspaceId = await createDirectoryWorkspace(client);
  const legacy = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  cleanups.push(() => legacy.close());
  await legacy.connect();

  const blocked = await legacy.archiveWorkspace(workspaceId);
  expect(blocked.archivedAt).toBeNull();
  expect(blocked.error).toBe("preview-guard: Preview is live.");
  expect(await activeWorkspaceIds(client)).toContain(workspaceId);
}, 60_000);

test("a plugin archives through the SDK with structured warnings and force", async () => {
  const { client } = await startDaemon();
  await client.installDirectoryPlugin(
    writePlugin({
      id: "archiver",
      source: `
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
const archive = defineRpc({
  name: "archive",
  input: z.object({ workspaceId: z.string(), force: z.boolean() }),
  output: z.unknown(),
});
export default function contribute(server) {
  server.handle(archive, ({ workspaceId, force }, { paseo }) =>
    paseo.workspaces.archive(workspaceId, { force }),
  );
  return () => {};
}`,
    }),
  );
  const created = await client.createWorkspace({ source: { kind: "managed_directory" } });
  const workspaceId = created.workspace!.id;
  const directory = created.workspace!.workspaceDirectory;
  mkdirSync(path.join(directory, "src"));
  writeFileSync(path.join(directory, "src", "app.ts"), "keep\n");

  // The plugin's connection advertises archive warnings, so it gets the built-in checks.
  const blocked = (await client.invokePluginRpc("archiver", "archive", {
    workspaceId,
    force: false,
  })) as { archivedAt: string | null; warnings?: Array<{ code?: string }> };
  expect(blocked.archivedAt).toBeNull();
  expect(blocked.warnings?.map((warning) => warning.code)).toEqual(["directory.not_empty"]);
  expect(await activeWorkspaceIds(client)).toContain(workspaceId);

  const forced = (await client.invokePluginRpc("archiver", "archive", {
    workspaceId,
    force: true,
  })) as { archivedAt: string | null; error: string | null };
  expect(forced.error).toBeNull();
  expect(forced.archivedAt).toBeTruthy();
  expect(await activeWorkspaceIds(client)).not.toContain(workspaceId);
}, 60_000);
