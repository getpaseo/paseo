import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { createPluginTestService } from "./test-fixtures/plugin-service-harness.js";

describe.skipIf(process.platform === "win32")("PluginService POSIX-only", () => {
  // Inspects POSIX process table (`ps -axo ppid=,stat=,command=`) for zombie/lingering children.
  it("reaps compiler children after starting and reloading a client-only directory plugin", async () => {
    const directory = await createTempDir("paseo-plugin-reaping-");
    const id = "client-only-reaping";
    await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id }));
    await writeFile(
      path.join(directory, "index.client.ts"),
      "export default function contribute() {}",
    );
    const service = createPluginTestService(
      directory,
      { [id]: { source: "directory", path: directory } },
      { builtinPlugins: new BuiltinPluginLoader(directory, []) },
    );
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
