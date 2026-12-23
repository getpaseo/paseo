import { expect, type Page } from "@playwright/test";
import { resolveResourceBudgets } from "@/constants/resource-budget-tables";
import { buildHostAgentDetailRoute } from "@/utils/host-routes";
import { test } from "../support/fixtures";
import { seedWorkspace, type SeedDaemonClient } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { observeTimelineSubscriptions } from "../support/helpers/timeline-delivery";
import { waitForWorkspaceTabsVisible } from "../support/helpers/workspace-tabs";
import { selectWorkspaceInSidebar } from "../support/helpers/sidebar";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import {
  expectAgentIdle,
  expectChatLoaded,
  expectInlineWorkingIndicator,
  expectTurnCopyButton,
} from "../support/helpers/agent-stream";
import {
  expectReconnectingToastGone,
  expectReconnectingToastVisible,
} from "../support/helpers/workspace-ui";
import { expectComposerText } from "../support/helpers/composer";

const { mountedTabsPerPane, hiddenTimelineRetentionLimit } = resolveResourceBudgets({
  isNative: false,
});

interface ViewedTimelineScenario {
  client: SeedDaemonClient;
  workspaceId: string;
  repoPath: string;
  firstAgentId: string;
  secondAgentId: string;
  cleanup(): Promise<void>;
}

function createMockChat(
  workspace: Pick<ViewedTimelineScenario, "client" | "repoPath" | "workspaceId">,
  title: string,
  model = "e2e-fast-stream",
) {
  return workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title,
    modeId: "load-test",
    model,
  });
}

async function seedViewedTimelineScenario(
  options: { firstAgentModel?: string } = {},
): Promise<ViewedTimelineScenario> {
  const workspace = await seedWorkspace({ repoPrefix: "viewed-timelines-" });
  const [firstAgent, secondAgent] = await Promise.all([
    createMockChat(workspace, "First viewed chat", options.firstAgentModel),
    createMockChat(workspace, "Second viewed chat"),
  ]);
  return {
    client: workspace.client,
    workspaceId: workspace.workspaceId,
    repoPath: workspace.repoPath,
    firstAgentId: firstAgent.id,
    secondAgentId: secondAgent.id,
    cleanup: workspace.cleanup,
  };
}

interface RestoredLayoutChat {
  workspaceId: string;
  agentId: string;
  title: string;
}

interface RestoredLayoutScenario {
  chats: RestoredLayoutChat[];
  cleanup(): Promise<void>;
}

/**
 * Two workspaces with two chats each. Opening all four leaves the persisted workspace layout
 * holding a tab per chat, which is the state a relaunch restores into.
 */
async function seedRestoredLayoutScenario(): Promise<RestoredLayoutScenario> {
  const workspaces = await Promise.all([
    seedWorkspace({ repoPrefix: "restored-layout-first-" }),
    seedWorkspace({ repoPrefix: "restored-layout-second-" }),
  ]);
  try {
    const chats = await Promise.all(
      workspaces.flatMap((workspace, workspaceIndex) =>
        [1, 2].map(async (chatIndex): Promise<RestoredLayoutChat> => {
          const title = `Restored chat ${workspaceIndex + 1}-${chatIndex}`;
          const agent = await createMockChat(workspace, title);
          return { workspaceId: workspace.workspaceId, agentId: agent.id, title };
        }),
      ),
    );
    return {
      chats,
      cleanup: async () => {
        for (const workspace of workspaces) await workspace.cleanup();
      },
    };
  } catch (error) {
    for (const workspace of workspaces) await workspace.cleanup().catch(() => undefined);
    throw error;
  }
}

async function openAgent(
  page: Page,
  scenario: { workspaceId: string },
  agentId: string,
  options: { recordRenders?: boolean } = {},
) {
  const route = buildHostAgentDetailRoute(getServerId(), agentId, scenario.workspaceId);
  await page.goto(options.recordRenders ? `${route}&renderProfile=1` : route);
  await page.waitForURL(
    (url) => url.pathname.includes("/workspace/") && !url.searchParams.has("open"),
  );
  await waitForWorkspaceTabsVisible(page);
}

