import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, metroTest as test } from "../support/fixtures";
import {
  attachComposerTestImage,
  expectComposerDraft,
  expectComposerEditable,
  submitMessage,
} from "../support/helpers/composer";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { readWorkerPid } from "../support/helpers/daemon-lifecycle";
import { buildCreateAgentPreferences, buildSeededHost } from "../support/helpers/daemon-registry";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { seedWorkspace } from "../support/helpers/seed-client";
import { createAgentTabFromMenu } from "../support/helpers/workspace-tabs";

const PROVIDER = "slow-acp";
const PROMPT = "Build the thing";
const FAKE_AGENT = path.resolve(
  __dirname,
  "../../../server/src/server/agent/providers/test-utils/fake-acp-agent.mjs",
);

test("a first prompt the host loses in a crash goes back to the new session's composer", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  // The provider answers session/new only while this file exists.
  const providerStarts = testInfo.outputPath("provider-starts");
  await writeFile(providerStarts, "");
  const daemon = await startIsolatedHostDaemon(`srv_handover_${randomUUID()}`, {
    config: {
      agents: {
        providers: {
          [PROVIDER]: {
            extends: "acp",
            label: "Slow ACP",
            command: [
              process.execPath,
              FAKE_AGENT,
              JSON.stringify({ newSession: { holdUntil: providerStarts }, echo: true }),
            ],
            models: [{ id: "slow-model", label: "Slow model", isDefault: true }],
          },
        },
      },
    },
  });
  try {
    const workspace = await seedWorkspace({ repoPrefix: "handover-crash-", port: daemon.port });
    const client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "handover-crash",
      port: daemon.port,
    });
    try {
      await page.addInitScript(
        ({ host, preferences }) => {
          localStorage.setItem("@paseo:e2e", "1");
          localStorage.setItem("@paseo:daemon-registry", JSON.stringify([host]));
          localStorage.setItem("@paseo:create-agent-preferences", JSON.stringify(preferences));
        },
        {
          host: buildSeededHost({
            serverId: daemon.serverId,
            endpoint: `127.0.0.1:${daemon.port}`,
            nowIso: new Date().toISOString(),
          }),
          preferences: {
            ...buildCreateAgentPreferences(),
            provider: PROVIDER,
          },
        },
      );
      await page.goto(buildHostWorkspaceRoute(daemon.serverId, workspace.workspaceId));
      await createAgentTabFromMenu(page);
      // Creating an agent waits for the provider's catalog, which opens a session of its own.
      await expect
        .poll(
          async () => {
            const { entries } = await client.getProvidersSnapshot({ cwd: workspace.repoPath });
            return entries.find((entry) => entry.provider === PROVIDER)?.status;
          },
          { timeout: 30_000 },
        )
        .toBe("ready");
      await expect(page.getByText("Slow model").filter({ visible: true }).first()).toBeVisible({
        timeout: 30_000,
      });

      await test.step("the session shows while its provider is still starting", async () => {
        await rm(providerStarts);
        await attachComposerTestImage(page);
        await submitMessage(page, PROMPT);
        await expect(page.locator('[data-testid^="workspace-tab-agent_"]').first()).toBeVisible();
        await expectComposerEditable(page);
        await expect(page.getByTestId("user-message").filter({ hasText: PROMPT })).toBeVisible();
      });

      await test.step("the host crashes before the prompt reaches the provider", async () => {
        process.kill(await readWorkerPid(daemon), "SIGKILL");
        await writeFile(providerStarts, "");
      });

      await test.step("the prompt and its image are back in the composer, and the app says so", async () => {
        await expect(page.getByText("Your first message was not sent.")).toBeVisible({
          timeout: 75_000,
        });
        await expectComposerDraft(page, PROMPT);
        await expect(page.getByTestId("composer-image-attachment-pill")).toBeVisible();
        await expect(page.getByTestId("user-message")).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath("restored.png") });
      });

      await test.step("sending it again runs it once", async () => {
        await submitMessage(page, PROMPT);
        await expect(
          page.getByTestId("assistant-message").filter({ hasText: `ok:${PROMPT}` }),
        ).toBeVisible({ timeout: 60_000 });
        await expect(page.getByTestId("user-message")).toHaveCount(1);
      });
    } finally {
      await client.close();
      await workspace.cleanup();
    }
  } finally {
    await daemon.close();
  }
});
