import { expect, test } from "vitest";
import { DirectorySyncService } from "../../directory-sync/index.js";
import type { SessionOutboundMessage, WorkspaceDescriptorPayload } from "../../messages.js";
import { createPersistedWorkspaceRecord } from "../../workspace-registry.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { SessionDelivery, type OwnedSubscription } from "../owned-subscriptions/index.js";
import { createWorkspaceUpdatesService } from "./workspace-updates-service.js";

function workspace(
  id: string,
  overrides: Partial<WorkspaceDescriptorPayload> = {},
): WorkspaceDescriptorPayload {
  return {
    id,
    projectId: "project",
    projectDisplayName: "project",
    projectRootPath: "/repo",
    projectKind: "git",
    workspaceKind: "worktree",
    name: id,
    archivingAt: null,
    status: "done",
    statusEnteredAt: null,
    activityAt: "2026-03-01T12:00:00.000Z",
    diffStat: null,
    scripts: [],
    ...overrides,
  };
}

async function observeWorkspaces(
  active = [] as ReturnType<typeof createPersistedWorkspaceRecord>[],
) {
  const forgotten: string[] = [];
  const sent: SessionOutboundMessage[] = [];
  const delivery = new SessionDelivery((_source, message) => {
    sent.push(message);
  });
  const source = {};
  delivery.attach(source, true);
  let owner!: OwnedSubscription;
  await delivery.request(source, { type: "ping", requestId: "subscribe" }, async () => {
    owner = delivery.begin("workspaces", undefined, () => {});
  });

  const current = new Map<string, WorkspaceDescriptorPayload>();
  const service = createWorkspaceUpdatesService({
    workspaceRegistry: { get: async () => null, listActive: async () => active },
    workspaceDirectory: { matchesFilter: () => true, listEmptyProjects: async () => [] },
    describeWorkspaces: async () => current,
    directorySync: new DirectorySyncService(),
    observation: {
      forgetWorkspace: (workspaceId) => forgotten.push(workspaceId),
      recordDescriptorState: () => {},
      onDescriptorUpsert: () => {},
      onDescriptorRemoved: () => {},
    },
    supportsProjectless: () => true,
    runForSource: (from, run) => delivery.forSource(from, run),
    emit: () => {},
    logger: createTestLogger(),
  });
  const subscription = service.subscribe({ owner, filter: {}, syncEnabled: false });
  return { service, owner, subscription, current, sent, forgotten };
}

test("going live releases only the held updates that are newer than the snapshot", async () => {
  const { service, owner, subscription, current, sent } = await observeWorkspaces();
  subscription.seed({
    workspaces: [workspace("stale"), workspace("changed")],
    emptyProjects: [],
  });

  // Both are described while the observer is still waiting for its snapshot response.
  current.set("stale", workspace("stale", { activityAt: "2026-03-01T11:00:00.000Z" }));
  current.set("changed", workspace("changed", { status: "running" }));
  await service.emitForWorkspaceIds(["stale", "changed"]);
  expect(sent).toEqual([]);

  subscription.goLive();

  expect(sent).toEqual([
    {
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: current.get("changed"),
        subscriptionId: owner.id,
      },
    },
  ]);
});

test("removing a project forgets each workspace once across active and subscribed records", async () => {
  const active = createPersistedWorkspaceRecord({
    workspaceId: "active",
    projectId: "project",
    projectKey: "repo:project",
    kind: "local_checkout",
    cwd: "/repo",
    displayName: "Active",
    createdAt: "2026-03-01T12:00:00.000Z",
    updatedAt: "2026-03-01T12:00:00.000Z",
  });
  const { service, subscription, forgotten } = await observeWorkspaces([active, active]);
  subscription.seed({
    workspaces: [workspace("active"), workspace("archived")],
    emptyProjects: [],
  });
  subscription.goLive();

  await service.applyProjectMutation({ kind: "remove", projectId: "project" });

  expect(forgotten).toEqual(["active", "archived"]);
});
