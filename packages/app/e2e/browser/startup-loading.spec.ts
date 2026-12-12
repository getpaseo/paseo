import { expect, metroTest, test } from "../support/fixtures";
import { startMetroServer } from "../support/global-setup";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { startupScenario } from "../support/helpers/startup-dsl";

// Module evaluation recording traps Metro's dev-mode `__d(factory, id, deps, path)`.
// When the suite serves a pre-built static web export (`E2E_WEB_DIST_DIR`), start Metro
// on demand for the two module-budget checks only.
const devBundleTest = test.extend<object, { devMetroOrigin: string }>({
  devMetroOrigin: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires destructuring for fixture dependency discovery.
    async ({}, provide) => {
      if (!process.env.E2E_WEB_DIST_DIR?.trim()) {
        await provide(`http://localhost:${process.env.E2E_METRO_PORT}`);
        return;
      }
      const metro = await startMetroServer({ warm: true, includeLazyChunks: false });
      try {
        await provide(`http://localhost:${metro.port}`);
      } finally {
        await metro.close();
      }
    },
    { scope: "worker" },
  ],
  e2eDaemonEnvironment: [
    async ({ devMetroOrigin }, provide) => {
      await provide(
        process.env.E2E_WEB_DIST_DIR?.trim() ? { PASEO_CORS_ORIGINS: devMetroOrigin } : {},
      );
    },
    { scope: "worker" },
  ],
  baseURL: async ({ devMetroOrigin }, provide) => {
    await provide(devMetroOrigin);
  },
});

const devBundleMetroTest = metroTest.extend<object, { devMetroOrigin: string }>({
  devMetroOrigin: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires destructuring for fixture dependency discovery.
    async ({}, provide) => {
      if (!process.env.E2E_WEB_DIST_DIR?.trim()) {
        await provide(`http://localhost:${process.env.E2E_METRO_PORT}`);
        return;
      }
      const metro = await startMetroServer({ warm: true, includeLazyChunks: false });
      try {
        await provide(`http://localhost:${metro.port}`);
      } finally {
        await metro.close();
      }
    },
    { scope: "worker" },
  ],
  baseURL: async ({ devMetroOrigin }, provide) => {
    await provide(devMetroOrigin);
  },
});

// Modules the Metro dev bundle has evaluated when the first screen is visible, set 10% above
// the measured count (Welcome 3,985; restored chat 4,725). Before inline requires both screens
// evaluated 6,167. A failure means startup now evaluates code the first screen does not
// render: find what pulled it in before raising the budget.
const WELCOME_MODULE_BUDGET = 4_380;
const RESTORED_CHAT_MODULE_BUDGET = 5_200;

const MERMAID_RUNTIME = /mermaid\/runtime\/html\.gen\.ts$/;
// The Markdown renderer's KaTeX loader (`web/katex.js`) and the runtime it imports (`katex.mjs`).
const KATEX = /\/katex\.m?js$/;

const PLAIN_TEXT_REPLY_PROMPT = "Emit 1 assistant messages before synthetic user message.";
const PLAIN_TEXT_REPLY = "Synthetic pre-echo message 1";

test.describe("Startup loading presentation", () => {
  test("mobile reconnect preserves the saved host shell", async ({ page }) => {
    const startup = await startupScenario(page)
      .withMobileViewport()
      .withSavedHost({
        serverId: "srv_unreachable_mobile",
        label: "Dev",
        endpoint: "127.0.0.1:45678",
      })
      .openRoot();

    await startup.expectsSavedHostShell({ serverId: "srv_unreachable_mobile", label: "Dev" });
    await startup.expectsNoSavedHostErrorStatus();
    await startup.expectsNoLocalServerStartupCopy();
  });

  devBundleTest("a returning user's restored chat loads only what it renders", async ({ page }) => {
    devBundleTest.setTimeout(180_000);
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "startup-budget-",
      title: "Startup budget chat",
      initialPrompt: PLAIN_TEXT_REPLY_PROMPT,
    });
    try {
      await openAgentRoute(page, agent);
      await expect(page.getByText(PLAIN_TEXT_REPLY, { exact: true })).toBeVisible();

      const startup = await startupScenario(page).withModuleEvaluationRecording().openRoot();

      await startup.expectsRestoredChat(PLAIN_TEXT_REPLY);
      await startup.expectsFirstScreenEvaluatedAtMost(RESTORED_CHAT_MODULE_BUDGET);
      await startup.expectsFirstScreenSkipped([MERMAID_RUNTIME]);
    } finally {
      await agent.cleanup();
    }
  });
});

devBundleMetroTest("a new user's Welcome screen loads only what it renders", async ({ page }) => {
  devBundleMetroTest.setTimeout(180_000);
  const startup = await startupScenario(page)
    .asNewUser()
    .withModuleEvaluationRecording()
    .openRoot();

  await startup.expectsWelcomeScreen();
  await startup.expectsFirstScreenEvaluatedAtMost(WELCOME_MODULE_BUDGET);
  await startup.expectsFirstScreenSkipped([MERMAID_RUNTIME, KATEX]);
});
