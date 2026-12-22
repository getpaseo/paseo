import type { IsolatedHostDaemon } from "./isolated-host-daemon";
import { archiveWorkspaceFromDaemon, type connectNewWorkspaceDaemonClient } from "./new-workspace";
import type { connectSeedClient } from "./seed-client";

type SeedClient = Awaited<ReturnType<typeof connectSeedClient>>;
type WorktreeClient = Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;

export async function cleanupWorktreeTestResources(input: {
  worktreeClient: WorktreeClient | undefined;
  client?: SeedClient;
  createdWorktreeDirectories: Set<string>;
  createdProjectIds?: Set<string>;
  tempRepo?: { cleanup(): Promise<void> };
  daemon?: IsolatedHostDaemon;
}): Promise<void> {
  if (input.worktreeClient) {
    for (const directory of input.createdWorktreeDirectories) {
      await archiveWorkspaceFromDaemon(input.worktreeClient, directory).catch(() => undefined);
    }
    input.createdWorktreeDirectories.clear();
    if (input.createdProjectIds) {
      for (const projectId of input.createdProjectIds) {
        await input.worktreeClient.removeProject(projectId).catch(() => undefined);
      }
      input.createdProjectIds.clear();
    }
  }
  await input.client?.close().catch(() => undefined);
  await input.worktreeClient?.close().catch(() => undefined);
  await input.tempRepo?.cleanup().catch(() => undefined);
  await input.daemon?.close().catch(() => undefined);
}