async function selectAgent(page: Page, title: string) {
  await page.getByRole("button", { name: title, exact: true }).click();
}

async function expectForkFailureWithoutOverlappingStatus(page: Page) {
  const expectContinuousToast = await observeToastReplacement(page);
  await page.getByRole("button", { name: "Fork chat from here" }).last().click();
  await page.getByRole("menuitem", { name: "Fork in a new tab", exact: true }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "Transport not connected" }),
  ).toBeVisible();
  await expectReconnectingToastGone(page, { timeout: 100 });
  await expectReconnectingToastVisible(page);
  await expectContinuousToast();
}

async function observeToastReplacement(page: Page) {
  const observation = await page
    .getByRole("alert")
    .filter({ hasText: "Reconnecting" })
    .evaluateHandle((toast) => {
      const frames: Array<{ connected: boolean; opacity: number; transform: string }> = [];
      let frame = 0;
      const sample = () => {
        const style = getComputedStyle(toast);
        frames.push({
          connected: toast.isConnected,
          opacity: Number(style.opacity),
          transform: style.transform,
        });
        frame = requestAnimationFrame(sample);
      };
      sample();
      return {
        stop() {
          cancelAnimationFrame(frame);
          return frames;
        },
      };
    });
  return async () => {
    const frames = await observation.evaluate((recorder) => recorder.stop());
    await observation.dispose();
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.every((frame) => frame.connected)).toBe(true);
    expect(Math.min(...frames.map((frame) => frame.opacity))).toBe(1);
    expect(new Set(frames.map((frame) => frame.transform)).size).toBe(1);
  };
}

async function countChatCommits(page: Page, agentId: string) {
  return page.evaluate(
    (id) =>
      (globalThis.__PASEO_RENDER_PROFILE__ ?? []).filter(
        (sample) => sample.id === `AgentStreamSection:${id}`,
      ).length,
    agentId,
  );
}

async function enableMoveTabShortcut(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
  });
}

async function moveActiveTabRight(page: Page) {
  await page.keyboard.press("Meta+Alt+Shift+ArrowRight");
}

async function commitMessage(scenario: ViewedTimelineScenario, agentId: string, prompt: string) {
  await scenario.client.sendAgentMessage(agentId, prompt);
  const finish = await scenario.client.waitForFinish(agentId, 30_000);
  expect(finish.status).toBe("idle");
}

async function startVisibleTurn(
  page: Page,
  scenario: ViewedTimelineScenario,
  prompt: string,
): Promise<void> {
  await scenario.client.sendAgentMessage(scenario.firstAgentId, prompt);
  await expect(page.getByText(prompt, { exact: true })).toBeVisible();
  await expectInlineWorkingIndicator(page);
}

async function expectAgentConsistentlyIdle(page: Page, title: string): Promise<void> {
  const tab = page.getByRole("button", { name: title, exact: true });
  await expect(tab.locator('[data-status-bucket="running"]')).toHaveCount(0);
  await expectAgentIdle(page);
  await expect(page.getByTestId("turn-working-indicator")).toHaveCount(0);
  await expectTurnCopyButton(page);
}

async function openFiveMoreChats(
  page: Page,
  scenario: ViewedTimelineScenario,
  subscriptions: ReturnType<typeof observeTimelineSubscriptions>,
) {
  const additional = [];
  for (let index = 0; index < 5; index += 1) {
    additional.push(await createMockChat(scenario, `Additional chat ${index + 1}`));
  }
  for (let index = 0; index < additional.length; index += 1) {
    await selectAgent(page, `Additional chat ${index + 1}`);
  }
  await subscriptions.waitForSubscribedAgents([
    scenario.firstAgentId,
    scenario.secondAgentId,
    ...additional.map((agent) => agent.id),
  ]);
}

async function expectCurrentChatWithoutCatchUp(page: Page, message: string) {
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "Updating messages" })).toHaveCount(0);
}

