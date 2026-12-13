import {
  WORKSPACE_LABEL_COLORS,
  type WorkspaceLabelDefinition,
  workspaceLabelKey,
} from "@getpaseo/protocol/workspace-labels";
import { describe, expect, test } from "vitest";
import { type HostLabelCatalog, mergeWorkspaceLabelCatalogs } from "./merge";

function baselineMergeWorkspaceLabelCatalogs(input: {
  catalogs: readonly HostLabelCatalog[];
  targetServerId?: string;
}): WorkspaceLabelDefinition[] {
  const ordered = [...input.catalogs].sort((left, right) => {
    if (left.serverId === input.targetServerId) return -1;
    if (right.serverId === input.targetServerId) return 1;
    return left.serverId.localeCompare(right.serverId);
  });
  const merged = new Map<string, WorkspaceLabelDefinition>();
  for (const catalog of ordered) {
    for (const label of catalog.labels) {
      const key = workspaceLabelKey(label.name);
      if (!merged.has(key)) merged.set(key, label);
    }
  }
  return [...merged.values()].sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base" }),
  );
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("mergeWorkspaceLabelCatalogs", () => {
  test("handles empty and single-catalog inputs without mutating inputs", () => {
    expect(mergeWorkspaceLabelCatalogs({ catalogs: [] })).toEqual([]);
    expect(mergeWorkspaceLabelCatalogs({ catalogs: [], targetServerId: "host-a" })).toEqual([]);

    const singleEmpty: HostLabelCatalog[] = [{ serverId: "host-a", labels: [] }];
    expect(mergeWorkspaceLabelCatalogs({ catalogs: singleEmpty })).toEqual([]);

    const singleOne: HostLabelCatalog[] = [
      { serverId: "host-a", labels: [{ name: "Urgent", color: "red" }] },
    ];
    expect(mergeWorkspaceLabelCatalogs({ catalogs: singleOne })).toEqual([
      { name: "Urgent", color: "red" },
    ]);

    const singleWithDuplicates: HostLabelCatalog[] = [
      {
        serverId: "host-a",
        labels: [
          { name: "zeta", color: "blue" },
          { name: "Alpha", color: "red" },
          { name: "  alpha  ", color: "sky" },
          { name: "beta", color: "emerald" },
        ],
      },
    ];
    const snapshot = structuredClone(singleWithDuplicates);
    expect(
      mergeWorkspaceLabelCatalogs({ catalogs: singleWithDuplicates, targetServerId: "host-a" }),
    ).toEqual([
      { name: "Alpha", color: "red" },
      { name: "beta", color: "emerald" },
      { name: "zeta", color: "blue" },
    ]);
    expect(singleWithDuplicates).toEqual(snapshot);
  });

  test("prioritizes targetServerId and orders remaining hosts by serverId", () => {
    const catalogs: HostLabelCatalog[] = [
      {
        serverId: "host-c",
        labels: [
          { name: "Shared", color: "violet" },
          { name: "Only-C", color: "amber" },
        ],
      },
      {
        serverId: "host-a",
        labels: [
          { name: "shared", color: "sky" },
          { name: "Only-A", color: "emerald" },
        ],
      },
      {
        serverId: "host-b",
        labels: [
          { name: "SHARED", color: "red" },
          { name: "Only-B", color: "pink" },
        ],
      },
    ];

    expect(mergeWorkspaceLabelCatalogs({ catalogs })).toEqual([
      { name: "Only-A", color: "emerald" },
      { name: "Only-B", color: "pink" },
      { name: "Only-C", color: "amber" },
      { name: "shared", color: "sky" },
    ]);

    expect(mergeWorkspaceLabelCatalogs({ catalogs, targetServerId: "host-c" })).toEqual([
      { name: "Only-A", color: "emerald" },
      { name: "Only-B", color: "pink" },
      { name: "Only-C", color: "amber" },
      { name: "Shared", color: "violet" },
    ]);

    expect(mergeWorkspaceLabelCatalogs({ catalogs, targetServerId: "missing-host" })).toEqual(
      baselineMergeWorkspaceLabelCatalogs({ catalogs, targetServerId: "missing-host" }),
    );
  });

  test("deduplicates normalized names and preserves stable order for base-sensitivity ties", () => {
    const catalogs: HostLabelCatalog[] = [
      {
        serverId: "host-b",
        labels: [
          { name: "café", color: "amber" },
          { name: "In   Progress", color: "orange" },
          { name: "résumé", color: "indigo" },
        ],
      },
      {
        serverId: "host-a",
        labels: [
          { name: "cafe", color: "sky" },
          { name: "in progress", color: "emerald" },
          { name: "resume", color: "teal" },
        ],
      },
    ];

    // Without targetServerId, host-a comes before host-b: "cafe" precedes "café" and "resume" precedes "résumé".
    expect(mergeWorkspaceLabelCatalogs({ catalogs })).toEqual([
      { name: "cafe", color: "sky" },
      { name: "café", color: "amber" },
      { name: "in progress", color: "emerald" },
      { name: "resume", color: "teal" },
      { name: "résumé", color: "indigo" },
    ]);

    // With targetServerId: "host-b", host-b comes first: "café" precedes "cafe" and "résumé" precedes "resume".
    expect(mergeWorkspaceLabelCatalogs({ catalogs, targetServerId: "host-b" })).toEqual([
      { name: "café", color: "amber" },
      { name: "cafe", color: "sky" },
      { name: "In   Progress", color: "orange" },
      { name: "résumé", color: "indigo" },
      { name: "resume", color: "teal" },
    ]);
  });

  test("handles duplicate serverIds identically to baseline", () => {
    const catalogs: HostLabelCatalog[] = [
      { serverId: "host-a", labels: [{ name: "Tag", color: "red" }] },
      { serverId: "host-b", labels: [{ name: "Other", color: "blue" }] },
      { serverId: "host-a", labels: [{ name: "tag", color: "sky" }] },
    ];
    expect(mergeWorkspaceLabelCatalogs({ catalogs })).toEqual(
      baselineMergeWorkspaceLabelCatalogs({ catalogs }),
    );
    expect(mergeWorkspaceLabelCatalogs({ catalogs, targetServerId: "host-a" })).toEqual(
      baselineMergeWorkspaceLabelCatalogs({ catalogs, targetServerId: "host-a" }),
    );
  });

  test("matches baseline across randomized multi-host inputs", () => {
    const rand = createMulberry32(0x5eed1904);
    const words = [
      "alpha",
      "Alpha",
      "ALPHA",
      "bravo",
      "Bravo",
      "cafe",
      "café",
      "Café",
      "delta",
      "echo",
      "in progress",
      "In  Progress",
      "  in progress ",
      "resume",
      "résumé",
      "urgent",
      "Urgent",
      "zulu",
      "über",
      "uber",
    ];
    const hostPool = [
      "host-a",
      "host-b",
      "host-c",
      "host-d",
      "host-e",
      "host-f",
      "host-g",
      "host-h",
    ];

    for (let trial = 0; trial < 100; trial += 1) {
      const hostCount = Math.floor(rand() * 9); // 0..8
      const catalogs: HostLabelCatalog[] = [];
      for (let h = 0; h < hostCount; h += 1) {
        const serverId = hostPool[Math.floor(rand() * hostPool.length)]!;
        const labelCount = Math.floor(rand() * 25);
        const labels: WorkspaceLabelDefinition[] = [];
        for (let l = 0; l < labelCount; l += 1) {
          const base = words[Math.floor(rand() * words.length)]!;
          const suffix = rand() < 0.4 ? `-${Math.floor(rand() * 8)}` : "";
          const color = WORKSPACE_LABEL_COLORS[Math.floor(rand() * WORKSPACE_LABEL_COLORS.length)]!;
          labels.push({ name: `${base}${suffix}`, color });
        }
        catalogs.push({ serverId, labels });
      }

      const targetChoice = rand();
      let targetServerId: string | undefined;
      if (targetChoice >= 0.85) {
        targetServerId = "host-nonexistent";
      } else if (targetChoice >= 0.35 && catalogs.length > 0) {
        targetServerId = catalogs[Math.floor(rand() * catalogs.length)]!.serverId;
      }

      const expected = baselineMergeWorkspaceLabelCatalogs({ catalogs, targetServerId });
      const actual = mergeWorkspaceLabelCatalogs({ catalogs, targetServerId });
      expect(actual).toEqual(expected);
    }
  });
});
