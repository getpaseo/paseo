import pino from "pino";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, test, vi } from "vitest";
import type {
  AgentSnapshotPayload,
  CreationSnapshot,
  WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import type { DaemonDatabase } from "../database/index.js";
import {
  createTestMessageReceipts,
  openTestReceiptDatabase,
  planFor,
  recordQueries,
} from "../test-utils/receipt-stores.js";
import {
  explainQuery,
  interceptDatabase,
  type RecordedQuery,
} from "../test-utils/workspace-registry.js";
import { CreationService, type CreationInput, type CreationServiceOptions } from "./index.js";

const silentLogger = pino({ level: "silent" });
const directories: string[] = [];
const databases: DaemonDatabase[] = [];
const services: CreationService[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const service of services.splice(0)) service.close();
  // Before the directories go: Windows cannot delete an open database.
  for (const database of databases.splice(0)) database.close();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const workspace: WorkspaceDescriptorPayload = {
  id: "wks_0123456789abcdef",
  projectId: "project",
  projectDisplayName: "Project",
  projectRootPath: "/project",
  workspaceDirectory: "/project/worktree",
  projectKind: "git",
  workspaceKind: "worktree",
  name: "Worktree",
  status: "running",
  statusEnteredAt: null,
  activityAt: null,
  archivingAt: null,
  scripts: [],
};
const agent: AgentSnapshotPayload = {
  id: "00000000-0000-4000-8000-000000000001",
  workspaceId: workspace.id,
  provider: "codex",
  cwd: "/project/worktree",
  model: null,
  createdAt: "2026-09-11T00:00:00Z",
  updatedAt: "2026-09-11T00:00:00Z",
  lastUserMessageAt: null,
  status: "idle",
  capabilities: {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: false,
    supportsMcpServers: false,
    supportsReasoningStream: false,
    supportsToolInvocations: true,
    supportsRewindConversation: false,
    supportsRewindFiles: false,
    supportsRewindBoth: false,
  },
  currentModeId: null,
  availableModes: [],
  pendingPermissions: [],
  persistence: null,
  title: "Start once",
  labels: {},
};
async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}
function openDatabase(directory: string): DaemonDatabase {
  const database = openTestReceiptDatabase(join(directory, "paseo.db"));
  databases.push(database);
  return database;
}
/** What a daemon killed now would find. Copying the files of an open database can tear them. */
function snapshotReceipts(from: string, to: string): void {
  const source = new DatabaseSync(join(from, "paseo.db"));
  source.prepare("VACUUM INTO ?").run(join(to, "paseo.db"));
  source.close();
}
function createService(
  database: DaemonDatabase,
  options: Partial<CreationServiceOptions> & { home: string },
): CreationService {
  const service = new CreationService({
    database,
    legacyDirectory: join(options.home, "creations"),
    logger: silentLogger,
    findLegacyAgentCreation: async () => null,
    ...options,
  });
  services.push(service);
  return service;
}
async function fixture() {
  const directory = await temporaryDirectory("creation-lifecycle-");
  const database = openDatabase(directory);
  /** A service on the same receipts, as after a restart. */
  const restart = (options: Partial<CreationServiceOptions> = {}) =>
    createService(database, { home: directory, ...options });
  const service = restart();
  const provider = deferred();
  const ready = deferred();
  const calls: string[] = [];
  const input: CreationInput = {
    kind: "workspace",
    key: "submit-one",
    request: { source: "/project", prompt: "Start once" },
    workspaceId: workspace.id,
    agentId: agent.id,
    hasAgent: true,
    hasPrompt: true,
    exists: async () => false,
    provision: async () => {
      calls.push("workspace");
      return { workspace };
    },
    createAgent: async (_id, _workspace, onReady) => {
      await provider.promise;
      calls.push("agent");
      await onReady(agent);
      calls.push("prompt");
      return { agent, initialPromptStarted: true };
    },
  };
  const updates: CreationSnapshot[] = [];
  const observe = (snapshot: CreationSnapshot) => {
    updates.push(snapshot);
    if (snapshot.phase === "workspace_ready") ready.resolve();
  };
  return {
    directory,
    database,
    restart,
    service,
    input,
    provider,
    ready,
    calls,
    updates,
    observe,
  };
}

