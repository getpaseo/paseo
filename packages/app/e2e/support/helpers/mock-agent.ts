import type { Page } from "@playwright/test";
import { expectChatLoaded } from "./agent-stream";
import { seedWorkspace, type SeedDaemonClient } from "./seed-client";
import { getServerId } from "./server-id";
import { buildHostAgentDetailRoute } from "../../../src/utils/host-routes";

export interface MockAgentWorkspace {
  agentId: string;
  workspaceId: string;
  cwd: string;
  client: SeedDaemonClient;
  cleanup(): Promise<void>;
}

export interface MockAgentOptions {
  repoPrefix: string;
  title: string;
  repo?: Parameters<typeof seedWorkspace>[0]["repo"];
  port?: number;
  initialPrompt?: string;
  model?: string;
  thinkingOptionId?: string;
  modeId?: string;
  featureValues?: Record<string, unknown>;
  systemPrompt?: string;
  profileId?: string;
}

/**
 * Seeds a temp git repo, opens it as a project, and creates a ready mock-provider
 * agent in it via the daemon. Returns the agent id plus a cleanup that closes the
 * client and removes the repo. Pair with {@link openAgentRoute} to drive the UI.
 */
export async function seedMockAgentWorkspace(
  options: MockAgentOptions,
): Promise<MockAgentWorkspace> {
  const workspace = await seedWorkspace({
    repoPrefix: options.repoPrefix,
    repo: options.repo,
    port: options.port,
  });
  try {
    const agent = await workspace.client.createAgent({
      provider: "mock",
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: options.title,
      modeId: options.modeId ?? "load-test",
      model: options.model ?? "e2e-fast-stream",
      thinkingOptionId: options.thinkingOptionId,
      initialPrompt: options.initialPrompt,
      featureValues: options.featureValues,
      systemPrompt: options.systemPrompt,
      profileId: options.profileId,
    });
    return {
      agentId: agent.id,
      workspaceId: workspace.workspaceId,
      cwd: workspace.repoPath,
      client: workspace.client,
      cleanup: workspace.cleanup,
    };
  } catch (error) {
    await workspace.cleanup();
    throw error;
  }
}

/**
 * Resolves once the daemon reports the turn running. After a submit from the UI, running chrome
 * and Stop appear before that, and the daemon ignores a Stop that arrives too early.
 */
export async function waitForMockAgentRunning(agent: MockAgentWorkspace): Promise<void> {
  await agent.client.waitForAgentUpsert(
    agent.agentId,
    (snapshot) => snapshot.status === "running",
    15_000,
  );
}

export async function seedRunningMockAgentWorkspace(
  options: MockAgentOptions,
): Promise<MockAgentWorkspace> {
  const agent = await seedMockAgentWorkspace(options);
  try {
    await waitForMockAgentRunning(agent);
    return agent;
  } catch (error) {
    await agent.cleanup();
    throw error;
  }
}

export function buildAgentRoute(
  workspaceId: string,
  agentId: string,
  serverId = getServerId(),
): string {
  return buildHostAgentDetailRoute(serverId, agentId, workspaceId);
}

/**
 * Boots the app directly at the agent's workspace route and waits for the open intent to settle.
 * The chat may still be loading; use {@link openAgentChat} to act on its contents.
 */
export async function openAgentRoute(
  page: Page,
  input: { workspaceId: string; agentId: string },
  serverId?: string,
): Promise<void> {
  await page.goto(buildAgentRoute(input.workspaceId, input.agentId, serverId), {
    waitUntil: "commit",
  });
  await page.waitForURL(
    (url) => url.pathname.includes("/workspace/") && !url.searchParams.has("open"),
    { timeout: 60_000, waitUntil: "commit" },
  );
}

/** Opens an agent and waits until its history, or its empty state, is on screen. */
export async function openAgentChat(
  page: Page,
  input: { workspaceId: string; agentId: string },
  serverId?: string,
): Promise<void> {
  await openAgentRoute(page, input, serverId);
  await expectChatLoaded(page, input.agentId);
}
