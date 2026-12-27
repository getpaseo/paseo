#!/usr/bin/env npx tsx

/**
 * Phase 11: Agent Archive Command Tests
 *
 * Tests the agent archive command - archiving (soft-delete) agents.
 */

import assert from "node:assert";
import { createTempDirs, runPaseoCli, startTestDaemon } from "./helpers/test-daemon.ts";
import { writeFile } from "fs/promises";
import { join } from "path";

const TARGET_AGENT_ID = "11111111-2222-4333-8444-555555555555";

/**
 * A PASEO_HOME whose archive-inclusive agent listing overflows one page.
 * `fetch_agents` answers at most 200 entries, so the older unarchived agent
 * sits behind 201 newer archived ones and never appears on the first page.
 */
async function seedHomePastPageCap(
  targetAgentId: string,
  newerAgentCount = 201,
): Promise<{ paseoHome: string; workDir: string }> {
  const dirs = await createTempDirs();
  const olderAt = "2026-09-03T18:29:21.949Z";
  const newerAt = "2026-09-10T12:00:00.000Z";

  const writeRecord = (record: Record<string, unknown>) =>
    writeFile(
      join(dirs.paseoHome, "agents", `${record.id as string}.json`),
      JSON.stringify(record, null, 2),
    );

  await writeRecord({
    id: targetAgentId,
    provider: "codex",
    cwd: dirs.workDir,
    createdAt: olderAt,
    updatedAt: olderAt,
    title: "finished agent",
    labels: {},
    lastStatus: "closed",
    requiresAttention: true,
    attentionReason: "finished",
  });

  await Promise.all(
    Array.from({ length: newerAgentCount }, (_unused, index) =>
      writeRecord({
        id: `aaaaaaaa-0000-4000-8000-${String(index).padStart(12, "0")}`,
        provider: "codex",
        cwd: dirs.workDir,
        createdAt: newerAt,
        updatedAt: newerAt,
        title: `archived ${index}`,
        labels: {},
        lastStatus: "closed",
        archivedAt: newerAt,
      }),
    ),
  );

  return dirs;
}

/** The CLI writes its JSON error to stderr, after any Node warnings. */
function parseJsonError(stderr: string): unknown {
  const start = stderr.indexOf("{");
  assert(start >= 0, `expected a JSON error, got: ${stderr}`);
  return JSON.parse(stderr.slice(start));
}

console.log("=== Agent Archive Command Tests ===\n");

