import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, metroTest as test } from "../support/fixtures";
import {
  expectChatHistoryAttachment,
  forkMostRecentAssistantTurnToNewTab,
} from "../support/helpers/assistant-fork";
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

      const agentTabs = page.locator('[data-testid^="workspace-tab-agent_"]');
      const visibleUserMessages = page.getByTestId("user-message").filter({ visible: true });

      await test.step("a second draft carries the chat of a first agent", async () => {
        await submitMessage(page, "Hello");
        await expect(
          page.getByTestId("assistant-message").filter({ hasText: "ok:Hello" }),
        ).toBeVisible({ timeout: 60_000 });
        await forkMostRecentAssistantTurnToNewTab(page);
        await expectChatHistoryAttachment(page);
      });

      await test.step("the session shows while its provider is still starting", async () => {
        await rm(providerStarts);
        await attachComposerTestImage(page);
        await submitMessage(page, PROMPT);
        await expect(agentTabs).toHaveCount(2);
        await expectComposerEditable(page);
        await expect(page.getByTestId("user-message").filter({ hasText: PROMPT })).toBeVisible();
      });

      await test.step("the host crashes before the prompt reaches the provider", async () => {
        process.kill(await readWorkerPid(daemon), "SIGKILL");
        await writeFile(providerStarts, "");
      });

      await test.step("the prompt, its image and its chat history are back in the composer, and the app says so", async () => {
        await expect(page.getByText("It is back in the composer.")).toBeVisible({
          timeout: 75_000,
        });
        await expectComposerDraft(page, PROMPT);
        await expect(page.getByTestId("composer-image-attachment-pill")).toBeVisible();
        await expectChatHistoryAttachment(page);
        await expect(visibleUserMessages).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath("restored.png") });
      });

      await test.step("the first agent's composer does not offer that chat history", async () => {
        const chatHistory = page
          .getByRole("button", { name: "Open chat history attachment" })
          .filter({ visible: true });
        await agentTabs.first().click();
        await expect(visibleUserMessages.filter({ hasText: "Hello" })).toBeVisible();
        await expect(chatHistory).toHaveCount(0);
        await agentTabs.last().click();
        await expect(chatHistory).toHaveCount(1);
      });

      await test.step("sending it again runs it once, with the chat history", async () => {
        await submitMessage(page, PROMPT);
        await expect(
          page
            .getByTestId("assistant-message")
            .filter({ visible: true, hasText: "[User] Hello" })
            .filter({ hasText: PROMPT }),
        ).toBeVisible({ timeout: 60_000 });
        await expect(visibleUserMessages).toHaveCount(1);
      });
    } finally {
      await client.close();
      await workspace.cleanup();
    }
  } finally {
    await daemon.close();
  }
});
