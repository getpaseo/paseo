import { posix, win32 } from "node:path";
import { describe, expect, test } from "vitest";
import {
  compareMatchClasses,
  textFieldsMatchClass,
  type MatchClass,
} from "@getpaseo/protocol/search/text-match";
import type {
  AgentSnapshotPayload,
  ProjectPlacementPayload,
  WorkspaceDescriptorPayload,
} from "../messages.js";
import { expandUserPath, isSameOrDescendantPath } from "../path-utils.js";
import {
  extractMetadataSearchFields,
  matchesWorkspaceFilterFields,
  resolveWorkspaceRecencyMs,
} from "../workspace-directory.js";
import { compareAgentListItems, resolveAgentListActivityTime } from "./agent-projections.js";
import { agentQueryMatchClass, matchesAgentSnapshotFilters } from "./directory.js";
import {
  selectCompatAgentMcpList,
  selectCompatWorkspaceMcpList,
  toAgentMcpListItem,
  toWorkspaceMcpListItem,
  type AgentDiscoveryItem,
  type WorkspaceDiscoveryItem,
} from "./discovery-projections.js";

// ---------------------------------------------------------------------------
// Exact pre-optimization baseline implementations for equivalence verification
// ---------------------------------------------------------------------------

function baselineInferCompatTargetPlatform(
  candidatePaths: readonly string[],
  filterCwd?: string,
): NodeJS.Platform | undefined {
  for (const candidate of candidatePaths) {
    const trimmed = candidate.trim();
    if (/^[a-zA-Z]:[\\/]|^\\\\[^\\]+[\\/]/.test(trimmed)) return "win32";
    if (/^\/(?!\/)/.test(trimmed)) return "linux";
  }
  if (filterCwd) {
    const trimmed = filterCwd.trim();
    if (/^[a-zA-Z]:[\\/]|^\\\\[^\\]+[\\/]/.test(trimmed)) return "win32";
    if (/^\/(?!\/)/.test(trimmed)) return "linux";
  }
  return undefined;
}

function baselineNormalizeCompatPath(
  value: string,
  targetPlatform: NodeJS.Platform | undefined,
): string {
  const trimmed = value.trim();
  if (targetPlatform === "win32") return win32.normalize(trimmed);
  if (targetPlatform === "linux") return posix.normalize(trimmed);
  return expandUserPath(trimmed);
}

function baselineMatchesCompatDirectoryCwd(
  filterCwd: string | undefined,
  candidateCwd: string,
  targetPlatform: NodeJS.Platform | undefined,
): boolean {
  const trimmed = filterCwd?.trim();
  if (!trimmed) return true;
  return isSameOrDescendantPath(
    baselineNormalizeCompatPath(trimmed, targetPlatform),
    baselineNormalizeCompatPath(candidateCwd, targetPlatform),
    targetPlatform ? { platform: targetPlatform } : undefined,
  );
}

