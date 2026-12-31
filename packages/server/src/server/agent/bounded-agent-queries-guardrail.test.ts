import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { interceptDatabase, type RecordedQuery } from "../test-utils/database.js";
import { projectTestStoredAgent } from "./test-utils/agent-projector.js";
import { workspaceReadsFromListAll } from "../test-utils/workspace-reads.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { AgentStorageTable } from "./agent-storage-table.js";
import {
  AgentStorage,
  MAX_AGENT_QUERY_LIMIT,
  agentStorageSchema,
  parseStoredAgentRecord,
  type StoredAgentRecord,
} from "./agent-storage.js";
import { AgentDirectory } from "./directory.js";

const SERVER_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const AGENT_STORAGE_TABLE_REL = "server/agent/agent-storage-table.ts";

const EXCLUDED_DIRS = new Set([
  "test",
  "test-utils",
  "test-fixtures",
  "daemon-e2e",
  "__tests__",
  "node_modules",
  "dist",
]);

function listProductionTsFiles(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name));
        }
        continue;
      }
      if (!entry.name.endsWith(".ts")) continue;
      if (
        entry.name.endsWith(".test.ts") ||
        entry.name.endsWith(".spec.ts") ||
        entry.name.endsWith("-test.ts") ||
        entry.name === "testing.ts"
      ) {
        continue;
      }
      files.push(path.join(dir, entry.name));
    }
  };
  walk(rootDir);
  return files.sort();
}

/** Strips JS/TS comments while preserving single, double, and template string literals verbatim. */
function stripComments(source: string): string {
  return source.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match.startsWith("//") || match.startsWith("/*") ? " " : match),
  );
}

/**
 * Extracts string expressions (single/double/template literals joined by `+`) from TypeScript source
 * so multi-line concatenated SQL queries are audited as complete SQL statements.
 */
function extractStringExpressions(code: string): string[] {
  const tokenRegex =
    /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|`((?:\\.|[^`\\])*)`|(\+)|([^\s"'`+]+)/g;
  const results: string[] = [];
  let current: string | null = null;
  let expectingConcat = false;

  for (const match of code.matchAll(tokenRegex)) {
    const literal = match[1] ?? match[2] ?? match[3];
    if (literal !== undefined) {
      if (current !== null && expectingConcat) {
        current += literal;
      } else {
        if (current !== null) results.push(current);
        current = literal;
      }
      expectingConcat = false;
    } else if (match[4] === "+" && current !== null) {
      expectingConcat = true;
    } else {
      if (current !== null) {
        results.push(current);
        current = null;
      }
      expectingConcat = false;
    }
  }
  if (current !== null) results.push(current);
  return results;
}

/** Returns the SELECT projection before `FROM agents`, or null if not a SELECT ... FROM agents query. */
function selectProjectionBeforeAgents(normalizedSql: string): string | null {
  const match = /\bSELECT\s+([\s\S]+?)\s+FROM\s+agents\b/i.exec(normalizedSql);
  return match?.[1] ?? null;
}

/** True when `projection` selects raw `record_json` rather than scalar `json_extract` / `json_type`. */
function selectsRawRecordJson(projection: string): boolean {
  const stripped = projection
    .replace(/json_extract\s*\([^)]*\)/gi, "")
    .replace(/json_type\s*\([^)]*\)/gi, "");
  return /\brecord_json\b/i.test(stripped);
}

/** Summarizing aggregate queries (`COUNT(*)` or `GROUP BY workspace_id...`) that never read raw `record_json`. */
function isSummarizingAggregateSelect(normalized: string, projection: string): boolean {
  if (selectsRawRecordJson(projection)) {
    return false;
  }
  const hasAggregateFn = /\b(?:COUNT|MAX|MIN|SUM)\s*\(/i.test(projection);
  if (!hasAggregateFn) {
    return false;
  }
  const hasGroupBy = /\bGROUP\s+BY\b/i.test(normalized);
  if (!hasGroupBy) {
    return /^COUNT\s*\([^)]*\)(?:\s+AS\s+\w+)?$/i.test(projection.trim());
  }
  return /\bGROUP\s+BY\s+workspace_id(?:\s*,\s*provider)?(?:\s|$|;)/i.test(normalized);
}

