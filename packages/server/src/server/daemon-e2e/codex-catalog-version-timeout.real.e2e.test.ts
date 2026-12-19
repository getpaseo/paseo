import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { createDaemonTestContext } from "../test-utils/index.js";

test.skipIf(process.platform === "win32")(
  "the Codex catalog offers Auto-review after a startup version timeout",
  async () => {
    const artifacts = path.resolve("../../.artifacts");
    await mkdir(artifacts, { recursive: true });
    const root = await mkdtemp(path.join(artifacts, "codex-catalog-"));
    const wrapper = path.join(root, "codex-wrapper.sh");
    try {
      await writeFile(
        wrapper,
        `marker=$1
shift
if [ "$#" -eq 1 ] && [ "$1" = "--version" ] && [ ! -e "$marker" ]; then
  touch "$marker"
  exec sleep 8
fi
exec codex "$@"
`,
      );
      const context = await createDaemonTestContext({
        paseoHomeRoot: path.join(root, "home"),
        providerOverrides: {
          codex: { command: ["sh", wrapper, path.join(root, "version-started")] },
        },
        desktopManaged: true,
        agentClients: {},
      });
      try {
        const readCodex = async () =>
          (await context.client.getProvidersSnapshot()).entries.find(
            (entry) => entry.provider === "codex",
          );
        await expect
          .poll(async () => (await readCodex())?.status, { timeout: 15_000 })
          .toBe("ready");
        const initial = await readCodex();
        const cached = await readCodex();
        await context.client.getProviderDiagnostic("codex");
        const refreshed = await readCodex();

        expect(refreshed).toMatchObject({
          status: "ready",
          modes: expect.arrayContaining([expect.objectContaining({ id: "auto-review" })]),
        });
        expect(cached?.modes).toEqual(initial?.modes);
        expect(initial).toMatchObject({
          status: "ready",
          modes: expect.arrayContaining([expect.objectContaining({ id: "auto-review" })]),
        });
      } finally {
        await context.cleanup();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);