test("workspace readiness is observable before provider startup and duplicate requests join the same work", async () => {
  const f = await fixture();
  const first = f.service.create(f.input, f.observe);
  await f.ready.promise;
  expect(f.calls).toEqual(["workspace"]);
  expect(f.updates.map((s) => s.phase)).toEqual(["accepted", "workspace_ready"]);
  expect(f.updates[0]).toMatchObject({ workspaceId: workspace.id, agentId: agent.id });
  const duplicate = f.service.create(f.input);
  f.provider.resolve();
  expect(await first).toMatchObject({ phase: "completed", error: null, workspace, agent });
  expect(await duplicate).toEqual(await first);
  expect(f.calls).toEqual(["workspace", "agent", "prompt"]);
  expect(await f.restart().create(f.input)).toEqual(await first);
  expect(f.calls).toEqual(["workspace", "agent", "prompt"]);
});

test("a failed agent startup retries only that stage with the reserved IDs", async () => {
  const f = await fixture();
  let attempts = 0;
  f.input.createAgent = async (id, readyWorkspace, onReady) => {
    attempts++;
    expect(id).toBe(agent.id);
    expect(readyWorkspace).toEqual(workspace);
    if (attempts === 1) throw new Error("provider unavailable");
    await onReady(agent);
    return { agent, initialPromptStarted: true };
  };
  expect(await f.service.create(f.input)).toMatchObject({
    phase: "failed",
    failedStage: "agent",
    outcomeUnknown: false,
    workspace,
  });
  expect(await f.restart().create(f.input)).toMatchObject({
    phase: "completed",
    agent,
  });
  expect(f.calls).toEqual(["workspace"]);
  expect(attempts).toBe(2);
});

test("an uncertain prompt outcome never resends or removes its workspace and agent", async () => {
  const f = await fixture();
  let prompts = 0;
  f.input.createAgent = async (_id, _workspace, onReady) => {
    await onReady(agent);
    prompts++;
    throw new Error("connection lost after provider accepted prompt");
  };
  const result = await f.service.create(f.input);
  expect(result).toMatchObject({
    phase: "failed",
    failedStage: "prompt",
    outcomeUnknown: true,
    workspace,
    agent,
  });
  expect(await f.restart().create(f.input)).toEqual(result);
  expect(prompts).toBe(1);
});

test("conflicting intents and resource IDs cannot start more work", async () => {
  const f = await fixture();
  const first = f.service.create(f.input, f.observe);
  await f.ready.promise;
  await expect(f.service.create({ ...f.input, request: { prompt: "changed" } })).rejects.toThrow(
    "workspace_request_key_conflict",
  );
  await expect(f.service.create({ ...f.input, key: "another-intent" })).rejects.toThrow(
    "workspace_id_conflict",
  );
  // The rejected admission stored neither a receipt nor a claim.
  const rejected = await f.service.subscribe("workspace", "another-intent", () => {});
  expect(rejected.snapshot).toBeNull();
  f.provider.resolve();
  expect(await first).toMatchObject({ phase: "completed", error: null });
  expect(f.calls).toEqual(["workspace", "agent", "prompt"]);
  // A rejection claims nothing: the free workspace ID it named stays available.
  const takenAgent = { ...f.input, key: "taken-agent", workspaceId: "wks_free" };
  await expect(f.service.create(takenAgent)).rejects.toThrow("agent_id_conflict");
  const freeAgent = { ...takenAgent, key: "free", agentId: "00000000-0000-4000-8000-000000000003" };
  expect(await f.service.create(freeAgent)).toMatchObject({ phase: "completed" });
});

test("late subscribers recover readiness and removing an observer cannot stop creation", async () => {
  const f = await fixture();
  const first = f.service.create(f.input, f.observe);
  await f.ready.promise;
  const updates: CreationSnapshot[] = [];
  const subscription = await f.service.subscribe("workspace", f.input.key, (snapshot) =>
    updates.push(snapshot),
  );
  expect(subscription.snapshot).toMatchObject({ phase: "workspace_ready", workspace });
  subscription.unsubscribe();
  f.provider.resolve();
  await first;
  expect(updates).toEqual([]);
  const completed = await f.restart().subscribe("workspace", f.input.key, () => {});
  expect(completed.snapshot).toMatchObject({ phase: "completed", agent, workspace });
  completed.unsubscribe();
});