const APPROVED_BOUNDED_AGENTS_PATTERNS: readonly RegExp[] = [
  // Strictly bounded queries (`LIMIT ?` or `LIMIT <n>`).
  /\bLIMIT\s+(?:\?(?=$|\s|;)|\d+\b)/i,
  // Point, batch, or range `id` lookups.
  /\bWHERE\s+id\s*=\s*\?/i,
  /\bWHERE\s+id\s+IN\s*\(/i,
  /\bWHERE\s+id\s*>=\s*\?\s+AND\s+id\s*<\s*\?/i,
  // Exact title lookup returning only `id`.
  /^SELECT\s+id\s+FROM\s+agents\s+WHERE\s+title\s*=\s*\?/i,
  // Workspace-scoped reads (`WHERE workspace_id IN (...)`).
  /\bWHERE\s+workspace_id\s+IN\s*\(/i,
  // Startup active-only cache load (`idx_agents_active`).
  /^SELECT\s+id,\s*record_json\s+FROM\s+agents\s+WHERE\s+archived_at\s+IS\s+NULL$/i,
  // Startup mid-turn archived recovery (`idx_agents_archived_mid_turn`).
  /\bWHERE\s+archived_at\s+IS\s+NOT\s+NULL\s+AND\s+\$\{IS_MID_TURN_SQL\}/i,
  // Startup missing-workspace backfill (`idx_agents_missing_workspace`).
  /^SELECT\s+id,\s*record_json\s+FROM\s+agents\s+WHERE\s+workspace_id\s+IS\s+NULL$/i,
];

/**
 * Bounded / aggregate SQL shapes allowed on `agents` inside `agent-storage-table.ts`.
 * Any new `SELECT ... FROM agents` statement that omits a `LIMIT`, key/workspace predicate,
 * non-`record_json` summarizing aggregate, or one of the documented startup partial-index reads fails.
 */
function isApprovedAgentsSelect(sql: string): boolean {
  const normalized = sql.replace(/\s+/g, " ").trim();
  const projection = selectProjectionBeforeAgents(normalized);
  if (!projection) {
    return false;
  }
  // Never allow `SELECT * FROM agents`.
  if (/(?:^|,)\s*(?:agents\.)?\*(?:\s|,|$)/i.test(projection)) {
    return false;
  }
  if (isSummarizingAggregateSelect(normalized, projection)) {
    return true;
  }
  if (APPROVED_BOUNDED_AGENTS_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true;
  }
  // Import picker slim session holdings (`idx_agents_holding_sessions`, no `record_json`).
  return (
    /\bFROM\s+agents\s+CROSS\s+JOIN\s+agent_provider_sessions\b/i.test(normalized) &&
    /\bWHERE\s+\$\{HOLDS_SESSIONS_SQL\}/i.test(normalized) &&
    !selectsRawRecordJson(projection)
  );
}

/** True when `expr` is `queryRows`'s slim SELECT prefix (verified separately at every `${selectClause}` site). */
function isQueryRowsSelectClause(sql: string): boolean {
  const normalized = sql.replace(/\s+/g, " ").trim();
  if (!/\$\{sortSelects\.join\(", "\)\}\s+FROM\s+agents\s+WHERE$/i.test(normalized)) {
    return false;
  }
  const selectPart = normalized.slice(0, normalized.toUpperCase().indexOf(" FROM AGENTS"));
  const withoutJsonExtract = selectPart.replace(/json_extract\s*\([^)]*\)/gi, "");
  return !/\brecord_json\b/i.test(withoutJsonExtract);
}

describe("Bounded agent queries permanent regression guardrails", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function openTestDb(): { db: DaemonDatabase; dir: string; queries: RecordedQuery[] } {
    const dir = createTempDirSync("bounded-guardrail-");
    const rawDb = openDaemonDatabase({
      path: ":memory:",
      modules: [agentStorageSchema],
      logger: createTestLogger(),
    });
    const queries: RecordedQuery[] = [];
    const db = interceptDatabase(rawDb, { onQuery: (q) => queries.push(q) });
    cleanups.push(() => {
      rawDb.close();
      removeTempDirSync(dir);
    });
    return { db, dir, queries };
  }

  test("AgentStorageTable, AgentStorage, and AgentDirectory do not expose unbounded listing methods", () => {
    expect("readAll" in AgentStorageTable.prototype).toBe(false);
    expect("readOrdered" in AgentStorageTable.prototype).toBe(false);
    expect("listAll" in AgentStorage.prototype).toBe(false);
    expect("listOrdered" in AgentStorage.prototype).toBe(false);
    expect("listCandidates" in AgentDirectory.prototype).toBe(false);
    expect(AgentStorage.prototype.listActive.length).toBe(0);
  });

  test("AgentStorage.listActive and AgentDirectory.list only return unarchived agents even if includeArchived is forced at runtime", async () => {
    const { db, dir, queries } = openTestDb();
    const storage = new AgentStorage(path.join(dir, "agents"), createTestLogger(), {
      database: db,
    });
    const base: Omit<StoredAgentRecord, "id"> = {
      provider: "codex",
      cwd: dir,
      workspaceId: "ws-1",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      labels: {},
      metadata: {},
      lastStatus: "idle",
    };
    await storage.upsert({ ...base, id: "active-1" });
    await storage.upsert({ ...base, id: "archived-1", archivedAt: "2026-03-02T00:00:00.000Z" });

    queries.length = 0;
    const activeFromStorage = await Reflect.apply(storage.listActive, storage, [
      { includeArchived: true },
    ]);
    expect(activeFromStorage.map((record) => record.id)).toEqual(["active-1"]);
    expect(queries).toEqual([]);

    const workspace: PersistedWorkspaceRecord = {
      workspaceId: "ws-1",
      projectId: "proj-1",
      cwd: dir,
      kind: "local_checkout",
      displayName: "ws-1",
      background: false,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    };
    const directory = new AgentDirectory({
      storage,
      manager: { listAgents: () => [], listBusyAgentIds: () => [] },
      workspaces: {
        ...workspaceReadsFromListAll,
        listAll: async () => [workspace],
        get: async (id) => (id === workspace.workspaceId ? workspace : null),
      },
      projectLive: () => {
        throw new Error("No live agents");
      },
      projectStored: (record, providers) =>
        projectTestStoredAgent(record, { validProviders: providers }),
      isProviderVisible: () => true,
      registeredProviders: () => ["codex"],
    });

    const activeFromDirectory = await directory.list({
      includeArchived: true,
    } as Parameters<AgentDirectory["list"]>[0]);
    expect(activeFromDirectory.map((agent) => agent.id)).toEqual(["active-1"]);
  });

  test("queryRows strictly rejects non-positive, non-integer, non-finite, and over-limit bounds", async () => {
    expect(MAX_AGENT_QUERY_LIMIT).toBe(500);
    const { db, dir } = openTestDb();
    const table = new AgentStorageTable(db, (json) => parseStoredAgentRecord(JSON.parse(json)));
    const storage = new AgentStorage(path.join(dir, "agents"), createTestLogger(), {
      database: db,
    });
    const invalidLimits = [
      0,
      -1,
      -500,
      MAX_AGENT_QUERY_LIMIT + 1,
      1000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
    ];

    for (const limit of invalidLimits) {
      const query = {
        filter: { archived: "include" as const },
        order: {
          kind: "sort" as const,
          specs: [{ key: "updated_at" as const, direction: "desc" as const }],
        },
        limit,
      };
      expect(() => table.queryRows(query), `table.queryRows limit=${String(limit)}`).toThrow(
        RangeError,
      );
      await expect(
        storage.queryRows(query),
        `storage.queryRows limit=${String(limit)}`,
      ).rejects.toThrow(RangeError);
    }
  });

  test("production source contains zero unbounded agent listing APIs or test-utils imports", () => {
    const files = listProductionTsFiles(SERVER_SRC_DIR);
    expect(files.length).toBeGreaterThan(50);

    const violations: string[] = [];
    for (const filePath of files) {
      const rel = path.relative(SERVER_SRC_DIR, filePath).replace(/\\/g, "/");
      const code = stripComments(readFileSync(filePath, "utf8"));

      if (/\bfrom\s+["'][^"']*test-utils\b/.test(code)) {
        violations.push(`${rel}: imports from test-utils`);
      }
      if (/\b(readOrdered|listOrdered|listCandidates)\b/.test(code)) {
        violations.push(`${rel}: references deleted readOrdered/listOrdered/listCandidates`);
      }
      if (
        (rel === AGENT_STORAGE_TABLE_REL ||
          rel === "server/agent/agent-storage.ts" ||
          rel === "server/agent/directory.ts") &&
        /\b(readAll|listAll)\b/.test(code)
      ) {
        violations.push(`${rel}: defines or references readAll/listAll`);
      }
      if (/\b(?:agentStorage|agentTable|agentsTable)\.(?:readAll|listAll)\b/.test(code)) {
        violations.push(`${rel}: calls readAll/listAll on agent storage/table`);
      }
      if (/\.listActive\s*\(\s*\{[^)]*\bincludeArchived\b/.test(code)) {
        violations.push(`${rel}: passes includeArchived to listActive`);
      }
    }

    expect(violations).toEqual([]);
  });

  test("production SQL contains zero unbounded SELECT ... FROM agents statements", () => {
    const files = listProductionTsFiles(SERVER_SRC_DIR);
    const violations: string[] = [];

    for (const filePath of files) {
      const rel = path.relative(SERVER_SRC_DIR, filePath).replace(/\\/g, "/");
      const code = stripComments(readFileSync(filePath, "utf8"));
      const strings = extractStringExpressions(code);

      for (const expr of strings) {
        if (!/\bSELECT\b[\s\S]*\bFROM\s+agents\b/i.test(expr)) continue;
        if (rel !== AGENT_STORAGE_TABLE_REL) {
          violations.push(
            `${rel}: raw SELECT ... FROM agents outside ${AGENT_STORAGE_TABLE_REL}: ${expr}`,
          );
          continue;
        }
        if (isQueryRowsSelectClause(expr)) {
          continue;
        }
        if (!isApprovedAgentsSelect(expr)) {
          violations.push(`${rel}: unapproved/unbounded agents SELECT: ${expr}`);
        }
      }

      if (rel === AGENT_STORAGE_TABLE_REL) {
        const selectClauseUsages = strings.filter((expr) => expr.includes("${selectClause}"));
        expect(selectClauseUsages.length).toBeGreaterThanOrEqual(1);
        for (const usage of selectClauseUsages) {
          if (!/\bLIMIT\s+\?\s*$/i.test(usage.trim())) {
            violations.push(`${rel}: selectClause used without trailing LIMIT ?: ${usage}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  test("SQL classifier rejects unbounded GROUP BY / wildcard reads and accepts bounded LIMIT ? queries", () => {
    const rejected = [
      "SELECT * FROM agents",
      "SELECT * FROM agents LIMIT 10",
      "SELECT id, record_json FROM agents",
      "SELECT id, record_json FROM agents GROUP BY id",
      "SELECT id, record_json, COUNT(*) FROM agents GROUP BY workspace_id",
      "SELECT id FROM agents GROUP BY id",
      "SELECT id, COUNT(*) FROM agents",
      "SELECT id, record_json FROM agents WHERE internal = 0",
      "SELECT id, record_json FROM agents ORDER BY updated_at DESC",
    ];
    for (const sql of rejected) {
      expect(isApprovedAgentsSelect(sql), `should reject: ${sql}`).toBe(false);
    }

    const accepted = [
      "SELECT id FROM agents LIMIT ?",
      "SELECT id, record_json FROM agents ORDER BY updated_at DESC LIMIT 1",
      "SELECT COUNT(*) AS count FROM agents",
      "SELECT workspace_id AS workspaceId, COUNT(*) AS count FROM agents WHERE internal = 0 GROUP BY workspace_id",
      "SELECT workspace_id AS workspaceId, provider, MAX(updated_at) AS updatedAt FROM agents WHERE archived_at IS NOT NULL GROUP BY workspace_id, provider",
      "SELECT id, record_json FROM agents WHERE id = ?",
    ];
    for (const sql of accepted) {
      expect(isApprovedAgentsSelect(sql), `should accept: ${sql}`).toBe(true);
    }
  });
});
