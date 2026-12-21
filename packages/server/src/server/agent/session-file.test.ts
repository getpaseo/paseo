import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { AgentManager } from "./agent-manager.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { claudeProjectDir } from "./providers/claude/project-dir.js";

test("resolves only regular files inside the selected provider's session store", async () => {
  const logger = createTestLogger();
  const cwd = await createTempDir("session-file-", { cleanup: "manual" });
  onTestFinished(() => removeTempDir(cwd));
  const configDir = join(cwd, "work-profile");
  const providers = new ProviderSnapshotManager({
    logger,
    providerOverrides: {
      pi: { enabled: true },
      omp: { enabled: true },
      codex: { enabled: true },
      work: { label: "Work", extends: "claude", env: { CLAUDE_CONFIG_DIR: configDir } },
    },
  });
  onTestFinished(() => providers.destroy());
  const state = providers.getAgentManagerProviderState();
  const manager = new AgentManager({ ...state, logger, paseoToolsEnabled: false });
  const dir = await claudeProjectDir(cwd, { configDir });
  await mkdir(dir, { recursive: true });
  const file = join(dir, "thread.jsonl");
  await writeFile(file, "");
  const handle = { provider: "work", sessionId: "thread" };
  await expect(manager.resolveSessionFile("work", handle, cwd)).resolves.toBe(file);
  for (const provider of ["pi", "omp"]) {
    const resolve = (nativeHandle: string) =>
      manager.resolveSessionFile(provider, { provider, sessionId: "thread", nativeHandle }, cwd);
    await expect(resolve(file)).resolves.toBe(file);
    await expect(resolve(dir)).resolves.toBeNull();
    await expect(resolve("thread.jsonl")).resolves.toBeNull();
  }
  expect(manager.supportsSessionFilePath("opencode")).toBe(false);
  const codex = state.clients.codex!;
  const read = vi.spyOn(codex, "resolveSessionFile").mockResolvedValue(file);
  await expect(manager.resolveSessionFile("codex", handle, cwd)).resolves.toBeNull();
  expect(read).not.toHaveBeenCalled();
  await unlink(file);
  await expect(manager.resolveSessionFile("work", handle, cwd)).resolves.toBeNull();
});