function baselineSelectCompatWorkspaceMcpList(
  entries: readonly WorkspaceDescriptorPayload[],
  input: {
    query?: string;
    projectId?: string;
    cwd?: string;
    includeBackground?: boolean;
    limit: number;
  },
): {
  workspaces: WorkspaceDiscoveryItem[];
  totalCount: number;
  hasMore: boolean;
} {
  const targetPlatform = baselineInferCompatTargetPlatform(
    entries.map((workspace) => workspace.workspaceDirectory ?? workspace.projectRootPath),
    input.cwd,
  );
  const queryText = input.query?.trim() ?? "";
  const hasQuery = queryText.length > 0;
  const matched: Array<{
    workspace: WorkspaceDescriptorPayload;
    matchClass: MatchClass | null;
    recencyMs: number;
  }> = [];

  for (const workspace of entries) {
    const evaluation = matchesWorkspaceFilterFields({
      id: workspace.id,
      projectId: workspace.projectId,
      cwd: workspace.workspaceDirectory ?? workspace.projectRootPath,
      background: workspace.background === true,
      cwdMatcher: (filterCwd, candidateCwd) =>
        baselineMatchesCompatDirectoryCwd(filterCwd, candidateCwd, targetPlatform),
      searchFields: () => [
        workspace.name,
        workspace.title ?? "",
        workspace.gitRuntime?.currentBranch ?? workspace.branch ?? "",
        workspace.projectDisplayName,
        workspace.projectId,
        workspace.workspaceDirectory ?? workspace.projectRootPath,
        workspace.id,
        ...(workspace.labels ?? []),
        ...extractMetadataSearchFields(workspace.metadata),
      ],
      filter: {
        query: input.query,
        projectId: input.projectId,
        cwd: input.cwd,
        includeBackground: input.includeBackground,
      },
    });
    if (!evaluation.matched) continue;
    matched.push({
      workspace,
      matchClass: hasQuery ? (evaluation.matchClass ?? textFieldsMatchClass(queryText, [])) : null,
      recencyMs: resolveWorkspaceRecencyMs(workspace, workspace.lastUserMessageAt),
    });
  }

  matched.sort((left, right) => {
    if (hasQuery && left.matchClass && right.matchClass) {
      const classDelta = compareMatchClasses(left.matchClass, right.matchClass);
      if (classDelta !== 0) return classDelta;
    }
    if (right.recencyMs !== left.recencyMs) {
      return right.recencyMs - left.recencyMs;
    }
    return left.workspace.id.localeCompare(right.workspace.id);
  });

  const totalCount = matched.length;
  const sliced = matched.slice(0, input.limit);
  return {
    workspaces: sliced.map((item) => toWorkspaceMcpListItem(item.workspace)),
    totalCount,
    hasMore: sliced.length < totalCount,
  };
}

function baselineSelectCompatAgentMcpList(
  entries: readonly { agent: AgentSnapshotPayload; project: ProjectPlacementPayload | null }[],
  input: {
    query?: string;
    workspaceId?: string;
    cwd?: string;
    statuses?: readonly AgentSnapshotPayload["status"][];
    labels?: Record<string, string>;
    includeArchived?: boolean;
    includeBackground?: boolean;
    limit: number;
  },
): {
  agents: AgentDiscoveryItem[];
  totalCount: number;
  hasMore: boolean;
} {
  const targetPlatform = baselineInferCompatTargetPlatform(
    entries.map((entry) => entry.agent.cwd),
    input.cwd,
  );
  const queryText = input.query?.trim() ?? "";
  const workspaceIdFilter = input.workspaceId?.trim() || undefined;
  const labelEntries = Object.entries(input.labels ?? {});

  const matched: Array<{
    agent: AgentSnapshotPayload;
    matchClass: MatchClass | null;
    recencyMs: number;
  }> = [];

  for (const entry of entries) {
    const { agent, project } = entry;
    if (!input.includeArchived && agent.archivedAt) continue;
    if (!input.includeBackground && agent.background) continue;
    if (workspaceIdFilter && agent.workspaceId !== workspaceIdFilter) continue;
    if (!labelEntries.every(([k, v]) => agent.labels?.[k] === v)) continue;
    if (
      !matchesAgentSnapshotFilters(agent, input, (filterCwd, candidateCwd) =>
        baselineMatchesCompatDirectoryCwd(filterCwd, candidateCwd, targetPlatform),
      )
    )
      continue;

    if (queryText.length > 0) {
      const matchClass = agentQueryMatchClass(queryText, agent, project);
      if (!matchClass) continue;
      matched.push({
        agent,
        matchClass,
        recencyMs: resolveAgentListActivityTime(agent),
      });
    } else {
      matched.push({
        agent,
        matchClass: null,
        recencyMs: resolveAgentListActivityTime(agent),
      });
    }
  }

  matched.sort((left, right) => {
    if (queryText.length > 0 && left.matchClass && right.matchClass) {
      const classDelta = compareMatchClasses(left.matchClass, right.matchClass);
      if (classDelta !== 0) return classDelta;
      if (right.recencyMs !== left.recencyMs) return right.recencyMs - left.recencyMs;
      return left.agent.id.localeCompare(right.agent.id);
    }
    return compareAgentListItems(left.agent, right.agent);
  });

  const totalCount = matched.length;
  const sliced = matched.slice(0, input.limit);
  return {
    agents: sliced.map((item) => toAgentMcpListItem(item.agent)),
    totalCount,
    hasMore: sliced.length < totalCount,
  };
}

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function makeWorkspace(
  overrides: Partial<WorkspaceDescriptorPayload> & { id: string },
): WorkspaceDescriptorPayload {
  return {
    id: overrides.id,
    projectId: overrides.projectId ?? "proj-1",
    projectDisplayName: overrides.projectDisplayName ?? "Paseo",
    projectRootPath: overrides.projectRootPath ?? "/Users/dev/paseo",
    workspaceDirectory: overrides.workspaceDirectory ?? "/Users/dev/paseo/wt-main",
    workspaceKind: overrides.workspaceKind ?? "worktree",
    name: overrides.name ?? `ws-${overrides.id}`,
    title: overrides.title ?? null,
    branch: overrides.branch ?? "main",
    baseBranch: overrides.baseBranch ?? "main",
    background: overrides.background ?? false,
    labels: overrides.labels ?? [],
    metadata: overrides.metadata ?? {},
    status: overrides.status ?? "done",
    activityAt: overrides.activityAt ?? "2026-06-01T12:00:00.000Z",
    createdAt: overrides.createdAt ?? "2026-06-01T10:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-06-01T12:00:00.000Z",
    lastUserMessageAt: overrides.lastUserMessageAt ?? null,
    gitRuntime: overrides.gitRuntime,
  } as WorkspaceDescriptorPayload;
}