test("omitted resource IDs are generated once and preserved on replay", async () => {
  const f = await fixture();
  f.input.workspaceId = undefined;
  f.input.agentId = undefined;
  f.input.provision = async (id) => ({ workspace: { ...workspace, id } });
  f.input.createAgent = async (id, createdWorkspace, onReady) => {
    const created = { ...agent, id, workspaceId: createdWorkspace!.id };
    await onReady(created);
    return { agent: created, initialPromptStarted: true };
  };
  const result = await f.service.create(f.input);
  expect(result.workspaceId).toMatch(/^wks_[a-f0-9]{16}$/);
  expect(result.agentId).toMatch(
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
  expect(await f.restart().create(f.input)).toEqual(result);
});

test("restart after a committed agent without a prompt completes without recreating the agent", async () => {
  const f = await fixture();
  const recoveredDirectory = await temporaryDirectory("creation-checkpoint-");
  f.input.hasPrompt = false;
  let starts = 0;
  f.input.createAgent = async (_id, _workspace, onReady) => {
    starts++;
    await onReady(agent);
    // Capture the durable state at the exact milestone a process could stop after.
    snapshotReceipts(f.directory, recoveredDirectory);
    return { agent, initialPromptStarted: false };
  };
  await f.service.create(f.input);
  const recovered = await createService(openDatabase(recoveredDirectory), {
    home: recoveredDirectory,
  }).create(f.input);
  expect(recovered).toMatchObject({ phase: "completed", workspace, agent });
  expect(starts).toBe(1);
});

test.each(["failure", "killed"] as const)(
  "a keyed agent creation without a prompt that stops after the agent is saved completes on retry (%s)",
  async (stop) => {
    const f = await fixture();
    const recoveredDirectory = await temporaryDirectory("creation-agent-saved-");
    let starts = 0;
    const input: CreationInput = {
      kind: "agent",
      key: "hub-conversation",
      request: { provider: "codex" },
      agentId: agent.id,
      hasAgent: true,
      hasPrompt: false,
      // The agent is saved before registration finishes, so the retry finds it.
      exists: async (_kind, id) => id === agent.id && starts > 0,
      readAgent: async (id) => (id === agent.id && starts > 0 ? agent : null),
      createAgent: async () => {
        starts++;
        if (stop === "killed") {
          snapshotReceipts(f.directory, recoveredDirectory);
          return { agent, initialPromptStarted: false };
        }
        throw new Error("Agent manager is shutting down");
      },
    };
    const first = await f.service.create(input);
    expect(first.phase).toBe(stop === "failure" ? "failed" : "completed");
    const restarted =
      stop === "failure"
        ? f.restart()
        : createService(openDatabase(recoveredDirectory), { home: recoveredDirectory });
    const retried = await restarted.create(input);
    expect(retried).toMatchObject({ phase: "completed", error: null, agent });
    expect(starts).toBe(1);
  },
);

test("partial provisioning without a registered workspace is not repeated", async () => {
  const f = await fixture();
  let provisions = 0;
  f.input.provision = async () => {
    provisions++;
    await writeFile(join(f.directory, "partial-checkout"), "disk was changed");
    throw new Error("Git failed after creating the checkout");
  };
  const result = await f.service.create(f.input);
  expect(result).toMatchObject({ phase: "failed", failedStage: "workspace", outcomeUnknown: true });
  expect(await f.restart().create(f.input)).toEqual(result);
  expect(provisions).toBe(1);
});

test.each(["pending", "completed"])(
  "imports a %s legacy agent receipt without creating another agent",
  async (state) => {
    const f = await fixture();
    const legacyDirectory = join(f.directory, "agent-requests");
    await mkdir(legacyDirectory);
    const request = { config: { cwd: "/project", provider: "codex" } };
    const hash = (value: unknown) =>
      createHash("sha256").update(JSON.stringify(value)).digest("hex");
    await writeFile(
      join(legacyDirectory, `${hash(["create", "old-key"])}.json`),
      JSON.stringify({
        fingerprint: hash({ ...request, type: "create_agent_request" }),
        state,
        agentId: agent.id,
      }),
    );
    const input: CreationInput = {
      kind: "agent",
      key: "old-key",
      request,
      hasAgent: true,
      hasPrompt: false,
      exists: async () => true,
      readAgent: async () => agent,
      createAgent: async () => {
        throw new Error("Must not create again");
      },
    };
    const receipts = createTestMessageReceipts(f.directory);
    const service = f.restart({
      findLegacyAgentCreation: (key) => receipts.findLegacyAgentCreation(key),
    });
    await expect(
      service.create({ ...input, request: { config: { ...request.config, cwd: "/changed" } } }),
    ).rejects.toThrow("agent_request_key_conflict");
    expect(await service.create(input)).toMatchObject({ phase: "completed", agent });
    expect(await f.restart().create(input)).toMatchObject({
      phase: "completed",
      agent,
    });
  },
);

test("observer failures are logged without failing creation", async () => {
  const f = await fixture();
  const logs: unknown[] = [];
  const logger = pino(
    { level: "warn" },
    {
      write: (line) => {
        logs.push(JSON.parse(line));
      },
    },
  );
  const service = f.restart({ logger });
  f.provider.resolve();
  const result = await service.create(f.input, () => {
    throw new Error("delivery failed");
  });
  expect(result.phase).toBe("completed");
  expect(f.calls).toEqual(["workspace", "agent", "prompt"]);
  expect(logs).toContainEqual(
    expect.objectContaining({
      level: 40,
      kind: "workspace",
      idempotencyKey: f.input.key,
      phase: "workspace_ready",
      err: expect.objectContaining({ message: "delivery failed" }),
    }),
  );
});

test("a creation the daemon stopped during reports an unknown outcome and is never rerun", async () => {
  const f = await fixture();
  const recoveredDirectory = await temporaryDirectory("creation-killed-");
  let provisions = 0;
  f.input.provision = async () => {
    provisions++;
    snapshotReceipts(f.directory, recoveredDirectory);
    return { workspace };
  };
  f.provider.resolve();
  await f.service.create(f.input);
  const recovered = createService(openDatabase(recoveredDirectory), { home: recoveredDirectory });
  const unknown = {
    phase: "failed",
    failedStage: "workspace",
    outcomeUnknown: true,
    error: "workspace_request_outcome_unknown",
  };
  const subscription = await recovered.subscribe("workspace", f.input.key, () => {});
  expect(subscription.snapshot).toMatchObject(unknown);
  expect(await recovered.create(f.input)).toMatchObject(unknown);
  expect(provisions).toBe(1);
});

const DAY_MS = 24 * 60 * 60 * 1000;

test("finished receipts and their claims are pruned after 14 days, unfinished ones never", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const f = await fixture();
  f.provider.resolve();
  await f.service.create(f.input);
  const stuck: CreationInput = {
    ...f.input,
    key: "stuck",
    workspaceId: "wks_stuck",
    agentId: "00000000-0000-4000-8000-000000000002",
    provision: async () => {
      throw new Error("Git failed after creating the checkout");
    },
  };
  await f.service.create(stuck);

  await vi.advanceTimersByTimeAsync(13 * DAY_MS);
  const kept = await f.service.subscribe("workspace", f.input.key, () => {});
  expect(kept.snapshot).toMatchObject({ phase: "completed" });

  await vi.advanceTimersByTimeAsync(2 * DAY_MS);
  const pruned = await f.service.subscribe("workspace", f.input.key, () => {});
  expect(pruned.snapshot).toBeNull();
  const unfinished = await f.service.subscribe("workspace", "stuck", () => {});
  expect(unfinished.snapshot).toMatchObject({ outcomeUnknown: true });
  // A live resource stays protected once its claim is gone, and a removed one is free again.
  const reuse = { ...f.input, key: "reuse" };
  await expect(f.service.create({ ...reuse, exists: async () => true })).rejects.toThrow(
    "workspace_id_conflict",
  );
  expect(await f.service.create(reuse)).toMatchObject({ phase: "completed" });
});

