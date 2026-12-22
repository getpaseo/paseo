import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, isolatedHostTest } from "../support/fixtures";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { seedWorkspace } from "../support/helpers/seed-client";
import { buildAgentRoute } from "../support/helpers/mock-agent";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";

const test = isolatedHostTest.extend({
  isolatedHost: async ({ baseURL }, provide) => {
    const home = await mkdtemp(join(tmpdir(), "provider-login-"));
    const fake = join(__dirname, "../../../server/src/test-utils/fake-provider-login.cjs");
    const daemon = await startIsolatedHostDaemon(`srv_isolated_${randomUUID()}`, {
      config: {
        agents: {
          providers: {
            claude: { command: [process.execPath, fake] },
            codex: { enabled: false },
          },
        },
      },
      environment: {
        NODE_ENV: "development",
        PASEO_CORS_ORIGINS: baseURL,
        HOME: home,
        LOGIN_TEST_DIR: home,
        CLAUDE_CONFIG_DIR: home,
        ANTHROPIC_API_KEY: "",
        ANTHROPIC_AUTH_TOKEN: "",
        CLAUDE_CODE_OAUTH_TOKEN: "",
      },
    });
    try {
      await provide(daemon);
    } finally {
      await daemon.close();
      await rm(home, { recursive: true, force: true });
    }
  },
});

test("a provider login survives leaving Settings and clears the agent callout", async ({
  page,
  isolatedHost: daemon,
}, testInfo) => {
  test.setTimeout(120000);
  const workspace = await seedWorkspace({ repoPrefix: "login-", port: daemon.port, git: false });
  try {
    const id = randomUUID();
    const dir = join(daemon.paseoHome, "agents");
    await mkdir(dir, { recursive: true });
    const record = join(dir, id + ".json");
    const now = new Date().toISOString();
    await writeFile(
      record,
      JSON.stringify({
        id,
        provider: "claude",
        workspaceId: workspace.workspaceId,
        cwd: workspace.repoPath,
        title: "Review pending changes",
        createdAt: now,
        updatedAt: now,
        lastStatus: "error",
        lastError: "Failed to authenticate. Run claude auth login",
        config: {},
      }),
    );
    await daemon.restart();
    const client = await connectDaemonClient<DaemonClient>({
      clientIdPrefix: "login",
      port: daemon.port,
    });
    try {
      const currentError = async () => (await client.fetchAgent({ agentId: id }))?.agent.lastError;
      expect(await currentError()).toMatch(/Failed to authenticate/);
      const route = buildAgentRoute(workspace.workspaceId, id, daemon.serverId);
      const callout = page.getByTestId("provider-login-callout-action");
      const input = page.getByLabel("Authorization code", { exact: true });
      const capture = async (name: string) => {
        for (const [size, width, height] of [
          ["wide", 1360, 900],
          ["phone", 390, 844],
        ] as const) {
          await page.setViewportSize({ width, height });
          for (const colorScheme of ["light", "dark"] as const) {
            await page.emulateMedia({ colorScheme });
            const focus = name === "callout" ? callout : input;
            await expect(async () => {
              await focus.scrollIntoViewIfNeeded({ timeout: 1500 });
              await expect(focus).toBeInViewport({ timeout: 1500 });
            }).toPass({ timeout: 15000 });
            await page.screenshot({
              path: testInfo.outputPath(`${name}-${size}-${colorScheme}.png`),
              animations: "disabled",
            });
          }
        }
      };
      const snapshot = await client.getProvidersSnapshot({ cwd: workspace.repoPath });
      expect(snapshot.entries.find((entry) => entry.provider === "claude")?.authentication).toEqual(
        { sourceId: "provider:claude" },
      );
      await page.goto(route);
      await expect(callout).toBeVisible({ timeout: 30000 });
      await capture("callout");
      await callout.click();
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(input).toBeVisible();
      await capture("sign-in");
      await page.setViewportSize({ width: 1360, height: 900 });
      await page.goto(route);
      await callout.click();
      await input.fill("example-code");
      await page.getByRole("button", { name: "Submit answer", exact: true }).click();
      await expect(page.getByText("Connected", { exact: true }).first()).toBeVisible();
      await expect.poll(currentError).toBeFalsy();
      await page.goto(route);
      await expect(page.getByText("Review pending changes", { exact: true }).first()).toBeVisible();
      await expect(callout).toHaveCount(0);
    } finally {
      await client.close();
    }
  } finally {
    await workspace.cleanup();
  }
});
