import pino from "pino";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type {
  AgentSnapshotPayload,
  CreationSnapshot,
  WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { CreationService, CreationPermissionError, type CreationInput } from "./index.js";

import {
  UnknownBranchError,
  BranchAlreadyCheckedOutError,
  InvalidGitBranchNameError,
} from "../../utils/worktree.js";
import { MissingCheckoutTargetError } from "../resolve-worktree-creation-intent.js";
import { WorkspaceProvisioningError } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import { WorktreeRequestError } from "../worktree-errors.js";

const silentLogger = pino({ level: "silent" });
const directories: string[] = [];
afterEach(async () => {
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
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "creation-lifecycle-"));
  directories.push(directory);
  const service = new CreationService(directory, silentLogger);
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
  return { directory, service, input, provider, ready, calls, updates, observe };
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
  expect(await new CreationService(f.directory, silentLogger).create(f.input)).toEqual(await first);
  expect(f.calls).toEqual(["workspace", "agent", "prompt"]);
});

test("authorization guards an existing creation before joining it or receiving progress", async () => {
  const f = await fixture();
  const first = f.service.create(f.input, f.observe);
  const deniedUpdates: CreationSnapshot[] = [];
  const denied = {
    ...f.input,
    authorizeExisting: () => {
      throw new CreationPermissionError("Denied by fixture");
    },
  };
  try {
    await f.ready.promise;
    await expect(
      f.service.create(denied, (snapshot) => deniedUpdates.push(snapshot)),
    ).rejects.toMatchObject({ code: "permission_denied" });
  } finally {
    f.provider.resolve();
    await first;
  }
  expect(deniedUpdates).toEqual([]);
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
  expect(await new CreationService(f.directory, silentLogger).create(f.input)).toMatchObject({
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
  expect(await new CreationService(f.directory, silentLogger).create(f.input)).toEqual(result);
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
  f.provider.resolve();
  expect(await first).toMatchObject({ phase: "completed", error: null });
  expect(f.calls).toEqual(["workspace", "agent", "prompt"]);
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
  const completed = await new CreationService(f.directory, silentLogger).subscribe(
    "workspace",
    f.input.key,
    () => {},
  );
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
  expect(await new CreationService(f.directory, silentLogger).create(f.input)).toEqual(result);
});

test("restart after a committed agent without a prompt completes without recreating the agent", async () => {
  const f = await fixture();
  const recoveredDirectory = await mkdtemp(join(tmpdir(), "creation-checkpoint-"));
  directories.push(recoveredDirectory);
  f.input.hasPrompt = false;
  let starts = 0;
  f.input.createAgent = async (_id, _workspace, onReady) => {
    starts++;
    await onReady(agent);
    // Capture the durable state at the exact milestone a process could stop after.
    await cp(f.directory, recoveredDirectory, { recursive: true });
    return { agent, initialPromptStarted: false };
  };
  await f.service.create(f.input);
  const recovered = await new CreationService(recoveredDirectory, silentLogger).create(f.input);
  expect(recovered).toMatchObject({ phase: "completed", workspace, agent });
  expect(starts).toBe(1);
});

test.each(["failure", "killed"] as const)(
  "a keyed agent creation without a prompt that stops after the agent is saved completes on retry (%s)",
  async (stop) => {
    const f = await fixture();
    const recoveredDirectory = await mkdtemp(join(tmpdir(), "creation-agent-saved-"));
    directories.push(recoveredDirectory);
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
          await cp(f.directory, recoveredDirectory, { recursive: true });
          return { agent, initialPromptStarted: false };
        }
        throw new Error("Agent manager is shutting down");
      },
    };
    const first = await f.service.create(input);
    expect(first.phase).toBe(stop === "failure" ? "failed" : "completed");
    const directory = stop === "failure" ? f.directory : recoveredDirectory;
    const retried = await new CreationService(directory, silentLogger).create(input);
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
  expect(await new CreationService(f.directory, silentLogger).create(f.input)).toEqual(result);
  expect(provisions).toBe(1);
});

