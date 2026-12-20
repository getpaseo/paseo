import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import {
  intersectSessionScopes,
  isPathWithinScopePrefix,
  normalizeScopePath,
  SessionAuthorization,
} from "./index.js";
import { runAccessAdmission } from "../plugins/access-policy.js";

async function makeTempRoot(prefix: string): Promise<string> {
  return createTempDir(prefix);
}

describe("SessionScope path normalization and matching", () => {
  test("matches on path boundaries, rejects sibling prefixes/traversal, and resolves symlinks or junctions via SessionAuthorization", async () => {
    const root = await makeTempRoot("paseo-scope-path-");
    const dirA = path.join(root, "a");
    const dirASibling = path.join(root, "ab");
    const dirB = path.join(root, "b");
    const link = path.join(dirA, "escape");
    await Promise.all([
      mkdir(path.join(dirA, "sub"), { recursive: true }),
      mkdir(dirASibling, { recursive: true }),
      mkdir(dirB, { recursive: true }),
    ]);
    await writeFile(path.join(dirB, "secret.txt"), "secret");
    await symlink(dirB, link, process.platform === "win32" ? "junction" : "dir");

    const auth = new SessionAuthorization(["workspace.read"], { pathPrefixes: [`${dirA}/`] });
    expect(auth.allowsPath(dirA)).toBe(true);
    expect(auth.allowsPath(path.join(dirA, "sub", "file.ts"))).toBe(true);
    expect(auth.allowsPath(dirASibling)).toBe(false);
    expect(auth.allowsPath(path.join(dirASibling, "secret.txt"))).toBe(false);
    expect(auth.allowsPath(path.join(dirA, "..", "b", "secret.txt"))).toBe(false);
    expect(auth.allowsPath(`${dirA}/sub/../..`)).toBe(false);
    expect(auth.allowsPath(path.join(link, "secret.txt"))).toBe(false);
    expect(auth.allowsPath(path.join(link, "nonexistent.txt"))).toBe(false);

    const authB = new SessionAuthorization(["workspace.read"], { pathPrefixes: [dirB] });
    expect(authB.allowsPath(path.join(link, "secret.txt"))).toBe(true);
    expect(isPathWithinScopePrefix(dirA, path.join(dirA, "sub"))).toBe(true);
    expect(normalizeScopePath("/")).toBe(
      process.platform === "win32" ? normalizeScopePath("/") : "/",
    );
  });
});

describe("intersectSessionScopes", () => {
  test("narrows monotonically across dimensions and fails closed on disjoint sets", () => {
    expect(intersectSessionScopes(undefined, undefined)).toBeUndefined();
    expect(intersectSessionScopes(undefined, { projectIds: ["p1"] })).toEqual({
      projectIds: ["p1"],
    });
    expect(
      intersectSessionScopes(
        { projectIds: ["p1", "p2"], workspaceIds: ["w1", "w2"], pathPrefixes: ["/repo"] },
        { projectIds: ["p2", "p3"], workspaceIds: ["w2"], pathPrefixes: ["/repo/sub"] },
      ),
    ).toEqual({
      projectIds: ["p2"],
      workspaceIds: ["w2"],
      pathPrefixes: ["/repo/sub"],
    });
    // Commutative path intersection
    expect(
      intersectSessionScopes({ pathPrefixes: ["/repo/sub"] }, { pathPrefixes: ["/repo"] }),
    ).toEqual({ pathPrefixes: ["/repo/sub"] });
    // Disjoint intersections produce empty arrays (fail-closed)
    expect(
      intersectSessionScopes(
        { projectIds: ["p1"], pathPrefixes: ["/repo/a"] },
        { projectIds: ["p2"], pathPrefixes: ["/repo/b"] },
      ),
    ).toEqual({ projectIds: [], pathPrefixes: [] });
    expect(
      intersectSessionScopes({ pathPrefixes: ["/repo/a"] }, { pathPrefixes: ["/repo/ab"] }),
    ).toEqual({ pathPrefixes: [] });
    expect(intersectSessionScopes({ pathPrefixes: ["/repo/a"] }, { pathPrefixes: [] })).toEqual({
      pathPrefixes: [],
    });
  });
});