test("pruning drains more than one batch and stops at close", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const f = await fixture();
  f.database.write((sql) => {
    for (let index = 0; index < 4001; index++) {
      sql.run(
        "INSERT INTO creation_receipts VALUES (?, 'agent', 'f', NULL, 'completed', '{}', 0, ?)",
        `old-${index}`,
        Date.now() - 15 * DAY_MS,
      );
    }
  });
  const warnings: string[] = [];
  const service = f.restart({
    logger: pino({ level: "warn" }, { write: (line) => void warnings.push(line) }),
  });
  await service.initialize();
  const remaining = f.database.read((sql) =>
    sql.get<{ count: number }>("SELECT COUNT(*) AS count FROM creation_receipts"),
  );
  expect(remaining?.count).toBe(0);
  service.close();
  f.database.close();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(DAY_MS);
  expect(warnings).toEqual([]);
});

test("receipt, claim and prune statements use their indexes", async () => {
  const f = await fixture();
  const queries: RecordedQuery[] = [];
  f.provider.resolve();
  await createService(recordQueries(f.database, queries), { home: f.directory }).create(f.input);
  expect(planFor(f.database, queries, "SELECT", "creation_receipts")).toContain(
    "sqlite_autoindex_creation_receipts_1 (identity=?)",
  );
  expect(planFor(f.database, queries, "SELECT", "creation_claims")).toContain(
    "sqlite_autoindex_creation_claims_1 (claim_hash=?)",
  );
  expect(planFor(f.database, queries, "DELETE", "creation_receipts")).toContain(
    "idx_creation_receipts_prune",
  );
  // The lookup a cascading delete makes for each receipt.
  const cascade = { sql: "SELECT * FROM creation_claims WHERE identity = ?", params: ["any"] };
  expect(explainQuery(f.database, cascade).steps.join("\n")).toContain(
    "idx_creation_claims_identity",
  );
});