test.each(["pending", "completed"])(
  "imports a %s legacy agent receipt without creating another agent",
  async (state) => {
    const f = await fixture();
    const legacyDirectory = join(f.directory, "legacy");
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
    const service = new CreationService(f.directory, silentLogger, undefined, legacyDirectory);
    await expect(
      service.create({ ...input, request: { config: { ...request.config, cwd: "/changed" } } }),
    ).rejects.toThrow("agent_request_key_conflict");
    expect(await service.create(input)).toMatchObject({ phase: "completed", agent });
    expect(await new CreationService(f.directory, silentLogger).create(input)).toMatchObject({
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
  const service = new CreationService(f.directory, logger);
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

test.each([
  { kind: "workspace", phase: "accepted" },
  { kind: "workspace", phase: "workspace_ready" },
  { kind: "agent", phase: "accepted" },
] as const)(
  "settles an orphaned $kind/$phase receipt with no in-flight stage after restart",
  async ({ kind, phase }) => {
    const f = await fixture();
    const identity = createHash("sha256")
      .update(JSON.stringify([kind, f.input.key]))
      .digest("hex");
    const snapshot = {
      kind,
      phase,
      idempotencyKey: f.input.key,
      revision: 1,
      error: null,
      workspaceId: workspace.id,
      agentId: agent.id,
      ...(phase === "workspace_ready" ? { workspace } : {}),
    };
    await writeFile(
      join(f.directory, `${identity}.json`),
      JSON.stringify({ fingerprint: "persisted", inFlight: null, snapshot }),
    );
    const updates: CreationSnapshot[] = [];
    const subscription = await new CreationService(f.directory, silentLogger).subscribe(
      kind,
      f.input.key,
      (update) => updates.push(update),
    );
    expect(subscription.snapshot).toMatchObject({
      kind,
      phase: "failed",
      outcomeUnknown: true,
      error: `${kind}_request_outcome_unknown`,
      revision: 2,
    });
    expect(updates).toEqual([subscription.snapshot]);
    subscription.unsubscribe();
    const repeated = await new CreationService(f.directory, silentLogger).subscribe(
      kind,
      f.input.key,
      () => {},
    );
    expect(repeated.snapshot).toEqual(subscription.snapshot);
    repeated.unsubscribe();
    expect(f.calls).toEqual([]);
  },
);

test.each([
  {
    kind: "workspace",
    phase: "prompt_started",
    hasAgent: true,
    hasPrompt: true,
    inFlight: null,
    expected: "completed",
  },
  {
    kind: "agent",
    phase: "prompt_started",
    hasAgent: true,
    hasPrompt: true,
    inFlight: null,
    expected: "completed",
  },
  {
    kind: "workspace",
    phase: "agent_ready",
    hasAgent: true,
    hasPrompt: false,
    inFlight: null,
    expected: "completed",
  },
  {
    kind: "workspace",
    phase: "workspace_ready",
    hasAgent: false,
    hasPrompt: false,
    inFlight: null,
    expected: "completed",
  },
  {
    kind: "workspace",
    phase: "agent_ready",
    hasAgent: true,
    hasPrompt: true,
    inFlight: "prompt",
    expected: "failed",
  },
] as const)(
  "settles the saved $kind/$phase checkpoint as $expected (in-flight: $inFlight)",
  async (checkpoint) => {
    const f = await fixture();
    const base = { ...f.input, hasAgent: checkpoint.hasAgent, hasPrompt: checkpoint.hasPrompt };
    const input: CreationInput =
      checkpoint.kind === "agent"
        ? { ...base, kind: "agent", provision: undefined, readAgent: async () => agent }
        : base;
    if (!checkpoint.hasPrompt) {
      input.createAgent = async (_id, _workspace, onReady) => {
        f.calls.push("agent");
        await onReady(agent);
        return { agent, initialPromptStarted: false };
      };
    }
    f.provider.resolve();
    const completed = await f.service.create(input);
    const calls = [...f.calls];
    const identity = createHash("sha256")
      .update(JSON.stringify([input.kind, input.key]))
      .digest("hex");
    const file = join(f.directory, `${identity}.json`);
    const record = JSON.parse(await readFile(file, "utf8"));
    record.inFlight = checkpoint.inFlight;
    record.snapshot = { ...completed, phase: checkpoint.phase, revision: completed.revision - 1 };
    await writeFile(file, JSON.stringify(record));
    const restored = new CreationService(f.directory, silentLogger);
    const updates: CreationSnapshot[] = [];
    const subscription = await restored.subscribe(input.kind, input.key, (snapshot) =>
      updates.push(snapshot),
    );
    expect(subscription.snapshot).toMatchObject({
      phase: checkpoint.expected,
      workspaceId: completed.workspaceId,
      agentId: completed.agentId,
    });
    expect(subscription.snapshot?.outcomeUnknown === true).toBe(checkpoint.expected === "failed");
    expect(updates).toEqual([subscription.snapshot]);
    subscription.unsubscribe();
    expect(await restored.create(input)).toEqual(subscription.snapshot);
    expect(f.calls).toEqual(calls);
    const replay = await new CreationService(f.directory, silentLogger).subscribe(
      input.kind,
      input.key,
      () => {},
    );
    expect(replay.snapshot).toEqual(subscription.snapshot);
    replay.unsubscribe();
  },
);

test("validates committed resources before publishing an orphan as completed", async () => {
  const f = await fixture();
  f.provider.resolve();
  await f.service.create(f.input);
  const identity = createHash("sha256")
    .update(JSON.stringify([f.input.kind, f.input.key]))
    .digest("hex");
  const file = join(f.directory, `${identity}.json`);
  const record = JSON.parse(await readFile(file, "utf8"));
  record.snapshot.phase = "prompt_started";
  await writeFile(file, JSON.stringify(record));
  const updates: CreationSnapshot[] = [];
  const restored = new CreationService(f.directory, silentLogger, async () => {
    throw new Error("Previously created agent no longer exists");
  });
  await expect(
    restored.subscribe(f.input.kind, f.input.key, (snapshot) => updates.push(snapshot)),
  ).rejects.toThrow("Previously created agent no longer exists");
  expect(updates).toEqual([]);
  expect(JSON.parse(await readFile(file, "utf8")).snapshot.phase).toBe("prompt_started");
});

test.each([
  { code: "invalid_branch_name", error: new InvalidGitBranchNameError("bad..name") },
  {
    code: "invalid_branch_name",
    error: new WorktreeRequestError({
      error: {
        code: "invalid_branch_name",
        message: "Invalid branch name",
      },
    }),
  },
  {
    code: "permission_denied",
    error: new CreationPermissionError("Session is not authorized to create an agent"),
  },
  { code: "unknown_project", error: new WorkspaceProvisioningError("unknown_project", "deleted") },
  {
    code: "archived_project",
    error: new WorkspaceProvisioningError("archived_project", "archived"),
  },
  {
    code: "unknown_branch",
    error: new UnknownBranchError({ branchName: "deleted", cwd: "/project" }),
  },
  { code: "branch_already_checked_out", error: new BranchAlreadyCheckedOutError("main") },
  { code: "missing_checkout_target", error: new MissingCheckoutTargetError() },
  {
    code: "unknown_branch",
    error: new WorktreeRequestError({
      error: { code: "unknown_branch", message: "Unknown branch: deleted" },
    }),
  },
])(
  "keeps $code validation conclusively retryable after receipt reload ($error.name)",
  async ({ code, error }) => {
    const f = await fixture();
    let valid = false;
    let provisions = 0;
    f.input.provision = async () => {
      provisions += 1;
      if (!valid) throw error;
      return { workspace };
    };
    const failed = await f.service.create(f.input);
    expect(failed).toMatchObject({
      phase: "failed",
      failedStage: "workspace",
      outcomeUnknown: false,
      errorCode: code,
    });
    expect(f.calls).toEqual([]);
    const restored = new CreationService(f.directory, silentLogger);
    const saved = await restored.subscribe(f.input.kind, f.input.key, () => {});
    expect(saved.snapshot).toEqual(failed);
    saved.unsubscribe();
    valid = true;
    f.provider.resolve();
    expect(await restored.create(f.input)).toMatchObject({ phase: "completed", workspace, agent });
    expect(provisions).toBe(2);
    expect(f.calls).toEqual(["agent", "prompt"]);
  },
);

test.each(["unknown_branch", "invalid_branch_name", "unknown_project", "archived_project"])(
  "does not treat untyped %s after partial provisioning as proof of rejection",
  async (code) => {
    const f = await fixture();
    let provisions = 0;
    f.input.provision = async () => {
      provisions += 1;
      await writeFile(join(f.directory, "partial-checkout"), "partial worktree");
      throw Object.assign(new Error("Checkout failed after writing"), { code });
    };
    const failed = await f.service.create(f.input);
    expect(failed).toMatchObject({ phase: "failed", outcomeUnknown: true });
    expect(await new CreationService(f.directory, silentLogger).create(f.input)).toEqual(failed);
    expect(provisions).toBe(1);
  },
);

test.each([
  {
    error: new UnknownBranchError({ branchName: "deleted", cwd: "/project" }),
    code: "unknown_branch",
  },
  { error: new InvalidGitBranchNameError("bad..name"), code: "invalid_branch_name" },
  { error: new WorkspaceProvisioningError("unknown_project", "deleted"), code: "unknown_project" },
  {
    error: new WorkspaceProvisioningError("archived_project", "archived"),
    code: "archived_project",
  },
])("preserves uncertainty when $code follows workspace registration", async ({ error, code }) => {
  const f = await fixture();
  let exists = false;
  f.input.exists = async (kind) => kind === "workspace" && exists;
  f.input.provision = async () => {
    exists = true;
    throw error;
  };
  expect(await f.service.create(f.input)).toMatchObject({
    phase: "failed",
    outcomeUnknown: true,
    errorCode: code,
  });
});

test("preparation failures persist a conclusive receipt before any workspace is provisioned", async () => {
  const f = await fixture();
  f.input.prepare = async () => {
    throw new Error("Rejected image");
  };
  const failed = await f.service.create(f.input);
  expect(failed).toMatchObject({
    phase: "failed",
    failedStage: "workspace",
    outcomeUnknown: false,
    error: "Rejected image",
  });
  expect(f.calls).toEqual([]);
  const restarted = new CreationService(f.directory, silentLogger);
  const receipt = await restarted.subscribe("workspace", f.input.key, () => {});
  expect(receipt.snapshot).toEqual(failed);
  receipt.unsubscribe();
  f.input.prepare = async () => {};
  f.provider.resolve();
  expect(await restarted.create(f.input)).toMatchObject({ phase: "completed", error: null });
  expect(f.calls).toEqual(["workspace", "agent", "prompt"]);
});

test("workspace preparation is journaled and coalesced before any resource side effects", async () => {
  const f = await fixture();
  const entered = deferred();
  const release = deferred();
  let preparations = 0;
  f.input.prepare = async () => {
    preparations++;
    entered.resolve();
    await release.promise;
  };
  const first = f.service.create(f.input);
  await entered.promise;
  const duplicate = f.service.create(f.input);
  const receipt = await f.service.subscribe("workspace", f.input.key, () => {});
  expect(receipt.snapshot).toMatchObject({ phase: "accepted", workspaceId: workspace.id });
  expect(f.calls).toEqual([]);
  release.resolve();
  f.provider.resolve();
  expect(await first).toMatchObject({ phase: "completed" });
  expect(await duplicate).toEqual(await first);
  expect(preparations).toBe(1);
  expect(f.calls).toEqual(["workspace", "agent", "prompt"]);
  receipt.unsubscribe();
});