async function delayActiveDaemonPongs(page: Page, port: string) {
  let deliveredPongs = 0;
  let inFlightPings = 0;
  const delayedPongs = new Set<ReturnType<typeof setTimeout>>();
  await page.routeWebSocket(
    (url) => url.hostname === "localhost" && url.port === port,
    (socket) => {
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        if (typeof message === "string" && JSON.parse(message).type === "ping") inFlightPings += 1;
        server.send(message);
      });
      server.onMessage((message) => {
        if (typeof message === "string" && JSON.parse(message).type === "pong") {
          const timer = setTimeout(() => {
            delayedPongs.delete(timer);
            socket.send(message);
            deliveredPongs += 1;
            inFlightPings -= 1;
          }, 1_000);
          delayedPongs.add(timer);
        } else {
          socket.send(message);
        }
      });
    },
  );
  return {
    delivered: () => deliveredPongs,
    settled: () => inFlightPings === 0 && delayedPongs.size === 0,
    dispose: () => {
      for (const timer of delayedPongs) clearTimeout(timer);
    },
  };
}

async function readActiveLivenessRtt(page: Page): Promise<number> {
  return page.evaluate((serverId) => {
    const runtime = Reflect.get(globalThis, "__paseoHostRuntimeStore") as {
      getClient(id: string): { getLastLivenessRttMs(): number | null } | null;
    };
    return runtime.getClient(serverId)?.getLastLivenessRttMs() ?? 0;
  }, getServerId());
}

async function readHostConnection(page: Page) {
  return page.evaluate((serverId) => {
    const runtime = Reflect.get(globalThis, "__paseoHostRuntimeStore") as {
      getSnapshot(id: string): {
        clientGeneration: number;
        connectionStatus: string;
        activeConnectionId: string;
      };
    };
    const snapshot = runtime.getSnapshot(serverId);
    return {
      generation: snapshot.clientGeneration,
      status: snapshot.connectionStatus,
      connection: snapshot.activeConnectionId,
    };
  }, getServerId());
}

async function settleHostProbeCycle(page: Page): Promise<void> {
  await page.evaluate(async (serverId) => {
    const runtime = Reflect.get(globalThis, "__paseoHostRuntimeStore") as {
      runProbeCycleNow(id: string): Promise<void>;
    };
    // Joins any in-flight cycle through its final replacement handshake.
    await runtime.runProbeCycleNow(serverId);
  }, getServerId());
}

async function observeContinuousHostConnection(page: Page) {
  const observation = await page.evaluateHandle((serverId) => {
    const runtime = Reflect.get(globalThis, "__paseoHostRuntimeStore") as {
      getSnapshot(id: string): { connectionStatus: string; client: unknown } | null;
      subscribe(id: string, listener: () => void): () => void;
    };
    const connected: boolean[] = [];
    const record = () => {
      const snapshot = runtime.getSnapshot(serverId);
      connected.push(snapshot?.connectionStatus === "online" && snapshot.client !== null);
    };
    record();
    const unsubscribe = runtime.subscribe(serverId, record);
    return {
      stop() {
        unsubscribe();
        return connected;
      },
    };
  }, getServerId());
  let stopped: Promise<boolean[]> | null = null;
  return {
    stop() {
      stopped ??= observation
        .evaluate((recorder) => recorder.stop())
        .finally(() => observation.dispose());
      return stopped;
    },
  };
}

async function advanceToOnlineReplacement(
  page: Page,
  delayedPongs: Awaited<ReturnType<typeof delayActiveDaemonPongs>>,
  beforeGeneration: number,
) {
  // Advance scheduling, not the sockets: settle real heartbeat and probe replies
  // between hops, including the replacement handshake, without altering production timers.
  for (let step = 0; step < 60; step += 1) {
    if ((await readHostConnection(page)).generation !== beforeGeneration) break;
    await expect.poll(delayedPongs.settled, { timeout: 10_000 }).toBe(true);
    await settleHostProbeCycle(page);
    const pongsBefore = delayedPongs.delivered();
    await page.clock.fastForward(10_000);
    await expect
      .poll(
        async () =>
          (await readHostConnection(page)).generation !== beforeGeneration ||
          delayedPongs.delivered() > pongsBefore,
        { timeout: 10_000 },
      )
      .toBe(true);
    await settleHostProbeCycle(page);
  }
}