describe("SessionAuthorization scope enforcement", () => {
  test("treats omitted dimensions as unrestricted, empty arrays as fail-closed, and ANDs all dimensions", () => {
    const empty = new SessionAuthorization(["workspace.read"], {
      projectIds: [],
      workspaceIds: [],
      pathPrefixes: [],
    });
    expect(empty.allowsPath("/repo/a")).toBe(false);
    expect(empty.allowsProject({ id: "p1", path: "/repo/a" })).toBe(false);
    expect(empty.allowsWorkspace({ id: "w1", projectId: "p1", cwd: "/repo/a" })).toBe(false);
    expect(empty.allowsAgent({ workspaceId: "w1", projectId: "p1", cwd: "/repo/a" })).toBe(false);
    expect(empty.allowsTerminal({ workspaceId: "w1", projectId: "p1", cwd: "/repo/a" })).toBe(
      false,
    );

    const combined = new SessionAuthorization(["workspace.read"], {
      projectIds: ["p1"],
      pathPrefixes: ["/repo/a"],
    });
    expect(combined.allowsWorkspace({ id: "w1", projectId: "p1", cwd: "/repo/a/ws" })).toBe(true);
    expect(combined.allowsWorkspace({ id: "w2", projectId: "p2", cwd: "/repo/a/ws" })).toBe(false);
    expect(combined.allowsWorkspace({ id: "w3", projectId: "p1", cwd: "/repo/ab" })).toBe(false);
    expect(combined.allowsAgent({ workspaceId: "w1", projectId: null, cwd: "/repo/a/ws" })).toBe(
      false,
    );

    const wsOnly = new SessionAuthorization(["workspace.read"], { workspaceIds: ["w1"] });
    expect(wsOnly.allowsProject({ id: "p1", hasAllowedWorkspace: true })).toBe(true);
    expect(wsOnly.allowsProject({ id: "p2", hasAllowedWorkspace: false })).toBe(false);
    expect(wsOnly.allowsProject({ id: "p3" })).toBe(false);
  });
});

describe("runAccessAdmission", () => {
  test("assembles origin/request uniformly, preserves permission ceiling, and intersects scopes", async () => {
    let seenRequest: unknown;
    let seenOrigin: unknown;
    const finalized = await runAccessAdmission({
      authMethod: "plugin",
      transport: "http",
      originTransport: "direct",
      resumed: false,
      accountId: "acc_alice",
      permissions: ["daemon.read", "workspace.read", "workspace.write"],
      permissionCeiling: ["daemon.read", "workspace.read"],
      scope: { pathPrefixes: ["/repo"] },
      sessionMetadata: { tier: "collab" },
      resolveActorAccount: (id) => ({
        id: id ?? "system",
        service: false,
        label: "Alice",
        permissions: ["daemon.read", "workspace.read"],
        metadata: {},
      }),
      checkAccessAdmitBefore: async (request, context) => {
        seenRequest = request;
        seenOrigin = context.origin;
        return {
          kind: "allow",
          permissions: ["daemon.read", "workspace.read"],
          scope: { pathPrefixes: ["/repo/a"], projectIds: ["proj_a"] },
          sessionMetadata: { tier: "collab", narrowed: true },
        };
      },
      refresh: ({ permissionCeiling }) => ({
        kind: "admitted",
        permissions: permissionCeiling,
      }),
    });

    expect(seenRequest).toMatchObject({
      transport: "http",
      scope: { pathPrefixes: ["/repo"] },
      sessionMetadata: { tier: "collab" },
    });
    expect(seenOrigin).toEqual({ transport: "direct", sessionMetadata: { tier: "collab" } });
    expect(finalized).toMatchObject({
      kind: "admitted",
      permissionCeiling: ["daemon.read", "workspace.read"],
      scope: { pathPrefixes: ["/repo/a"], projectIds: ["proj_a"] },
      sessionMetadata: { tier: "collab", narrowed: true },
    });

    const cancelled = await runAccessAdmission({
      authMethod: "plugin",
      transport: "direct",
      originTransport: "direct",
      resumed: false,
      permissions: ["workspace.read"],
      resolveActorAccount: () => ({
        id: "system",
        service: true,
        label: "System",
        permissions: [],
        metadata: {},
      }),
      checkAccessAdmitBefore: async () => ({
        kind: "allow",
        permissions: ["workspace.read"],
      }),
      isCancelled: () => true,
    });
    expect(cancelled).toBeNull();
  });
});
