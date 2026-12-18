import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonConfigStore } from "../daemon-config-store.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { PluginService } from "./index.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("PluginService POSIX-only", () => {
  // Inspects POSIX process table (`ps -axo ppid=,stat=,command=`) for zombie/lingering children.
  it("reaps compiler children after starting and reloading a client-only directory plugin", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-reaping-"));
    roots.push(directory);
    const id = "client-only-reaping";
    await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id }));
    await writeFile(
      path.join(directory, "index.client.ts"),
      "export default function contribute() {}",
    );
    const store = new DaemonConfigStore(directory, {
      mcp: { injectIntoAgents: true },
      browserTools: { enabled: false },
      providers: {},
      metadataGeneration: { providers: [] },
      autoArchiveAfterMerge: false,
      enableTerminalAgentHooks: false,
      appendSystemPrompt: "",
      pluginsEnabled: true,
      plugins: { [id]: { source: "directory", path: directory } },
    });
    const service = new PluginService(pino({ level: "silent" }), store, "0.4.0", {
      builtinPlugins: new BuiltinPluginLoader(directory, []),
    });
    const compilerChildren = () =>
      execFileSync("ps", ["-axo", "ppid=,stat=,command="], { encoding: "utf8" })
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => {
          const [parent, state, ...command] = line.split(/\s+/);
          return (
            parent === String(process.pid) &&
            (state?.startsWith("Z") || /esbuild|compiler-worker/.test(command.join(" ")))
          );
        });
    try {
      await service.start();
      expect(service.catalog()[0]?.id).toBe(id);
      await expect.poll(compilerChildren, { timeout: 5_000 }).toEqual([]);
      await service.reloadPlugin(id);
      expect(service.catalog()[0]?.id).toBe(id);
      await expect.poll(compilerChildren, { timeout: 5_000 }).toEqual([]);
    } finally {
      await service.stopAllPlugins();
    }
  }, 20_000);
});
