import { expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { ActivitySummaryGrants, sharesWorkspace } from "./activity-summary.js";

test("a reader policy replaces only that reader's legacy grants and survives restart", async () => {
  const home = await createTempDir("summary-grants-");
  try {
    const grants = await ActivitySummaryGrants.open(home);
    const first = await grants.issue("reader", { workspaceId: "one" });
    const second = await grants.issue("reader", { workspaceId: "two" });
    const independent = await grants.issue("other", { workspaceId: "two" });
    const reopened = await ActivitySummaryGrants.open(home);
    const legacy = await reopened.authenticate(first.token);
    if (!legacy) throw new Error("Missing legacy grant");
    expect(sharesWorkspace(legacy, "future")).toBe(false);
    const policy = {
      defaultAccess: "all" as const,
      overrides: [{ workspaceId: "two", access: "exclude" as const }],
    };
    const current = await reopened.issue("reader", { policy });
    const restored = await ActivitySummaryGrants.open(home);
    expect(await restored.authenticate(first.token)).toBeNull();
    expect(await restored.authenticate(second.token)).toBeNull();
    expect(await restored.authenticate(independent.token)).toBeTruthy();
    const grant = await restored.authenticate(current.token);
    if (!grant) throw new Error("Missing policy");
    expect(sharesWorkspace(grant, "future")).toBe(true);
    expect(sharesWorkspace(grant, "two")).toBe(false);
    expect(await restored.list()).toEqual({
      summaryGrants: [{ id: independent.id, sourceId: "other", workspaceId: "two" }],
      summaryPolicies: [{ id: current.id, sourceId: "reader", policy }],
    });
    await restored.revoke(current.id);
    expect(await (await ActivitySummaryGrants.open(home)).authenticate(current.token)).toBeNull();
  } finally {
    await removeTempDir(home);
  }
});

test("failed installs leave workspace credentials and policy exclusions active across restart", async () => {
  const home = await createTempDir("summary-install-");
  try {
    const grants = await ActivitySummaryGrants.open(home);
    const workspace = { workspaceId: "one" };
    const existing = await grants.issue("reader", workspace);
    const refresh = await grants.issue("reader", workspace, true);
    expect(await grants.authenticate(refresh.token)).toBeNull();
    expect(await grants.authenticate(existing.token)).toMatchObject(workspace);
    const scope = {
      policy: {
        defaultAccess: "all" as const,
        overrides: [{ workspaceId: "secret", access: "exclude" as const }],
      },
    };
    const migration = await grants.issue("reader", scope, true);
    await expect(grants.activate(refresh.id)).rejects.toThrow();
    expect(await grants.authenticate(existing.token)).toMatchObject(workspace);
    await grants.activate(migration.id);
    expect(await grants.authenticate(existing.token)).toBeNull();
    const edit = await grants.issue(
      "reader",
      { policy: { defaultAccess: "all", overrides: [] } },
      true,
    );
    const restored = await ActivitySummaryGrants.open(home);
    expect(await restored.authenticate(edit.token)).toBeNull();
    expect(await restored.authenticate(migration.token)).toMatchObject(scope);
    expect((await restored.list()).summaryPolicies).toEqual([
      { id: migration.id, sourceId: "reader", ...scope },
    ]);
    const stale = await restored.issue("reader", scope, true);
    await restored.revoke(migration.id);
    await expect(restored.activate(stale.id)).rejects.toThrow();
    expect(await restored.authenticate(stale.token)).toBeNull();
  } finally {
    await removeTempDir(home);
  }
});