function makeAgentEntry(
  overrides: Partial<AgentSnapshotPayload> & { id: string },
  projectOverrides?: Partial<ProjectPlacementPayload> | null,
): { agent: AgentSnapshotPayload; project: ProjectPlacementPayload | null } {
  const agent = {
    provider: "claude",
    model: "sonnet-4",
    cwd: "/Users/dev/paseo/wt-main",
    workspaceId: "ws-1",
    title: `Agent ${overrides.id}`,
    status: "idle",
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T12:00:00.000Z",
    lastUserMessageAt: null,
    attentionTimestamp: null,
    requiresAttention: false,
    attentionReason: null,
    background: false,
    archivedAt: null,
    labels: {},
    ...overrides,
  } as AgentSnapshotPayload;

  const project: ProjectPlacementPayload | null =
    projectOverrides === null
      ? null
      : ({
          projectKey: "paseo",
          projectName: "Paseo",
          workspaceName: "main-wt",
          checkout: { currentBranch: "main" },
          ...projectOverrides,
        } as ProjectPlacementPayload);

  return { agent, project };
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

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

describe("selectCompatWorkspaceMcpList", () => {
  test("matches baseline across recency, tie-breaking, limits, and duplicate IDs", () => {
    const entries: WorkspaceDescriptorPayload[] = [
      makeWorkspace({ id: "ws-b", updatedAt: "2026-06-01T12:00:00.000Z" }),
      makeWorkspace({ id: "ws-a", updatedAt: "2026-06-01T12:00:00.000Z" }),
      makeWorkspace({ id: "ws-c", updatedAt: "2026-06-01T13:00:00.000Z" }),
      makeWorkspace({
        id: "ws-d",
        updatedAt: "2026-06-01T11:00:00.000Z",
        lastUserMessageAt: "2026-06-01T14:00:00.000Z",
      }),
      makeWorkspace({ id: "ws-a", name: "dup-second", updatedAt: "2026-06-01T12:00:00.000Z" }),
      makeWorkspace({ id: "ws-bg", background: true, updatedAt: "2026-06-01T15:00:00.000Z" }),
    ];

    for (const limit of [0, 1, 2, 4, 5, 10]) {
      for (const includeBackground of [false, true]) {
        const input = { includeBackground, limit };
        expect(selectCompatWorkspaceMcpList(entries, input)).toEqual(
          baselineSelectCompatWorkspaceMcpList(entries, input),
        );
      }
    }

    // Direct query by background workspace ID reveals it even when includeBackground=false
    const directBg = { query: "ws-bg", includeBackground: false, limit: 5 };
    expect(selectCompatWorkspaceMcpList(entries, directBg)).toEqual(
      baselineSelectCompatWorkspaceMcpList(entries, directBg),
    );
    expect(selectCompatWorkspaceMcpList(entries, directBg).totalCount).toBe(1);
  });

  test("matches baseline for query match classes, labels, and metadata search fields", () => {
    const entries: WorkspaceDescriptorPayload[] = [
      makeWorkspace({
        id: "ws-1",
        name: "relay-worker",
        title: "Relay Worker",
        updatedAt: "2026-06-01T10:00:00.000Z",
      }),
      makeWorkspace({
        id: "ws-2",
        name: "prerelaywork",
        title: "Inside word match",
        updatedAt: "2026-06-01T15:00:00.000Z",
      }),
      makeWorkspace({
        id: "ws-3",
        name: "rxexlxaxy",
        title: "Scattered match",
        updatedAt: "2026-06-01T16:00:00.000Z",
      }),
      makeWorkspace({
        id: "ws-4",
        name: "other",
        labels: ["infra", "relay"],
        metadata: { issues: ["ENG-42", "worker-pool"], nested: { tag: "canary" } },
        updatedAt: "2026-06-01T14:00:00.000Z",
      }),
      makeWorkspace({
        id: "ws-5",
        name: "git-branch-ws",
        branch: "old-branch",
        gitRuntime: {
          currentBranch: "feat/relay-sync",
        } as WorkspaceDescriptorPayload["gitRuntime"],
        updatedAt: "2026-06-01T11:00:00.000Z",
      }),
    ];

    for (const query of ["relay", "relay worker", "ENG-42", "feat/relay-sync", "canary", "   "]) {
      for (const limit of [0, 1, 2, 3, 10]) {
        const input = { query, limit };
        expect(selectCompatWorkspaceMcpList(entries, input)).toEqual(
          baselineSelectCompatWorkspaceMcpList(entries, input),
        );
      }
    }
  });

  test("matches baseline for POSIX, Windows, UNC, and relative cwd filters", () => {
    const posixEntries: WorkspaceDescriptorPayload[] = [
      makeWorkspace({ id: "p1", workspaceDirectory: "/Users/dev/paseo" }),
      makeWorkspace({ id: "p2", workspaceDirectory: "/Users/dev/paseo/packages/server" }),
      makeWorkspace({ id: "p3", workspaceDirectory: "/Users/dev/paseo/" }),
      makeWorkspace({ id: "p4", workspaceDirectory: "/Users/dev/paseo//sub/../nested" }),
      makeWorkspace({ id: "p5", workspaceDirectory: "/Users/dev/paseo-other" }),
      makeWorkspace({ id: "p6", workspaceDirectory: " /Users/dev/paseo/trimmed " }),
      makeWorkspace({ id: "p7", workspaceDirectory: "/" }),
    ];

    for (const cwd of ["/Users/dev/paseo", "/Users/dev/paseo/", "/", "/Users/dev//paseo/."]) {
      const input = { cwd, limit: 3 };
      expect(selectCompatWorkspaceMcpList(posixEntries, input)).toEqual(
        baselineSelectCompatWorkspaceMcpList(posixEntries, input),
      );
    }

    const winEntries: WorkspaceDescriptorPayload[] = [
      makeWorkspace({ id: "w1", workspaceDirectory: "C:\\Users\\Dev\\Paseo" }),
      makeWorkspace({ id: "w2", workspaceDirectory: "c:\\users\\dev\\paseo\\packages\\server" }),
      makeWorkspace({ id: "w3", workspaceDirectory: "C:\\Users\\Dev\\PaseoOther" }),
      makeWorkspace({ id: "w4", workspaceDirectory: "\\\\server\\share\\paseo\\wt" }),
    ];

    for (const cwd of [
      "C:\\Users\\Dev\\Paseo",
      "c:/users/dev/paseo/",
      "\\\\server\\share\\paseo",
    ]) {
      const input = { cwd, limit: 2 };
      expect(selectCompatWorkspaceMcpList(winEntries, input)).toEqual(
        baselineSelectCompatWorkspaceMcpList(winEntries, input),
      );
    }

    const relativeEntries: WorkspaceDescriptorPayload[] = [
      makeWorkspace({ id: "r1", workspaceDirectory: "~/dev/paseo" }),
      makeWorkspace({ id: "r2", workspaceDirectory: "~/dev/paseo/sub" }),
      makeWorkspace({ id: "r3", workspaceDirectory: "~/dev/other" }),
    ];

    const relInput = { cwd: "~/dev/paseo", limit: 2 };
    expect(selectCompatWorkspaceMcpList(relativeEntries, relInput)).toEqual(
      baselineSelectCompatWorkspaceMcpList(relativeEntries, relInput),
    );
  });

  test("matches baseline on 500 synthetic workspaces across randomized filter combinations", () => {
    const rng = createMulberry32(42);
    const projects = ["proj-alpha", "proj-beta", "proj-gamma"];
    const words = ["relay", "worker", "search", "billing", "sync", "proxy", "daemon", "mcp"];
    const baseMs = Date.parse("2026-06-01T00:00:00.000Z");

    const entries: WorkspaceDescriptorPayload[] = [];
    for (let i = 0; i < 500; i += 1) {
      const projectId = projects[i % projects.length];
      const w1 = words[Math.floor(rng() * words.length)];
      const w2 = words[Math.floor(rng() * words.length)];
      const recencyOffset = Math.floor(rng() * 100) * 60_000;
      const updatedAt = new Date(baseMs + recencyOffset).toISOString();
      let dirSuffix = `/Users/dev/${projectId}/${w1}-${i}`;
      if (i % 15 === 0) {
        dirSuffix = `/Users/dev/${projectId}/${w1}/`;
      } else if (i % 17 === 0) {
        dirSuffix = `/Users/dev/${projectId}//${w1}/./sub`;
      }
      entries.push(
        makeWorkspace({
          id: `ws-${String(i).padStart(4, "0")}`,
          projectId,
          projectDisplayName: projectId.toUpperCase(),
          projectRootPath: `/Users/dev/${projectId}`,
          workspaceDirectory: dirSuffix,
          name: i % 5 === 0 ? `pre${w1}${w2}` : `${w1}-${w2}-${i}`,
          title: i % 3 === 0 ? `${w2} ${w1}` : null,
          branch: `feat/${w1}-${i % 20}`,
          background: i % 9 === 0,
          labels: i % 4 === 0 ? [w1, `tier-${i % 3}`] : [],
          metadata: i % 6 === 0 ? { issues: [`ENG-${i % 50}`], owner: w2 } : {},
          updatedAt,
          lastUserMessageAt:
            i % 7 === 0 ? new Date(baseMs + recencyOffset + 120_000).toISOString() : null,
        }),
      );
    }

    const queries = [
      { limit: 25 },
      { query: "relay", limit: 15 },
      { query: "relay worker", limit: 20 },
      { projectId: " proj-alpha ", limit: 10 },
      { cwd: "/Users/dev/proj-beta", limit: 15 },
      { query: "ENG-12", cwd: "/Users/dev/proj-alpha", includeBackground: true, limit: 10 },
      { query: "ws-0009", includeBackground: false, limit: 5 },
      { query: "search", limit: 0 },
      { query: "search", limit: 1 },
      { query: "search", limit: 600 },
    ];

    for (const input of queries) {
      expect(selectCompatWorkspaceMcpList(entries, input)).toEqual(
        baselineSelectCompatWorkspaceMcpList(entries, input),
      );
    }
  });
});

describe("selectCompatAgentMcpList", () => {
  test("matches baseline for default attention/status/recency ordering and tie-breaking", () => {
    const entries = [
      makeAgentEntry({
        id: "a-idle-new",
        status: "idle",
        updatedAt: "2026-06-01T15:00:00.000Z",
      }),
      makeAgentEntry({
        id: "a-run-old",
        status: "running",
        updatedAt: "2026-06-01T10:00:00.000Z",
      }),
      makeAgentEntry({
        id: "a-attn-closed",
        status: "closed",
        requiresAttention: true,
        attentionReason: "permission",
        updatedAt: "2026-06-01T08:00:00.000Z",
      }),
      makeAgentEntry({
        id: "a-run-b",
        status: "running",
        updatedAt: "2026-06-01T12:00:00.000Z",
      }),
      makeAgentEntry({
        id: "a-run-a",
        status: "running",
        updatedAt: "2026-06-01T12:00:00.000Z",
      }),
      makeAgentEntry({
        id: "a-run-a",
        title: "Duplicate ID second",
        status: "running",
        updatedAt: "2026-06-01T12:00:00.000Z",
      }),
      makeAgentEntry({
        id: "a-err",
        status: "error",
        updatedAt: "2026-06-01T11:00:00.000Z",
        lastUserMessageAt: "2026-06-01T16:00:00.000Z",
      }),
      makeAgentEntry({
        id: "a-archived",
        status: "running",
        archivedAt: "2026-06-01T14:00:00.000Z",
      }),
      makeAgentEntry({
        id: "a-bg",
        status: "running",
        background: true,
      }),
    ];

    for (const limit of [0, 1, 2, 4, 6, 20]) {
      for (const includeArchived of [false, true]) {
        for (const includeBackground of [false, true]) {
          const input = { includeArchived, includeBackground, limit };
          expect(selectCompatAgentMcpList(entries, input)).toEqual(
            baselineSelectCompatAgentMcpList(entries, input),
          );
        }
      }
    }
  });

  test("matches baseline for query ranking, provider/model matching, labels, statuses, and cwd", () => {
    const entries = [
      makeAgentEntry(
        {
          id: "ag-1",
          title: "Relay sync agent",
          provider: "claude",
          model: "opus-4",
          cwd: "/Users/dev/paseo/wt-1",
          workspaceId: "ws-1",
          status: "idle",
          labels: { env: "prod", team: "core" },
          updatedAt: "2026-06-01T12:00:00.000Z",
        },
        { workspaceName: "relay-wt", projectName: "Paseo", checkout: { currentBranch: "main" } },
      ),
      makeAgentEntry(
        {
          id: "ag-2",
          title: "prerelaysync",
          provider: "codex",
          runtimeInfo: { model: "gpt-5" } as AgentSnapshotPayload["runtimeInfo"],
          cwd: "/Users/dev/paseo/wt-2/",
          workspaceId: "ws-2",
          status: "running",
          requiresAttention: true,
          labels: { env: "prod" },
          updatedAt: "2026-06-01T15:00:00.000Z",
        },
        null,
      ),
      makeAgentEntry(
        {
          id: "ag-3",
          title: "Unrelated title",
          provider: "opencode",
          model: "sonnet",
          cwd: "/Users/dev/other/wt-3",
          workspaceId: "ws-1",
          status: "error",
          labels: { env: "staging" },
          updatedAt: "2026-06-01T16:00:00.000Z",
        },
        {
          workspaceName: "billing",
          projectName: "Billing",
          checkout: { currentBranch: "feat/relay-fix" },
        },
      ),
    ];

    const inputs = [
      { query: "relay", limit: 2 },
      { query: "codex/gpt-5", limit: 5 },
      { query: "feat/relay-fix", limit: 5 },
      { labels: { env: "prod", team: "core" }, limit: 5 },
      { workspaceId: " ws-1 ", limit: 5 },
      { statuses: ["running", "idle"] as const, limit: 2 },
      { statuses: ["running", "initializing", "idle", "error"] as const, limit: 2 },
      { cwd: "/Users/dev/paseo", limit: 2 },
      { cwd: "/Users/dev/paseo/", query: "relay", limit: 1 },
    ];

    for (const input of inputs) {
      expect(selectCompatAgentMcpList(entries, input)).toEqual(
        baselineSelectCompatAgentMcpList(entries, input),
      );
    }
  });

  test("matches baseline on 500 synthetic agents across randomized filter combinations", () => {
    const rng = createMulberry32(99);
    const statuses: AgentSnapshotPayload["status"][] = [
      "running",
      "initializing",
      "idle",
      "error",
      "closed",
    ];
    const providers = ["claude", "codex", "opencode"];
    const models = ["opus-4", "sonnet-4", "gpt-5"];
    const words = ["relay", "worker", "search", "billing", "sync", "proxy", "daemon", "mcp"];
    const baseMs = Date.parse("2026-06-01T00:00:00.000Z");

    const entries: Array<{ agent: AgentSnapshotPayload; project: ProjectPlacementPayload | null }> =
      [];
    for (let i = 0; i < 500; i += 1) {
      const status = statuses[Math.floor(rng() * statuses.length)];
      const provider = providers[i % providers.length];
      const model = models[i % models.length];
      const w1 = words[Math.floor(rng() * words.length)];
      const w2 = words[Math.floor(rng() * words.length)];
      const wsIdx = i % 25;
      const recencyOffset = Math.floor(rng() * 120) * 60_000;
      const updatedAt = new Date(baseMs + recencyOffset).toISOString();
      let cwd = `/Users/dev/paseo/ws-${wsIdx}`;
      if (i % 13 === 0) {
        cwd = `/Users/dev/paseo/ws-${wsIdx}/`;
      } else if (i % 19 === 0) {
        cwd = `/Users/dev/other/ws-${wsIdx}`;
      }
      entries.push(
        makeAgentEntry(
          {
            id: `ag-${String(i).padStart(4, "0")}`,
            provider,
            model,
            cwd,
            workspaceId: `ws-${wsIdx}`,
            title: i % 5 === 0 ? `pre${w1}${w2}` : `${w1} ${w2} #${i}`,
            status,
            requiresAttention: i % 11 === 0,
            attentionTimestamp:
              i % 11 === 0 ? new Date(baseMs + recencyOffset + 30_000).toISOString() : null,
            lastUserMessageAt:
              i % 7 === 0 ? new Date(baseMs + recencyOffset + 60_000).toISOString() : null,
            updatedAt,
            archivedAt: i % 10 === 0 ? updatedAt : null,
            background: i % 12 === 0,
            labels: i % 3 === 0 ? { env: i % 2 === 0 ? "prod" : "dev", role: w1 } : {},
          },
          i % 4 === 0
            ? null
            : {
                projectKey: `proj-${wsIdx % 3}`,
                projectName: `Project ${wsIdx % 3}`,
                workspaceName: `${w1}-wt-${wsIdx}`,
                checkout: { currentBranch: `feat/${w2}-${wsIdx}` },
              },
        ),
      );
    }

    const inputs = [
      { limit: 25 },
      { limit: 1 },
      { limit: 0 },
      { limit: 600 },
      { query: "relay", limit: 20 },
      { query: "relay worker", limit: 15 },
      { query: "claude/opus-4", limit: 25 },
      { cwd: "/Users/dev/paseo", limit: 30 },
      { cwd: "/Users/dev/paseo", query: "sync", limit: 20 },
      { statuses: ["running", "error"] as const, limit: 20 },
      { statuses: ["running", "initializing", "idle", "error"] as const, limit: 20 },
      { labels: { env: "prod" }, includeArchived: true, includeBackground: true, limit: 25 },
      { workspaceId: "ws-3", includeArchived: true, limit: 10 },
    ];

    for (const input of inputs) {
      expect(selectCompatAgentMcpList(entries, input)).toEqual(
        baselineSelectCompatAgentMcpList(entries, input),
      );
    }
  });
});
