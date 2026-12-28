import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("a plugin update that cannot save its source keeps the previous plugin running", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-managed-update-"));
  const repository = path.join(root, "repository");
  try {
    await mkdir(repository);
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=Paseo Tests", "-c", "user.email=paseo@example.test", ...args],
        {
          cwd: repository,
          encoding: "utf8",
        },
      ).trim();
    git("init", "-q", "-b", "main");
    const id = "managed-update-test";
    await writeFile(
      path.join(repository, "paseo-plugin.json"),
      JSON.stringify({ id, requirements: { paseo: ">=0.19.2" } }),
    );
    await writeFile(
      path.join(repository, "index.server.ts"),
      "export default function contribute() { return () => {}; }",
    );
    const clientEntry = path.join(repository, "index.client.ts");
    await writeFile(
      clientEntry,
      'export default function contribute() { return () => "before-update"; }',
    );
    git("add", ".");
    git("commit", "-qm", "Initial plugin");
    const daemon = await createTestPaseoDaemon({
      mcpEnabled: false,
      pluginsEnabled: true,
      paseoHomeRoot: path.join(root, "daemon"),
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    try {
      await client.connect();
      const installed = await client.installPluginSource({
        source: pathToFileURL(repository).href,
      });
      const readBundle = async () =>
        (await client.getPluginCatalog()).find((plugin) => plugin.id === id)?.clientBundle;
      const previousBundle = await readBundle();
      expect(previousBundle).toContain("before-update");

      await writeFile(
        clientEntry,
        'export default function contribute() { return () => "after-update"; }',
      );
      git("add", ".");
      git("commit", "-qm", "Update plugin");
      const [preview] = await client.previewPluginUpdates({
        pluginId: id,
        target: { kind: "git", ref: git("rev-parse", "HEAD") },
      });
      const proposal = preview?.proposal;
      if (!proposal) throw new Error(`Missing update proposal: ${JSON.stringify(preview)}`);

      const config = path.join(daemon.paseoHome, "config.json");
      const backup = path.join(daemon.paseoHome, "config.before-update.json");
      await rename(config, backup);
      try {
        await mkdir(config);
        expect(await client.applyPluginUpdates([proposal])).toMatchObject([
          {
            id,
            outcome: "error",
            error: expect.stringMatching(/EISDIR|illegal operation on a directory/i),
          },
        ]);
        expect(await client.listPlugins()).toContainEqual(
          expect.objectContaining({ id, path: installed.path, status: "running" }),
        );
        expect(await readBundle()).toBe(previousBundle);
        expect(await readdir(path.join(daemon.paseoHome, "plugins", id))).toEqual([
          path.basename(path.dirname(installed.path)),
        ]);
      } finally {
        await rm(config, { recursive: true, force: true });
        await rename(backup, config);
      }

      expect(await client.applyPluginUpdates([proposal])).toMatchObject([
        { id, outcome: "updated" },
      ]);
      expect(await readBundle()).toContain("after-update");
    } finally {
      await client.close();
      await daemon.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
