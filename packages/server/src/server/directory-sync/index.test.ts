import { describe, expect, test } from "vitest";
import { DirectorySyncService } from "./index.js";

function project(projectId: string, name: string) {
  return {
    projectId,
    projectDisplayName: name,
    projectRootPath: `/${projectId}`,
    projectKind: "git" as const,
  };
}

describe("DirectorySyncService", () => {
  test("owns sequencing and returns wire-ready latest project changes", () => {
    const service = new DirectorySyncService("generation");
    expect(service.synchronizeProjects([project("one", "One")], {}).sync).toMatchObject({
      mode: "snapshot",
      headSeq: 1,
    });

    service.sequenceProjectUpdate({ kind: "upsert", project: project("one", "Renamed") }, true);
    service.sequenceProjectUpdate({ kind: "upsert", project: project("one", "Latest") }, true);
    expect(
      service.synchronizeProjects([project("one", "Latest")], {
        generation: "generation",
        afterSeq: 1,
      }),
    ).toEqual({
      projects: [{ ...project("one", "Latest"), syncSeq: 3 }],
      sync: { generation: "generation", mode: "changes", headSeq: 3, removals: [] },
    });
  });

  test("sequences a hard project removal once", () => {
    const service = new DirectorySyncService("generation");
    service.synchronizeProjects([project("one", "One")], {});
    const update = { kind: "remove" as const, projectId: "one" };
    expect(service.sequenceProjectUpdate(update, true)).toEqual({
      ...update,
      generation: "generation",
      seq: 2,
    });
    expect(service.sequenceProjectUpdate(update, true)).toEqual({
      ...update,
      generation: "generation",
      seq: 2,
    });
    expect(
      service.synchronizeProjects([], { generation: "generation", afterSeq: 1 }).sync.removals,
    ).toEqual([{ id: "one", seq: 2 }]);
  });

  test("keeps one daemon-wide version for repeated observations", () => {
    const service = new DirectorySyncService("generation");
    const update = { kind: "upsert" as const, project: project("one", "One") };
    const sequenced = { ...update, generation: "generation", seq: 1 };
    expect(service.sequenceProjectUpdate(update, true)).toEqual(sequenced);
    expect(service.sequenceProjectUpdate(update, true)).toEqual(sequenced);
  });

  test("sequences only the project whose effective icon changed", () => {
    const service = new DirectorySyncService("generation");
    const one = { ...project("one", "One"), projectIconRevision: "icon-a" };
    const two = { ...project("two", "Two"), projectIconRevision: "icon-a" };
    service.synchronizeProjects([one, two], {});
    const changed = { ...one, projectIconRevision: "icon-b" };
    service.sequenceProjectUpdate({ kind: "upsert", project: changed }, true);

    expect(
      service.synchronizeProjects([changed, two], {
        generation: "generation",
        afterSeq: 2,
      }),
    ).toEqual({
      projects: [{ ...changed, syncSeq: 3 }],
      sync: { generation: "generation", mode: "changes", headSeq: 3, removals: [] },
    });
  });

  test("falls back to a snapshot when the daemon generation changes", () => {
    const service = new DirectorySyncService("new-generation");
    const read = service.synchronizeProjects([project("one", "One")], {
      generation: "old-generation",
      afterSeq: 10,
    });
    expect(read.sync).toMatchObject({
      mode: "snapshot",
      reason: "generation_changed",
      headSeq: 1,
    });
  });

  test("does not mutate canonical collections when includeSequence is false", () => {
    const service = new DirectorySyncService("generation");
    const agentA = {
      agent: { id: "agent-a", title: "Alpha", updatedAt: "2026-12-18T10:00:00.000Z" },
      project: null,
    } as Parameters<DirectorySyncService["synchronizeAgents"]>[0] extends Iterable<infer T>
      ? T
      : never;
    const agentB = {
      agent: { id: "agent-b", title: "Beta", updatedAt: "2026-12-18T10:00:00.000Z" },
      project: null,
    } as typeof agentA;

    const initial = service.synchronizeAgents([agentA, agentB], {});
    expect(initial.sync.headSeq).toBe(2);

    // Filtered/non-sync removal must not tombstone a still-active agent or advance headSeq.
    const removePayload = { kind: "remove" as const, agentId: "agent-a" };
    expect(service.sequenceAgentUpdate(removePayload, null, "agent-a", false)).toEqual(
      removePayload,
    );

    // Advance headSeq via another active agent, then archive agent-a while client is offline.
    const updatedB = { ...agentB, agent: { ...agentB.agent, title: "Beta-2" } };
    const sequencedB = service.sequenceAgentUpdate(
      { kind: "upsert" as const, agent: updatedB.agent, project: null },
      updatedB,
      "agent-b",
      true,
    );
    expect(sequencedB.seq).toBe(3);

    const catchup = service.synchronizeAgents([updatedB], {
      generation: "generation",
      afterSeq: 3,
    });
    expect(catchup.sync).toMatchObject({
      mode: "changes",
      headSeq: 4,
      removals: [{ id: "agent-a", seq: 4 }],
    });
  });
});