test.describe("Viewed agent timelines", () => {
  test("an online connection replacement keeps every open chat synchronized", async ({
    page,
  }, testInfo) => {
    test.setTimeout(180_000);
    await page.clock.install();
    const port = getE2EDaemonPort();
    const delayedEndpoint = `localhost:${port}`;
    const fasterEndpoint = `127.0.0.1:${port}`;
    const delayedPongs = await delayActiveDaemonPongs(page, port);
    const subscriptions = observeTimelineSubscriptions(page);
    const scenario = await seedViewedTimelineScenario();
    let connectionObservation:
      | Awaited<ReturnType<typeof observeContinuousHostConnection>>
      | undefined;
    try {
      await commitMessage(scenario, scenario.firstAgentId, "BEFORE_CONNECTION_REPLACEMENT");
      await openAgent(page, scenario, scenario.firstAgentId);
      await selectAgent(page, "Second viewed chat");
      await selectAgent(page, "First viewed chat");
      await subscriptions.waitForSubscribedAgents([scenario.firstAgentId, scenario.secondAgentId]);
      await expectReconnectingToastGone(page);
      // The adaptive selector needs an RTT from the active socket, not only its startup probe.
      await expect.poll(delayedPongs.delivered, { timeout: 30_000 }).toBeGreaterThan(1);
      await expect
        .poll(() => readActiveLivenessRtt(page), { timeout: 30_000 })
        .toBeGreaterThanOrEqual(800);

      // Add another real route to the same daemon. Delaying only the active route's real
      // pong frames gives the ordinary adaptive selector three consistently faster probes.
      // No host state is forced offline and no client or timeline owner is replaced by the test.
      connectionObservation = await observeContinuousHostConnection(page);
      const beforeGeneration = await page.evaluate(
        async ({ serverId, endpoint, activeEndpoint }) => {
          const runtime = Reflect.get(globalThis, "__paseoHostRuntimeStore") as {
            getSnapshot(id: string): {
              clientGeneration: number;
              connectionStatus: string;
              activeConnectionId: string;
            };
            upsertDirectConnection(input: { serverId: string; endpoint: string }): Promise<unknown>;
          };
          const before = runtime.getSnapshot(serverId);
          if (
            before.connectionStatus !== "online" ||
            before.activeConnectionId !== `direct:${activeEndpoint}`
          ) {
            throw new Error("Expected the initial real connection to be online");
          }
          await runtime.upsertDirectConnection({ serverId, endpoint });
          return before.clientGeneration;
        },
        { serverId: getServerId(), endpoint: fasterEndpoint, activeEndpoint: delayedEndpoint },
      );
      subscriptions.reset();
      await advanceToOnlineReplacement(page, delayedPongs, beforeGeneration);
      await expect
        .poll(() => readHostConnection(page), { timeout: 3_000 })
        .toEqual({
          generation: beforeGeneration + 1,
          status: "online",
          connection: `direct:${fasterEndpoint}`,
        });
      expect(await connectionObservation.stop()).not.toContain(false);
      await expectReconnectingToastGone(page, { timeout: 3_000 });
      await page.screenshot({
        path: testInfo.outputPath("after-online-connection-replacement.png"),
      });
      await subscriptions.waitForSubscribedAgents([scenario.firstAgentId], { match: "includes" });
      await commitMessage(scenario, scenario.firstAgentId, "FIRST_CHAT_AFTER_REPLACEMENT");
      await expect(page.getByText("FIRST_CHAT_AFTER_REPLACEMENT", { exact: true })).toBeVisible();
      await commitMessage(scenario, scenario.secondAgentId, "SECOND_CHAT_WHILE_HIDDEN");
      await selectAgent(page, "Second viewed chat");
      await expectReconnectingToastGone(page, { timeout: 3_000 });
      await expect(page.getByText("SECOND_CHAT_WHILE_HIDDEN", { exact: true })).toBeVisible();
      await subscriptions.waitForSubscribedAgents([scenario.firstAgentId, scenario.secondAgentId], {
        match: "includes",
      });
      await commitMessage(scenario, scenario.secondAgentId, "SECOND_CHAT_AFTER_REPLACEMENT");
      await expect(page.getByText("SECOND_CHAT_AFTER_REPLACEMENT", { exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("both-chats-synchronized.png") });
    } finally {
      try {
        await connectionObservation?.stop();
      } finally {
        delayedPongs.dispose();
        await scenario.cleanup();
      }
    }
  });

  test("a reloaded layout subscribes only the chat it restores into", async ({ page }) => {
    test.setTimeout(120_000);
    const subscriptions = observeTimelineSubscriptions(page);
    const scenario = await seedRestoredLayoutScenario();
    try {
      // One document load, then sidebar and tab clicks — the way a user reaches these chats.
      // A `page.goto` per chat would restart the app and empty the session's set each time.
      const [first, second, third, fourth] = scenario.chats;
      await openAgent(page, first!, first!.agentId);
      await selectAgent(page, second!.title);
      await selectWorkspaceInSidebar(page, third!.workspaceId);
      await selectAgent(page, third!.title);
      await selectAgent(page, fourth!.title);
      await subscriptions.waitForSubscribedAgents(scenario.chats.map((chat) => chat.agentId));

      // Relaunch. Layout comes back from disk carrying a tab for every chat above; only the
      // one on screen may be subscribed, because subscribing resumes the agent on the daemon.
      const restored = scenario.chats.at(-1)!;
      const sibling = scenario.chats.at(-2)!;
      subscriptions.reset();
      await page.reload();
      await waitForWorkspaceTabsVisible(page);
      await expect(page.getByRole("button", { name: restored.title, exact: true })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.getByRole("button", { name: sibling.title, exact: true })).toBeVisible();
      await subscriptions.waitForSubscribedAgents([restored.agentId]);

      // Opening the restored sibling is what adds it, and it adds only itself.
      await selectAgent(page, sibling.title);
      await subscriptions.waitForSubscribedAgents([restored.agentId, sibling.agentId]);
    } finally {
      await scenario.cleanup();
    }
  });

  test("a turn that finishes while hidden reopens with consistently idle chrome", async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const subscriptions = observeTimelineSubscriptions(page);
    const scenario = await seedViewedTimelineScenario({ firstAgentModel: "ten-second-stream" });
    try {
      await openAgent(page, scenario, scenario.firstAgentId);
      await startVisibleTurn(page, scenario, "Finish after this chat becomes hidden.");
      await selectAgent(page, "Second viewed chat");
      await subscriptions.waitForSubscribedAgents([scenario.firstAgentId, scenario.secondAgentId]);
      const finish = await scenario.client.waitForFinish(scenario.firstAgentId, 90_000);
      expect(finish.status).toBe("idle");

      await selectAgent(page, "First viewed chat");
      await expectAgentConsistentlyIdle(page, "First viewed chat");
    } finally {
      await scenario.cleanup();
    }
  });

  test("a retained chat stays current while hidden and after opening seven chats", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const subscriptions = observeTimelineSubscriptions(page);
    const scenario = await seedViewedTimelineScenario();
    try {
      await openAgent(page, scenario, scenario.firstAgentId, { recordRenders: true });
      await expectChatLoaded(page, scenario.firstAgentId);
      await test.step("Keep a hidden chat current without rendering or losing its draft", async () => {
        const composer = page.getByRole("textbox", { name: "Message agent..." });
        await composer.fill("Unsent draft survives hidden streaming");
        await selectAgent(page, "Second viewed chat");
        await subscriptions.waitForSubscribedAgents([
          scenario.firstAgentId,
          scenario.secondAgentId,
        ]);
        const hiddenCommits = await countChatCommits(page, scenario.firstAgentId);
        expect(hiddenCommits).toBeGreaterThan(0);
        await commitMessage(
          scenario,
          scenario.firstAgentId,
          "Committed while the first chat is hidden.",
        );
        await expect(
          page.getByText("Committed while the first chat is hidden.", { exact: true }),
        ).toHaveCount(0);
        expect(await countChatCommits(page, scenario.firstAgentId)).toBe(hiddenCommits);
        await selectAgent(page, "First viewed chat");
        await expect(
          page.getByText("Committed while the first chat is hidden.", { exact: true }),
        ).toBeVisible();
        await expect(page.getByText("(end of synthetic stream)", { exact: true })).toBeVisible();
        await expectComposerText(composer, "Unsent draft survives hidden streaming");
        await composer.fill("Draft edited after returning");
        await expectComposerText(composer, "Draft edited after returning");
      });

      await test.step("Keep the first chat current after opening seven chats", async () => {
        await openFiveMoreChats(page, scenario, subscriptions);
        await commitMessage(scenario, scenario.firstAgentId, "Current after seven open chats.");
        await selectAgent(page, "First viewed chat");
        await expectCurrentChatWithoutCatchUp(page, "Current after seven open chats.");
      });
    } finally {
      await scenario.cleanup();
    }
  });

  test("hidden chats beyond the limit are released and read again when shown", async ({ page }) => {
    test.setTimeout(120_000);
    const gate = await installDaemonWebSocketGate(page);
    const subscriptions = observeTimelineSubscriptions(page);
    const scenario = await seedViewedTimelineScenario();
    const crowded = await seedWorkspace({ repoPrefix: "released-timelines-" });
    try {
      const chats: Array<{ id: string; title: string }> = [];
      // One more than the pane's mounted tabs and the hidden limit hold together.
      const chatCount = mountedTabsPerPane + hiddenTimelineRetentionLimit + 1;
      for (let index = 1; index <= chatCount; index += 1) {
        const title = `Crowded chat ${index}`;
        const agent = await createMockChat(crowded, title);
        chats.push({ id: agent.id, title });
      }
      const [oldest, ...kept] = chats;
      const keptIds = kept.map((chat) => chat.id);
      await crowded.client.sendAgentMessage(oldest.id, "Said before the release.");
      await crowded.client.waitForFinish(oldest.id, 30_000);

      // This chat's tab stays mounted while its history is still on the way.
      gate.holdTimelineResponses(chats[chatCount - 3].id);

      await openAgent(page, scenario, scenario.firstAgentId);
      await subscriptions.waitForSubscribedAgents([scenario.firstAgentId]);
      await selectWorkspaceInSidebar(page, crowded.workspaceId);
      for (const chat of chats.slice(0, -2)) await selectAgent(page, chat.title);
      // Leave that last chat only once its history is known to be held.
      await gate.waitForHeldTimelineResponse();
      for (const chat of chats.slice(-2)) await selectAgent(page, chat.title);
      // Switching back to a mounted tab applies the limit to what is mounted now.
      await selectAgent(page, chats[chatCount - 2].title);

      await test.step("Release the oldest chat and keep the retained workspace's chat", async () => {
        await subscriptions.waitForSubscribedAgents([scenario.firstAgentId, ...keptIds]);
      });

      await test.step("Read the released chat again", async () => {
        await crowded.client.sendAgentMessage(oldest.id, "Said while released.");
        await crowded.client.waitForFinish(oldest.id, 30_000);
        await selectAgent(page, oldest.title);
        await expect(page.getByText("Said before the release.", { exact: true })).toBeVisible();
        await expect(page.getByText("Said while released.", { exact: true })).toBeVisible();
        await subscriptions.waitForSubscribedAgents([scenario.firstAgentId, oldest.id], {
          match: "includes",
        });
      });
    } finally {
      gate.releaseHeldTimelineResponses();
      await crowded.cleanup();
      await scenario.cleanup();
    }
  });

  test("two visible split chats both stay current", async ({ page }) => {
    // Keep both split panes wide enough for the tab-rail interactions below.
    await page.setViewportSize({ width: 1600, height: 900 });
    const scenario = await seedViewedTimelineScenario();
    try {
      await enableMoveTabShortcut(page);
      await openAgent(page, scenario, scenario.firstAgentId);
      await runWorkspaceActionFromCommandCenter(page, "Split pane right");
      await selectAgent(page, "Second viewed chat");
      await moveActiveTabRight(page);
      await expect(
        page.getByRole("button", { name: "First viewed chat", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Second viewed chat", exact: true }),
      ).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Message agent..." })).toHaveCount(2);
      await commitMessage(scenario, scenario.firstAgentId, "First visible pane update.");
      await expect(page.getByText("First visible pane update.", { exact: true })).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Second viewed chat", exact: true }),
      ).toBeVisible();
    } finally {
      await scenario.cleanup();
    }
  });

  test("a visible chat reports updating until reconnect catch-up completes", async ({
    page,
  }, testInfo) => {
    const gate = await installDaemonWebSocketGate(page);
    const scenario = await seedViewedTimelineScenario();
    try {
      await commitMessage(scenario, scenario.firstAgentId, "Visible before the connection drops.");
      await openAgent(page, scenario, scenario.firstAgentId);
      const previousMessage = page.getByText("Visible before the connection drops.", {
        exact: true,
      });
      await expect(previousMessage).toBeVisible();
      await expect(page.getByRole("button", { name: "First viewed chat" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await gate.drop();
      await gate.waitForBlockedConnection();
      await expectReconnectingToastVisible(page);
      await expect(page.getByTestId("agent-reconnecting-toast")).toHaveCSS("opacity", "1");
      await page.screenshot({ path: testInfo.outputPath("reconnecting-chat.png") });
      await expectForkFailureWithoutOverlappingStatus(page);
      await commitMessage(scenario, scenario.firstAgentId, "Committed while the chat reconnects.");
      await expect(
        page.getByText("Committed while the chat reconnects.", { exact: true }),
      ).toHaveCount(0);
      // Hold the visible response to observe the connected-but-updating state.
      gate.holdTimelineResponses(scenario.firstAgentId);
      const expectContinuousToast = await observeToastReplacement(page);
      gate.restore();
      await gate.waitForHeldTimelineResponse();
      await expectReconnectingToastGone(page);
      await expect(page.getByRole("alert").filter({ hasText: "Updating messages" })).toBeVisible();
      await expect(
        page.getByTestId("app-toast-message").filter({ hasText: "Updating messages" }),
      ).toBeVisible();
      await expect(previousMessage).toBeVisible();
      await expect(page.getByTestId("agent-updating-toast")).toHaveCSS("opacity", "1");
      await expectContinuousToast();
      await page.screenshot({ path: testInfo.outputPath("updating-chat.png") });
      gate.releaseHeldTimelineResponses();
      await expect(page.getByRole("alert").filter({ hasText: "Updating messages" })).toHaveCount(0);
      const recoveredMessage = page.getByText("Committed while the chat reconnects.", {
        exact: true,
      });
      await expect(recoveredMessage).toHaveCount(1);
      await expect(recoveredMessage).toBeVisible();
    } finally {
      gate.restore();
      await scenario.cleanup();
    }
  });

  test("preserves reconnecting toast through retained tab switches", async ({ page }) => {
    const gate = await installDaemonWebSocketGate(page);
    const scenario = await seedViewedTimelineScenario();
    try {
      await openAgent(page, scenario, scenario.firstAgentId);
      await expectChatLoaded(page, scenario.firstAgentId);
      await selectAgent(page, "Second viewed chat");
      await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeVisible();
      await expectChatLoaded(page, scenario.secondAgentId);
      await selectAgent(page, "First viewed chat");
      await gate.drop();
      await gate.waitForBlockedConnection();
      await expectReconnectingToastVisible(page);

      await selectAgent(page, "Second viewed chat");
      await expectReconnectingToastVisible(page, { timeout: 500 });
    } finally {
      gate.restore();
      await scenario.cleanup();
    }
  });
});
