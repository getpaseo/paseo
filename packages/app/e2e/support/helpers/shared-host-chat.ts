import { expect, type Page } from "@playwright/test";
import { gotoAppShell, openSettings } from "./app";
import type { ClientRequestRouteHandle, DaemonWebSocketGate } from "./daemon-websocket-gate";
import { connectHostOwner, type HostOwner } from "./host-owner";
import { joinHostWithInviteLink } from "./host-refusal";
import { keepStorageOnNextLoad } from "./hosts";
import { startIsolatedHostDaemon, type IsolatedHostDaemon } from "./isolated-host-daemon";
import { openAgentChat, seedMockAgentWorkspace, type MockAgentWorkspace } from "./mock-agent";
import { readReplicaCache } from "./replica-cache-storage";
import { openClientHostSettings } from "./settings";
import { runCleanups } from "./sidebar-views";

/** A host with an agent on it, and the person who runs it. Teammates join through the browser. */
export interface SharedHost {
  daemon: IsolatedHostDaemon;
  owner: HostOwner;
  agent: MockAgentWorkspace;
  close(): Promise<void>;
}

export async function startSharedHost(serverId: string, ownerName: string): Promise<SharedHost> {
  const daemon = await startIsolatedHostDaemon(serverId);
  // Newest first, so whatever was started is released whether setup finishes or stops halfway.
  const cleanups = [() => daemon.close()];
  try {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: `${serverId}-`,
      title: "Shared chat",
      port: daemon.port,
    });
    cleanups.unshift(() => agent.cleanup());
    const owner = await connectHostOwner(daemon);
    cleanups.unshift(() => owner.close());
    await owner.setOwnName(ownerName);
    return { daemon, owner, agent, close: () => runCleanups(cleanups) };
  } catch (error) {
    await runCleanups(cleanups, { error });
    throw error;
  }
}

/** Signs this browser in to the host as a new teammate and opens the shared chat. */
export async function joinSharedChat(page: Page, host: SharedHost, name: string): Promise<void> {
  await gotoAppShell(page);
  await openSettings(page);
  await joinHostWithInviteLink(page, await host.owner.inviteMember(name));
  await openClientHostSettings(page, host.daemon.serverId);
  await keepStorageOnNextLoad(page);
  await openAgentChat(page, host.agent, host.daemon.serverId);
}

/** Every prompt in the open chat, in order, with the name painted above it. */
export async function expectPromptAuthors(
  page: Page,
  prompts: ReadonlyArray<{ text: string; author: string }>,
): Promise<void> {
  const rows = page.getByTestId("user-message").filter({ visible: true });
  await expect(rows).toHaveCount(prompts.length, { timeout: 30_000 });
  await expect(rows.getByTestId("user-message-author")).toHaveText(
    prompts.map(({ author }) => new RegExp(`${author}$`)),
  );
  for (const [index, { text }] of prompts.entries()) {
    await expect(rows.nth(index)).toContainText(text);
  }
}

/** Lets everything through except the app's request for the host's accounts. */
export function holdAccountList(gate: DaemonWebSocketGate): ClientRequestRouteHandle {
  return gate.routeClientRequests(
    (request) => (request.type === "access.accounts.list.request" ? "hold" : null),
    "",
  );
}

/** Resolves once the app has saved this prompt, and with it everything it learned earlier. */
export async function waitForSavedPrompt(
  page: Page,
  host: SharedHost,
  prompt: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const cache = await readReplicaCache(page);
        const timeline = cache?.hosts
          ?.find((entry) => entry.serverId === host.daemon.serverId)
          ?.timelines.find((entry) => entry.agentId === host.agent.agentId);
        return JSON.stringify(timeline?.items ?? []);
      },
      { timeout: 15_000 },
    )
    .toContain(prompt);
}

export async function reloadSharedChat(page: Page): Promise<void> {
  await keepStorageOnNextLoad(page);
  await page.reload();
}