{
  // Test 8: archives an agent that sits past the agent listing page cap
  {
    console.log("Test 8: archives an agent past the agent listing page cap");
    const daemon = await startTestDaemon(await seedHomePastPageCap(TARGET_AGENT_ID));
    const host = `127.0.0.1:${daemon.port}`;
    try {
      const listed = await runPaseoCli(daemon, [
        "agent",
        "ls",
        "--global",
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(listed.exitCode, 0, listed.stderr);
      assert(
        (JSON.parse(listed.stdout) as Array<{ id: string }>).some((a) => a.id === TARGET_AGENT_ID),
        "the agent should be listed before it is archived",
      );

      const detached = await runPaseoCli(daemon, [
        "agent",
        "detach",
        TARGET_AGENT_ID,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(detached.exitCode, 0, detached.stdout + detached.stderr);

      const archived = await runPaseoCli(daemon, [
        "agent",
        "archive",
        TARGET_AGENT_ID,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(archived.exitCode, 0, archived.stdout + archived.stderr);
      const result = JSON.parse(archived.stdout) as { agentId: string; status: string };
      assert.strictEqual(result.agentId, TARGET_AGENT_ID);
      assert.strictEqual(result.status, "archived");

      const remaining = await runPaseoCli(daemon, [
        "agent",
        "ls",
        "--global",
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(remaining.exitCode, 0, remaining.stderr);
      assert(
        !(JSON.parse(remaining.stdout) as Array<{ id: string }>).some(
          (a) => a.id === TARGET_AGENT_ID,
        ),
        "the archived agent should leave the active list",
      );

      const repeated = await runPaseoCli(daemon, [
        "agent",
        "archive",
        TARGET_AGENT_ID,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(repeated.exitCode, 1);
      assert.strictEqual(
        (parseJsonError(repeated.stderr) as { error: { code: string } }).error.code,
        "AGENT_ALREADY_ARCHIVED",
      );

      const missing = await runPaseoCli(daemon, [
        "agent",
        "archive",
        "no-such-agent",
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(missing.exitCode, 1);
      assert.deepStrictEqual(parseJsonError(missing.stderr), {
        error: {
          code: "AGENT_NOT_FOUND",
          message: "Agent not found: no-such-agent",
          details: 'Use "paseo ls" to list available agents',
        },
      });
    } finally {
      await daemon.stop();
    }
    console.log("✓ archives an agent past the agent listing page cap\n");
  }
  // Tests 9-12 share one daemon with distinct seeded agents so we avoid four redundant daemon boots.
  {
    const dirs = await createTempDirs();
    const olderAt = "2026-09-03T18:29:21.949Z";
    const writeAgent = (record: Record<string, unknown>) =>
      writeFile(
        join(dirs.paseoHome, "agents", `${record.id as string}.json`),
        JSON.stringify(record, null, 2),
      );

    // Three distinct agents for case-insensitive title, unique partial title, and hex prefix lookup.
    const identifierCases = [
      {
        id: "abcdef11-2222-4333-8444-555555555555",
        title: "finished case agent",
        query: "FINISHED CASE AGENT",
      },
      {
        id: "abcdef22-2222-4333-8444-555555555555",
        title: "unique partial match",
        query: "que partial mat",
      },
      {
        id: "abcdef33-2222-4333-8444-555555555555",
        title: "prefix target agent",
        query: "ABCDEF33",
      },
    ] as const;

    const orphanId = "9eac296c-4d60-4189-a0b5-ae71dd9c6ad9";
    const missingProviderId = "22222222-2222-4333-8444-555555555555";
    const missingId = "8eac296c-4d60-4189-a0b5-ae71dd9c6ad9";
    const titledId = "c9a97e5d-4a92-4646-a016-53032146d0a1";

    await Promise.all([
      ...identifierCases.map((entry) =>
        writeAgent({
          id: entry.id,
          provider: "codex",
          cwd: dirs.workDir,
          createdAt: olderAt,
          updatedAt: olderAt,
          title: entry.title,
          labels: {},
          lastStatus: "closed",
        }),
      ),
      writeAgent({
        id: orphanId,
        provider: "codex",
        cwd: dirs.workDir,
        workspaceId: "deleted-workspace-id",
        createdAt: olderAt,
        updatedAt: olderAt,
        title: "orphaned agent",
        labels: {},
        lastStatus: "closed",
      }),
      writeAgent({
        id: missingProviderId,
        provider: "not-a-registered-provider",
        cwd: dirs.workDir,
        createdAt: olderAt,
        updatedAt: olderAt,
        title: "provider gone",
        labels: {},
        lastStatus: "closed",
      }),
      writeAgent({
        id: titledId,
        provider: "codex",
        cwd: dirs.workDir,
        workspaceId: "deleted-workspace-id",
        createdAt: olderAt,
        updatedAt: olderAt,
        title: missingId,
        labels: {},
        lastStatus: "closed",
      }),
    ]);

    const daemon = await startTestDaemon(dirs);
    const host = `127.0.0.1:${daemon.port}`;
    try {
      // Test 9: Keep archive's existing case-insensitive and unique partial-name inputs working.
      for (const entry of identifierCases) {
        console.log(`Test 9: archives by existing identifier form: ${entry.query}`);
        const archived = await runPaseoCli(daemon, [
          "agent",
          "archive",
          entry.query,
          "--json",
          "--host",
          host,
        ]);
        assert.strictEqual(archived.exitCode, 0, archived.stdout + archived.stderr);
        const result = JSON.parse(archived.stdout) as { agentId: string; status: string };
        assert.strictEqual(result.agentId, entry.id);
        assert.strictEqual(result.status, "archived");
      }

      // Test 10: archives an agent whose workspace no longer exists (omitted from agent ls)
      console.log("Test 10: archives an agent whose workspace was deleted");
      const listed = await runPaseoCli(daemon, ["agent", "ls", "-ag", "--json", "--host", host]);
      assert.strictEqual(listed.exitCode, 0, listed.stderr);
      const listedIds = new Set(
        (JSON.parse(listed.stdout) as Array<{ id: string }>).map((a) => a.id),
      );
      assert(!listedIds.has(orphanId), "orphaned agent should be omitted from agent ls");
      assert(!listedIds.has(titledId), "orphaned titled agent should be omitted from agent ls");

      const inspected = await runPaseoCli(daemon, [
        "agent",
        "inspect",
        orphanId,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(inspected.exitCode, 0, inspected.stderr);
      assert.strictEqual((JSON.parse(inspected.stdout) as { Archived: boolean }).Archived, false);

      const detached = await runPaseoCli(daemon, [
        "agent",
        "detach",
        orphanId,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(detached.exitCode, 0, detached.stdout + detached.stderr);
      assert.deepStrictEqual(JSON.parse(detached.stdout), {
        agentId: orphanId,
        status: "detached",
      });

      const reloaded = await runPaseoCli(daemon, [
        "agent",
        "reload",
        orphanId,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(reloaded.exitCode, 1);
      assert.strictEqual(
        (parseJsonError(reloaded.stderr) as { error: { code: string } }).error.code,
        "agent_refresh_failed",
      );

      const archivedOrphan = await runPaseoCli(daemon, [
        "agent",
        "archive",
        orphanId,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(archivedOrphan.exitCode, 0, archivedOrphan.stdout + archivedOrphan.stderr);
      const orphanResult = JSON.parse(archivedOrphan.stdout) as {
        agentId: string;
        status: string;
      };
      assert.strictEqual(orphanResult.agentId, orphanId);
      assert.strictEqual(orphanResult.status, "archived");
      console.log("✓ archives an agent whose workspace was deleted\n");

      // Test 11: archives an agent whose provider is not available
      console.log("Test 11: archives an agent whose provider is not available");
      const archivedMissingProvider = await runPaseoCli(daemon, [
        "agent",
        "archive",
        missingProviderId,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(
        archivedMissingProvider.exitCode,
        0,
        archivedMissingProvider.stdout + archivedMissingProvider.stderr,
      );
      assert.strictEqual(
        (JSON.parse(archivedMissingProvider.stdout) as { agentId: string }).agentId,
        missingProviderId,
      );
      console.log("✓ archives an agent whose provider is not available\n");

      // Test 12: a missing full ID never resolves to an unlisted agent titled with it
      console.log("Test 12: a missing full ID does not archive an agent titled with it");
      for (const command of ["archive", "detach", "reload"]) {
        const result = await runPaseoCli(daemon, [
          "agent",
          command,
          missingId,
          "--json",
          "--host",
          host,
        ]);
        assert.strictEqual(result.exitCode, 1, `${command}: ${result.stdout}`);
        assert.strictEqual(
          (parseJsonError(result.stderr) as { error: { code: string } }).error.code,
          "AGENT_NOT_FOUND",
          `${command}: ${result.stderr}`,
        );
      }

      const titled = await runPaseoCli(daemon, [
        "agent",
        "inspect",
        titledId,
        "--json",
        "--host",
        host,
      ]);
      assert.strictEqual(titled.exitCode, 0, titled.stderr);
      assert.strictEqual((JSON.parse(titled.stdout) as { Archived: boolean }).Archived, false);
      console.log("✓ a missing full ID does not archive an agent titled with it\n");
    } finally {
      await daemon.stop();
    }
  }
}

console.log("=== All agent archive tests passed ===");