function sha(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function writeLegacyReceipt(
  home: string,
  name: string,
  receipt: { phase: CreationSnapshot["phase"]; inFlight?: "agent" | "prompt"; ageDays: number },
): Promise<string> {
  const identity = sha(JSON.stringify(["agent", name]));
  const directory = join(home, "creations");
  await mkdir(directory, { recursive: true });
  const file = join(directory, `${identity}.json`);
  await writeFile(
    file,
    JSON.stringify({
      fingerprint: "fingerprint",
      inFlight: receipt.inFlight ?? null,
      snapshot: {
        kind: "agent",
        idempotencyKey: name,
        revision: 1,
        phase: receipt.phase,
        error: null,
        workspaceId: null,
        agentId: `agent-of-${name}`,
      },
    }),
  );
  const modified = new Date(Date.now() - receipt.ageDays * DAY_MS);
  await utimes(file, modified, modified);
  const claim = sha(JSON.stringify(["agent", `agent-of-${name}`]));
  await writeFile(join(directory, `${claim}.claim`), identity);
  return identity;
}

function storedRows(database: DaemonDatabase) {
  return database.read((sql) => ({
    receipts: sql
      .all<{ identity: string }>("SELECT identity FROM creation_receipts ORDER BY identity")
      .map((row) => row.identity),
    claims: sql
      .all<{ identity: string }>("SELECT identity FROM creation_claims ORDER BY identity")
      .map((row) => row.identity),
  }));
}

test("imports the JSON receipts once, leaving out expired and unreadable ones", async () => {
  const f = await fixture();
  const fresh = await writeLegacyReceipt(f.directory, "fresh", { phase: "completed", ageDays: 1 });
  const unfinished = await writeLegacyReceipt(f.directory, "unfinished", {
    phase: "agent_ready",
    inFlight: "agent",
    ageDays: 90,
  });
  await writeLegacyReceipt(f.directory, "expired", { phase: "failed", ageDays: 15 });
  await writeFile(join(f.directory, "creations", `${sha("corrupt")}.json`), "{");
  // Reading this one fails, not parsing it.
  await mkdir(join(f.directory, "creations", `${sha("unreadable")}.json`));

  await f.service.initialize();

  const kept = [fresh, unfinished].sort();
  expect(storedRows(f.database)).toEqual({ receipts: kept, claims: kept });
  expect(await readdir(f.directory)).toContain("creations.migrated");
  expect(await readdir(f.directory)).not.toContain("creations");
  // An imported claim holds its ID even when the agent itself is gone.
  await expect(
    f.service.create({
      kind: "agent",
      key: "another",
      request: {},
      agentId: "agent-of-fresh",
      hasAgent: true,
      hasPrompt: false,
      exists: async () => false,
      readAgent: async () => null,
    }),
  ).rejects.toThrow("agent_id_conflict");
  // An older daemon run on this home writes JSON again. It is never imported.
  await writeLegacyReceipt(f.directory, "downgraded", { phase: "completed", ageDays: 0 });
  await f.restart().initialize();
  expect(storedRows(f.database).receipts).toEqual(kept);
});

test("import and pruning expire the same receipts", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const states = [
    { phase: "completed", expires: true },
    { phase: "failed", expires: true },
    { phase: "failed", inFlight: "agent", expires: false },
    { phase: "accepted", expires: false },
    { phase: "agent_ready", inFlight: "prompt", expires: false },
    { phase: "prompt_started", expires: false },
  ] as const;
  const writeStates = (home: string, ageDays: number) =>
    Promise.all(
      states.map((state, index) =>
        writeLegacyReceipt(home, `state-${index}`, { ...state, ageDays }),
      ),
    );

  const old = await fixture();
  const identities = await writeStates(old.directory, 15);
  const kept = identities.filter((_, index) => !states[index].expires).sort();
  await old.service.initialize();
  expect(storedRows(old.database).receipts).toEqual(kept);

  const aging = await fixture();
  await writeStates(aging.directory, 0);
  await aging.service.initialize();
  await vi.advanceTimersByTimeAsync(15 * DAY_MS);
  expect(storedRows(aging.database).receipts).toEqual(kept);
});

