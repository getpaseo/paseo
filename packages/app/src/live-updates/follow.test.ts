import { describe, expect, it, vi } from "vitest";
import { AgentSnapshotPayloadSchema, type AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { createLiveUpdateFollow, FollowError, getFollowErrorKey } from "./follow";

function agent(overrides: Partial<AgentSnapshotPayload> = {}): AgentSnapshotPayload {
  return AgentSnapshotPayloadSchema.parse({
    id: "task",
    provider: "codex",
    cwd: "/repo",
    workspaceId: "workspace",
    model: null,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    lastUserMessageAt: null,
    status: "running",
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "Task",
    ...overrides,
  });
}

function setup() {
  const ports = {
    prepare: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    fetchAgent: vi.fn<() => Promise<AgentSnapshotPayload | null>>().mockResolvedValue(agent()),
    start: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    allowed: () => true,
    errorMessage: (error: unknown) => String(error),
  };
  return { ports, follow: createLiveUpdateFollow(ports) };
}

const target = { serverId: "host", agentId: "task" };

describe("follow a task in Android Live Updates", () => {
  it("starts only after reading authoritative status, updates attention, and ends on completion", async () => {
    const { ports, follow } = setup();
    await follow.start(target);
    const id = follow.getId()!;
    expect(ports.start).toHaveBeenCalledWith(
      expect.objectContaining({ target, status: "working" }),
    );
    ports.fetchAgent.mockResolvedValue(agent({ attentionReason: "permission" }));
    await follow.tick(id);
    expect(ports.update).toHaveBeenCalledWith(expect.objectContaining({ status: "attention" }));
    ports.fetchAgent.mockResolvedValue(agent({ status: "idle" }));
    await follow.tick(id);
    expect(ports.stop).toHaveBeenCalledWith(id);
    expect(follow.getSnapshot().target).toBeNull();
  });

  it.each([
    agent({ archivedAt: "2026-12-01T00:00:00Z" }),
    agent({ background: true }),
    agent({ status: "error" }),
    null,
  ])("does not start for an ended, hidden or missing task", async (snapshot) => {
    const { ports, follow } = setup();
    ports.fetchAgent.mockResolvedValue(snapshot);
    await follow.start(target);
    expect(ports.start).not.toHaveBeenCalled();
    expect(follow.getSnapshot().error).toContain("ended");
  });

  it("continues following background work after the foreground turn ends", async () => {
    const { ports, follow } = setup();
    ports.fetchAgent.mockResolvedValue(
      agent({ status: "idle", backgroundWork: { count: 1, runningCount: 1 } }),
    );
    await follow.start(target);
    expect(ports.start).toHaveBeenCalledOnce();
    ports.fetchAgent.mockResolvedValue(
      agent({ status: "idle", backgroundWork: { count: 1, runningCount: 0 } }),
    );
    await follow.tick(follow.getId()!);
    expect(follow.getSnapshot().target).toBeNull();
  });

  it("does not resurrect a dismissed notification when a request finishes", async () => {
    const { ports, follow } = setup();
    const response = Promise.withResolvers<AgentSnapshotPayload>();
    const fetching = Promise.withResolvers<void>();
    ports.fetchAgent.mockImplementation(() => {
      fetching.resolve();
      return response.promise;
    });
    const starting = follow.start(target);
    await fetching.promise;
    await follow.stop();
    response.resolve(agent());
    await starting;
    expect(ports.start).not.toHaveBeenCalled();
  });

  it("does not let an old host overwrite a newly followed task with the same agent ID", async () => {
    const { ports, follow } = setup();
    await follow.start(target);
    const oldId = follow.getId()!;
    const response = Promise.withResolvers<AgentSnapshotPayload>();
    ports.fetchAgent.mockReturnValueOnce(response.promise);
    const pending = follow.tick(oldId);
    await follow.start({ ...target, serverId: "other-host" });
    response.resolve(agent({ title: "Old task" }));
    await pending;
    expect(ports.update).not.toHaveBeenCalled();
    follow.stopped(oldId, null);
    expect(follow.getSnapshot().target?.serverId).toBe("other-host");
  });

  it("keeps newer pushed status when a prior fetch returns", async () => {
    const { ports, follow } = setup();
    await follow.start(target);
    const id = follow.getId()!;
    const response = Promise.withResolvers<AgentSnapshotPayload>();
    ports.fetchAgent.mockReturnValueOnce(response.promise);
    const polling = follow.tick(id);
    await follow.accept(id, agent({ attentionReason: "permission" }));
    response.resolve(agent());
    await polling;
    expect(ports.update).toHaveBeenCalledTimes(1);
    expect(ports.update).toHaveBeenLastCalledWith(expect.objectContaining({ status: "attention" }));
  });

  it("does not renew native freshness on a network failure and permits recovery", async () => {
    const { ports, follow } = setup();
    await follow.start(target);
    const id = follow.getId()!;
    ports.fetchAgent.mockRejectedValueOnce(new Error("Offline"));
    await follow.tick(id);
    expect(ports.update).not.toHaveBeenCalled();
    expect(follow.getSnapshot().error).toContain("Offline");
    await follow.tick(id);
    expect(ports.update).toHaveBeenCalledOnce();
    expect(follow.getSnapshot().error).toBeNull();
  });

  it("coalesces native ticks while a fetch is outstanding", async () => {
    const { ports, follow } = setup();
    await follow.start(target);
    const response = Promise.withResolvers<AgentSnapshotPayload>();
    ports.fetchAgent.mockReturnValueOnce(response.promise);
    const id = follow.getId()!;
    const pending = follow.tick(id);
    await follow.tick(id);
    expect(ports.fetchAgent).toHaveBeenCalledTimes(2);
    response.resolve(agent());
    await pending;
  });

  it("shows a start failure and allows retry", async () => {
    const { ports, follow } = setup();
    ports.start.mockRejectedValueOnce(new Error("Permission denied"));
    await follow.start(target);
    expect(follow.getSnapshot()).toEqual({
      target: null,
      pending: false,
      error: "Error: Permission denied",
    });
    await follow.start(target);
    expect(follow.getSnapshot()).toEqual({ target, pending: false, error: null });
  });

  it("stops when the master notification preference is disabled", async () => {
    let enabled = true;
    const ports = setup().ports;
    ports.allowed = () => enabled;
    const follow = createLiveUpdateFollow(ports);
    await follow.start(target);
    enabled = false;
    await follow.tick(follow.getId()!);
    expect(follow.getSnapshot().target).toBeNull();
    await follow.start(target);
    expect(follow.getSnapshot().error).toContain("disabled");
  });

  it("reports native update and stop failures without rejecting event callbacks", async () => {
    const { ports, follow } = setup();
    await follow.start(target);
    ports.update.mockRejectedValueOnce(new Error("Update failed"));
    await expect(follow.accept(follow.getId()!, agent())).resolves.toBeUndefined();
    expect(follow.getSnapshot().error).toContain("Update failed");
    ports.stop.mockRejectedValueOnce(new Error("Stop failed"));
    await expect(follow.stop()).resolves.toBeUndefined();
    expect(follow.getSnapshot().error).toContain("Stop failed");
    await follow.stop();
    expect(follow.getSnapshot().error).toContain("Stop failed");
  });

  it("preserves the original start failure if cleanup also fails", async () => {
    const { ports, follow } = setup();
    ports.start.mockRejectedValueOnce(new Error("Permission denied"));
    ports.stop.mockRejectedValueOnce(new Error("Cleanup failed"));
    await expect(follow.start(target)).resolves.toBeUndefined();
    expect(follow.getSnapshot().error).toContain("Permission denied");
  });

  it("keeps the background JS task active until explicit stop", async () => {
    const { follow } = setup();
    await follow.start(target);
    const id = follow.getId()!;
    const finished = vi.fn();
    const task = follow.waitForStop(id).then(finished);
    await follow.tick(id);
    expect(finished).not.toHaveBeenCalled();
    await follow.stop();
    await task;
    expect(finished).toHaveBeenCalledOnce();
    await expect(follow.waitForStop(id)).resolves.toBeUndefined();
  });

  it("releases the background JS task when native following expires", async () => {
    const { follow } = setup();
    await follow.start(target);
    const id = follow.getId()!;
    const task = follow.waitForStop(id);
    follow.stopped(id, "expired");
    await expect(task).resolves.toBeUndefined();
    expect(follow.getSnapshot().target).toBeNull();
  });

  it("releases the old background task without ending the replacement", async () => {
    const { follow } = setup();
    await follow.start(target);
    const task = follow.waitForStop(follow.getId()!);
    const replacement = { ...target, agentId: "other" };
    await follow.start(replacement);
    await expect(task).resolves.toBeUndefined();
    expect(follow.getSnapshot().target).toEqual(replacement);
  });

  it("fetches status after permission is granted and does not post a completed task", async () => {
    const { follow, ports } = setup();
    const permission = Promise.withResolvers<void>();
    ports.prepare.mockReturnValueOnce(permission.promise);
    const starting = follow.start(target);
    expect(ports.fetchAgent).not.toHaveBeenCalled();
    ports.fetchAgent.mockResolvedValue(agent({ status: "idle" }));
    permission.resolve();
    await starting;
    expect(ports.fetchAgent).toHaveBeenCalledOnce();
    expect(ports.start).not.toHaveBeenCalled();
    expect(follow.getSnapshot().error).toContain("ended");
  });

  it("does not fetch or start when following is canceled during permission preparation", async () => {
    const { follow, ports } = setup();
    const permission = Promise.withResolvers<void>();
    ports.prepare.mockReturnValueOnce(permission.promise);
    const starting = follow.start(target);
    await follow.stop();
    permission.resolve();
    await starting;
    expect(ports.fetchAgent).not.toHaveBeenCalled();
    expect(ports.start).not.toHaveBeenCalled();
  });

  it.each([
    [new FollowError("permission"), "liveUpdates.permission"],
    [new FollowError("disconnected"), "common.errors.daemonClientDisconnected"],
    [new FollowError("ended"), "liveUpdates.ended"],
    [new FollowError("disabled"), "liveUpdates.disabled"],
    [new Error("Internal transport failure details"), "liveUpdates.failed"],
    [{ message: "Native bridge exception details" }, "liveUpdates.failed"],
  ])("maps %s to approved UI copy", (error, key) => {
    expect(getFollowErrorKey(error)).toBe(key);
  });

  it("releases a background task when its native start rejects", async () => {
    const { follow, ports } = setup();
    const tasks: Promise<void>[] = [];
    ports.start.mockImplementation(async ({ id }) => {
      const finished = follow.waitForStop(id);
      tasks.push(finished);
      throw new Error("Service unavailable");
    });
    await follow.start(target);
    await expect(Promise.all(tasks)).resolves.toEqual([undefined]);
    expect(follow.getSnapshot().error).toContain("Service unavailable");
  });
});