test("closing during the import leaves the database alone and the next start finishes", async () => {
  const f = await fixture();
  const identity = await writeLegacyReceipt(f.directory, "one", { phase: "completed", ageDays: 1 });
  const database = openDatabase(f.directory);
  const service = createService(database, { home: f.directory });

  const importing = service.initialize();
  service.close();
  database.close();
  await expect(importing).rejects.toThrow("aborted");

  await f.service.initialize();
  expect(storedRows(f.database)).toEqual({ receipts: [identity], claims: [identity] });
});

test("an import interrupted before its claims finishes on the next start", async () => {
  const f = await fixture();
  const identity = await writeLegacyReceipt(f.directory, "one", { phase: "completed", ageDays: 1 });
  const interrupted = interceptDatabase(f.database, {
    onWriteStatement: ({ sql }) => {
      if (sql.includes("INTO creation_claims")) throw new Error("killed");
    },
  });
  await expect(createService(interrupted, { home: f.directory }).initialize()).rejects.toThrow(
    "killed",
  );
  expect(storedRows(f.database)).toEqual({ receipts: [identity], claims: [] });

  await f.service.initialize();
  expect(storedRows(f.database)).toEqual({ receipts: [identity], claims: [identity] });
});

test("a rename interrupted after the import keeps the newer rows and numbers the backup", async () => {
  const f = await fixture();
  await mkdir(join(f.directory, "creations.migrated"));
  const identity = await writeLegacyReceipt(f.directory, "one", { phase: "accepted", ageDays: 1 });
  f.database.write((sql) => {
    sql.run(
      "INSERT INTO creation_receipts VALUES (?, 'agent', 'newer', NULL, 'completed', '{}', 0, ?)",
      identity,
      Date.now(),
    );
    sql.run(
      "INSERT INTO creation_store_meta VALUES ('legacy_json_import_v1', ?)",
      JSON.stringify({
        importedCount: 1,
        skippedCount: 0,
        prunedOnImportCount: 0,
        legacyDir: "pending",
      }),
    );
  });

  await f.service.initialize();

  expect(await readdir(f.directory)).toContain("creations.migrated-2");
  const row = f.database.read((sql) =>
    sql.get<{ fingerprint: string }>("SELECT fingerprint FROM creation_receipts"),
  );
  expect(row?.fingerprint).toBe("newer");
});
