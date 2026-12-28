import { CreationClient, CreationNotSentError } from "../../../../client/src/creation/index";
import { describe, expect, it, vi } from "vitest";
import { draftCreationKey } from "./creation-key";
import { createDraftCreations, DraftCreationOutcomeUnknownError } from "./creation-attempt";
import type { CreationSnapshot } from "@getpaseo/protocol/messages";
import { WorkspaceDescriptorPayloadSchema } from "@getpaseo/protocol/messages";

const request = {
  config: { provider: "codex", cwd: "/repo", model: "gpt-6" },
  workspaceId: "workspace-1",
  initialPrompt: "Start the original task.",
  clientMessageId: "draft-1:initial-message",
};

const worktreeRequest = {
  source: {
    kind: "worktree" as const,
    cwd: "/repo",
    projectId: "prj_1",
    worktreeSlug: "clever-fox",
  },
  firstAgentContext: { prompt: "Start the original task.", attachments: [] },
  agent: {
    config: { provider: "codex", cwd: "/repo", model: "gpt-6" },
    initialPrompt: "Start the original task.",
    clientMessageId: "draft-1:initial-message",
  },
};

describe("draftCreationKey", () => {
  it("keeps the key for a retry of the same request, whatever its key order", () => {
    const reordered = {
      clientMessageId: request.clientMessageId,
      initialPrompt: request.initialPrompt,
      workspaceId: request.workspaceId,
      config: { model: "gpt-6", cwd: "/repo", provider: "codex" },
    };
    expect(draftCreationKey("draft-1", reordered)).toBe(draftCreationKey("draft-1", request));
  });

  it.each([
    { name: "prompt", edited: { ...request, initialPrompt: "Start the edited task." } },
    { name: "model", edited: { ...request, config: { ...request.config, model: "gpt-6-mini" } } },
  ])("gives an edited $name a new key on the same draft", ({ edited }) => {
    const key = draftCreationKey("draft-1", edited);
    expect(key).not.toBe(draftCreationKey("draft-1", request));
    expect(key.startsWith("draft-1:")).toBe(true);
  });

  it.each([
    {
      name: "isolation",
      edited: {
        ...worktreeRequest,
        source: { kind: "directory" as const, path: "/repo", projectId: "prj_1" },
      },
    },
    {
      name: "project",
      edited: {
        ...worktreeRequest,
        source: { ...worktreeRequest.source, projectId: "prj_2", cwd: "/other" },
      },
    },
    {
      name: "prompt",
      edited: {
        ...worktreeRequest,
        firstAgentContext: { prompt: "hi", attachments: [] },
        agent: { ...worktreeRequest.agent, initialPrompt: "hi" },
      },
    },
  ])(
    "gives a New workspace request with edited $name a new key on the same draft",
    ({ edited }) => {
      const key = draftCreationKey("draft-1", edited);
      expect(key).not.toBe(draftCreationKey("draft-1", worktreeRequest));
      expect(key.startsWith("draft-1:")).toBe(true);
    },
  );

  it("gives a New workspace request with a changed launch target a new key even when the wire request matches", () => {
    const emptyRequest = {
      source: { kind: "directory" as const, path: "/repo", projectId: "prj_1" },
    };
    const chatKey = draftCreationKey("draft-1", {
      request: emptyRequest,
      launchTarget: { kind: "chat" },
    });
    const terminalKey = draftCreationKey("draft-1", {
      request: emptyRequest,
      launchTarget: { kind: "terminal", profileId: "shell" },
    });
    expect(terminalKey).not.toBe(chatKey);
    expect(terminalKey.startsWith("draft-1:")).toBe(true);
  });
});

class NotSentError extends Error {}

function creationsFor(disk: Parameters<typeof createDraftCreations>[0]["storage"]) {
  return createDraftCreations({
    storage: disk,
    outcomeUnknownMessage: () => "Check the previous start before creating another.",
    isNotSent: (error) => error instanceof NotSentError,
    onPersistenceError: () => {},
  });
}

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

function failure(options: {
  kind: CreationSnapshot["kind"];
  idempotencyKey: string;
  unknown: boolean;
}): CreationSnapshot {
  return {
    kind: options.kind,
    idempotencyKey: options.idempotencyKey,
    phase: "failed",
    revision: 2,
    workspaceId: "workspace-1",
    agentId: null,
    error: "Startup failed",
    outcomeUnknown: options.unknown,
  };
}

const scope = { serverId: "host", draftId: "draft-1" };

describe("draft creation retry admission", () => {
  it.each(["pending", "unknown"] as const)(
    "rejects workspace-only reuse while the original agent outcome is %s after reload",
    async (outcome) => {
      const disk = storage();
      const workspace = WorkspaceDescriptorPayloadSchema.parse({
        id: "workspace-1",
        projectId: "project",
        projectDisplayName: "Project",
        projectRootPath: "/repo",
        workspaceDirectory: "/repo",
        projectKind: "git",
        workspaceKind: "local_checkout",
        name: "Ready workspace",
        status: "running",
        statusEnteredAt: null,
        activityAt: null,
        archivingAt: null,
        scripts: [],
      });
      const source = { kind: "directory", path: "/repo", projectId: "project" };
      const originalRequest = { source, agent: request };
      await expect(
        creationsFor(disk).submit({
          ...scope,
          kind: "workspace",
          request: originalRequest,
          send: async ({ idempotencyKey, onEvent }) => {
            onEvent({
              ...failure({ kind: "workspace", idempotencyKey, unknown: true }),
              phase: outcome === "pending" ? "workspace_ready" : "failed",
              workspace,
            });
            throw new Error("Disconnected from the original start");
          },
        }),
      ).rejects.toThrow("Disconnected from the original start");
      const restored = creationsFor(disk);
      await expect(restored.workspaceRetry({ ...scope, request: { source } })).rejects.toThrow(
        DraftCreationOutcomeUnknownError,
      );
      expect(await restored.workspaceRetry({ ...scope, request: originalRequest })).toEqual({
        kind: "replay",
      });
      await expect(
        restored.submit({
          ...scope,
          kind: "agent",
          request: { ...request, initialPrompt: "Edited task" },
          send: async () => "must-not-create",
        }),
      ).rejects.toThrow(DraftCreationOutcomeUnknownError);
    },
  );

  it.each([
    { initialAgent: false, phase: "workspace_ready" },
    { initialAgent: false, phase: "completed" },
    { initialAgent: true, phase: "workspace_ready" },
    { initialAgent: true, phase: "completed" },
  ] as const)(
    "admits only a first agent after workspace-only creation ($phase, initial agent: $initialAgent)",
    async ({ initialAgent, phase }) => {
      const disk = storage();
      const workspace = WorkspaceDescriptorPayloadSchema.parse({
        id: "workspace-1",
        projectId: "project",
        projectDisplayName: "Project",
        projectRootPath: "/repo",
        workspaceDirectory: "/repo",
        projectKind: "git",
        workspaceKind: "local_checkout",
        name: "Ready workspace",
        status: "running",
        statusEnteredAt: null,
        activityAt: null,
        archivingAt: null,
        scripts: [],
      });
      const source = { kind: "directory", path: "/repo", projectId: "project" };
      await creationsFor(disk).submit({
        ...scope,
        kind: "workspace",
        request: { source, ...(initialAgent ? { agent: request } : {}) },
        send: async ({ idempotencyKey, onEvent }) => {
          onEvent({
            ...failure({ kind: "workspace", idempotencyKey, unknown: false }),
            phase,
            error: null,
            workspace,
          });
        },
      });
      const restored = creationsFor(disk);
      expect(
        await restored.workspaceRetry({ ...scope, request: { source, agent: request } }),
      ).toEqual(initialAgent ? { kind: "replay" } : { kind: "reuse", workspace });
      let dispatched = 0;
      const attempt = restored.submit({
        ...scope,
        kind: "agent",
        request,
        send: async () => {
          dispatched++;
          return "first-chat-agent";
        },
      });
      const result = await attempt.then(
        (value) => value,
        (error) =>
          error instanceof DraftCreationOutcomeUnknownError ? "blocked" : Promise.reject(error),
      );
      expect(result).toBe(initialAgent ? "blocked" : "first-chat-agent");
      expect(dispatched).toBe(initialAgent ? 0 : 1);
    },
  );

  it("retains a background-ready workspace across reload and retries only its agent after definite failure", async () => {
    const disk = storage();
    const workspace = WorkspaceDescriptorPayloadSchema.parse({
      id: "workspace-1",
      projectId: "project",
      projectDisplayName: "Project",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo/worktree",
      projectKind: "git",
      workspaceKind: "worktree",
      name: "Existing workspace",
      status: "running",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      scripts: [],
    });
    let workspaceCreates = 0;
    const original = creationsFor(disk);
    const source = {
      kind: "worktree",
      cwd: "/repo",
      projectId: "project",
      worktreeSlug: "retained",
      branchName: "original",
      baseBranch: "main",
    };
    const workspaceRequest = { source, agent: request };
    await original.submit({
      ...scope,
      kind: "workspace",
      request: workspaceRequest,
      send: async ({ idempotencyKey, onEvent }) => {
        workspaceCreates++;
        onEvent({
          ...failure({ kind: "workspace", idempotencyKey, unknown: false }),
          phase: "workspace_ready",
          revision: 1,
          error: null,
          workspace,
        });
        onEvent(failure({ kind: "workspace", idempotencyKey, unknown: false }));
      },
    });
    const restored = creationsFor(disk);
    expect(await restored.workspaceRetry({ ...scope, request: workspaceRequest })).toEqual({
      kind: "replay",
    });
    expect(
      await restored.workspaceRetry({
        ...scope,
        request: { ...workspaceRequest, agent: { ...request, initialPrompt: "Edited" } },
      }),
    ).toEqual({ kind: "reuse", workspace });
    for (const changedSource of [
      { ...source, projectId: "other-project" },
      { ...source, cwd: "/other-repo" },
      { ...source, branchName: "other-branch" },
      { ...source, baseBranch: "other-base" },
      { kind: "directory", path: "/repo", projectId: "project" },
    ]) {
      await expect(
        restored.workspaceRetry({
          ...scope,
          request: { ...workspaceRequest, source: changedSource },
        }),
      ).rejects.toThrow("Workspace placement has changed");
    }
    const result = await restored.submit({
      ...scope,
      kind: "agent",
      request: {
        ...request,
        initialPrompt: "Edited after background failure",
        workspaceId: workspace.id,
      },
      send: async () => "agent-in-existing-workspace",
    });
    expect(result).toBe("agent-in-existing-workspace");
    expect(workspaceCreates).toBe(1);
  });

  it("retains a committed workspace when its separate legacy agent frame is not sent", async () => {
    const disk = storage();
    const workspace = WorkspaceDescriptorPayloadSchema.parse({
      id: "workspace-1",
      projectId: "project",
      projectDisplayName: "Project",
      projectRootPath: "/repo",
      workspaceDirectory: "/repo",
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "Existing workspace",
      status: "running",
      statusEnteredAt: null,
      activityAt: null,
      archivingAt: null,
      scripts: [],
    });
    const workspaceRequest = { source: { kind: "directory", path: "/repo" }, agent: request };
    await expect(
      creationsFor(disk).submit({
        ...scope,
        kind: "workspace",
        request: workspaceRequest,
        send: async ({ idempotencyKey, onEvent }) => {
          onEvent({
            ...failure({ kind: "workspace", idempotencyKey, unknown: false }),
            phase: "workspace_ready",
            revision: 1,
            error: null,
            workspace,
          });
          throw new NotSentError("Message is too large to send");
        },
      }),
    ).rejects.toThrow("Message is too large to send");
    const restored = creationsFor(disk);
    expect(await restored.workspaceRetry({ ...scope, request: workspaceRequest })).toEqual({
      kind: "reuse",
      workspace,
    });
    expect(
      await restored.workspaceRetry({
        ...scope,
        request: { ...workspaceRequest, agent: { ...request, initialPrompt: "Smaller prompt" } },
      }),
    ).toEqual({ kind: "reuse", workspace });
    let retirements = 0;
    const retirement = {
      ...scope,
      workspaceId: workspace.id,
      retire: () => {
        retirements += 1;
      },
    };
    expect(
      await restored.retireWorkspace({ ...retirement, workspaceId: "another-workspace" }),
    ).toBe(false);
    expect(await restored.retireWorkspace(retirement)).toBe(true);
    expect(retirements).toBe(1);
    expect(
      await restored.submit({
        ...scope,
        kind: "agent",
        request: { ...request, initialPrompt: "Smaller prompt" },
        send: async () => "created-in-retained-workspace",
      }),
    ).toBe("created-in-retained-workspace");
    expect(await restored.retireWorkspace(retirement)).toBe(false);
    expect(retirements).toBe(1);
  });

  it("does not send when admission cannot be persisted", async () => {
    let starts = 0;
    let writable = false;
    const creations = creationsFor({
      getItem: async () => null,
      setItem: async () => {
        if (!writable) throw new Error("Storage unavailable");
      },
    });
    await expect(
      creations.submit({
        ...scope,
        kind: "agent",
        request,
        send: async () => {
          starts++;
        },
      }),
    ).rejects.toThrow("Storage unavailable");
    expect(starts).toBe(0);
    writable = true;
    const retried = await creations.submit({
      ...scope,
      kind: "agent",
      request: { ...request, initialPrompt: "Edited after storage recovered" },
      send: async () => {
        starts++;
        return "started";
      },
    });
    expect(retried).toBe("started");
    expect(starts).toBe(1);
  });

  it("restores admission when a storage rejection occurred after committing the pending record", async () => {
    const disk = storage();
    let failOnce = true;
    const creations = creationsFor({
      getItem: disk.getItem,
      setItem: async (key, value) => {
        await disk.setItem(key, value);
        if (failOnce) {
          failOnce = false;
          throw new Error("Write acknowledgement lost");
        }
      },
    });
    await expect(
      creations.submit({
        ...scope,
        kind: "agent",
        request,
        send: async () => {
          throw new Error("Must not send");
        },
      }),
    ).rejects.toThrow("Write acknowledgement lost");
    const result = await creationsFor(disk).submit({
      ...scope,
      kind: "agent",
      request: { ...request, initialPrompt: "Edited after admission failed" },
      send: async () => "created",
    });
    expect(result).toBe("created");
  });

  it("keeps a successful host result when later checkpoints fail, independently of other drafts", async () => {
    const disk = storage();
    const counts = new Map<string, number>();
    const creations = creationsFor({
      getItem: disk.getItem,
      setItem: async (key, value) => {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);
        if (count === 2) throw new Error("Checkpoint unavailable");
        await disk.setItem(key, value);
      },
    });
    const results = await Promise.all([
      creations.submit({
        ...scope,
        kind: "agent",
        request,
        send: async ({ idempotencyKey, onEvent }) => {
          onEvent({
            ...failure({ kind: "agent", idempotencyKey, unknown: false }),
            phase: "completed",
            error: null,
          });
          return "created-agent";
        },
      }),
      creations.submit({
        ...scope,
        draftId: "other-draft",
        kind: "agent",
        request,
        send: async () => "other-created-agent",
      }),
    ]);
    expect(results).toEqual(["created-agent", "other-created-agent"]);
    await expect(
      creationsFor(disk).submit({
        ...scope,
        kind: "agent",
        request: { ...request, initialPrompt: "Edited after reload" },
        send: async () => "must-not-create",
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
  });

  it.each(["agent", "workspace"] as const)(
    "rolls back local %s preflight failures across reload",
    async (kind) => {
      const disk = storage();
      await expect(
        creationsFor(disk).submit({
          ...scope,
          kind,
          request: { ...request, metadata: { plugin: true } },
          send: async () => {
            throw new NotSentError("Update the host to use metadata.");
          },
        }),
      ).rejects.toThrow("Update the host to use metadata.");
      const result = await creationsFor(disk).submit({
        ...scope,
        kind,
        request,
        send: async () => "created-after-correction",
      });
      expect(result).toBe("created-after-correction");
    },
  );

  it("replays an unchanged worktree creation after remount with its original generated slug", async () => {
    const disk = storage();
    const original = creationsFor(disk);
    const slug = await original.worktreeSlug({ ...scope, proposed: "original-worktree" });
    const firstRequest = { source: { kind: "worktree", cwd: "/repo", worktreeSlug: slug } };
    let firstKey = "";
    await expect(
      original.submit({
        ...scope,
        kind: "workspace",
        request: firstRequest,
        send: async ({ idempotencyKey }) => {
          firstKey = idempotencyKey;
          throw new Error("Request timed out");
        },
      }),
    ).rejects.toThrow("Request timed out");
    const remounted = creationsFor(disk);
    const retained = await remounted.worktreeSlug({
      ...scope,
      proposed: "newly-generated-worktree",
    });
    expect(retained).toBe("original-worktree");
    const key = await remounted.submit({
      ...scope,
      kind: "workspace",
      request: { source: { kind: "worktree", cwd: "/repo", worktreeSlug: retained } },
      send: async ({ idempotencyKey }) => idempotencyKey,
    });
    expect(key).toBe(firstKey);
  });

  it.each(["agent", "workspace"] as const)(
    "blocks edited %s submissions after an unknown outcome, including after app restart",
    async (kind) => {
      const disk = storage();
      const creations = creationsFor(disk);
      const first = await creations.submit({
        ...scope,
        kind,
        request,
        send: async ({ idempotencyKey, onEvent }) => {
          onEvent(failure({ kind, idempotencyKey, unknown: true }));
          return "failed";
        },
      });
      expect(first).toBe("failed");
      const remounted = creationsFor(disk);
      let starts = 0;
      await expect(
        remounted.submit({
          ...scope,
          kind,
          request: { ...request, initialPrompt: "An edited task" },
          send: async () => {
            starts++;
          },
        }),
      ).rejects.toThrow(DraftCreationOutcomeUnknownError);
      expect(starts).toBe(0);
    },
  );

  it("does not turn an uncertain workspace agent start into a new agent creation", async () => {
    const disk = storage();
    const creations = creationsFor(disk);
    await creations.submit({
      ...scope,
      kind: "workspace",
      request: { source: { kind: "directory", path: "/repo" }, agent: request },
      send: async ({ idempotencyKey, onEvent }) => {
        onEvent(failure({ kind: "workspace", idempotencyKey, unknown: true }));
      },
    });
    let starts = 0;
    await expect(
      creationsFor(disk).submit({
        ...scope,
        kind: "agent",
        request,
        send: async () => {
          starts++;
        },
      }),
    ).rejects.toThrow("Check the previous start before creating another.");
    expect(starts).toBe(0);
  });

  it.each(["agent", "workspace"] as const)(
    "allows edits after a confirmed %s failure and retains the edited retry key",
    async (kind) => {
      const creations = creationsFor(storage());
      const keys: string[] = [];
      const send = async ({
        idempotencyKey,
        onEvent,
      }: {
        idempotencyKey: string;
        onEvent: (snapshot: CreationSnapshot) => void;
      }) => {
        keys.push(idempotencyKey);
        onEvent(failure({ kind, idempotencyKey, unknown: false }));
      };
      await creations.submit({ ...scope, kind, request, send });
      const edited = { ...request, initialPrompt: "The corrected task" };
      await creations.submit({ ...scope, kind, request: edited, send });
      await creations.submit({ ...scope, kind, request: edited, send });
      expect(keys).toEqual([
        draftCreationKey(scope.draftId, request),
        draftCreationKey(scope.draftId, edited),
        draftCreationKey(scope.draftId, edited),
      ]);
    },
  );

  it("retains the original key after a timeout and refuses an edited send", async () => {
    const disk = storage();
    const creations = creationsFor(disk);
    let firstKey = "";
    await expect(
      creations.submit({
        ...scope,
        kind: "agent",
        request,
        send: async ({ idempotencyKey }) => {
          firstKey = idempotencyKey;
          throw new Error("Request timed out");
        },
      }),
    ).rejects.toThrow("Request timed out");
    const restarted = creationsFor(disk);
    let starts = 0;
    await expect(
      restarted.submit({
        ...scope,
        kind: "agent",
        request: { ...request, initialPrompt: "Edited after timeout" },
        send: async () => {
          starts++;
        },
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
    expect(starts).toBe(0);
    const recovered = await restarted.submit({
      ...scope,
      kind: "agent",
      request,
      send: async ({ idempotencyKey }) => idempotencyKey,
    });
    expect(recovered).toBe(firstKey);
  });

  it("ignores old operation events once a confirmed failure has admitted an edit", async () => {
    const creations = creationsFor(storage());
    let oldEvent: (snapshot: CreationSnapshot) => void = () => {};
    let oldKey = "";
    await creations.submit({
      ...scope,
      kind: "agent",
      request,
      send: async ({ idempotencyKey, onEvent }) => {
        oldKey = idempotencyKey;
        oldEvent = onEvent;
        onEvent(failure({ kind: "agent", idempotencyKey, unknown: false }));
      },
    });
    const edited = { ...request, initialPrompt: "Second attempt" };
    await creations.submit({
      ...scope,
      kind: "agent",
      request: edited,
      send: async ({ idempotencyKey, onEvent }) => {
        onEvent(failure({ kind: "agent", idempotencyKey, unknown: true }));
        oldEvent({
          ...failure({ kind: "agent", idempotencyKey: oldKey, unknown: false }),
          revision: 3,
        });
      },
    });
    let starts = 0;
    await expect(
      creations.submit({
        ...scope,
        kind: "agent",
        request: { ...request, initialPrompt: "Third attempt" },
        send: async () => {
          starts++;
        },
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
    expect(starts).toBe(0);
  });

  it("does not treat a replay of the last failure as proof that its retry failed", async () => {
    const creations = creationsFor(storage());
    const submit = () =>
      creations.submit({
        ...scope,
        kind: "agent",
        request,
        send: async ({ idempotencyKey, onEvent }) => {
          onEvent(failure({ kind: "agent", idempotencyKey, unknown: false }));
          throw new Error("Response lost");
        },
      });
    await expect(submit()).rejects.toThrow("Response lost");
    await expect(submit()).rejects.toThrow("Response lost");
    let starts = 0;
    await expect(
      creations.submit({
        ...scope,
        kind: "agent",
        request: { ...request, initialPrompt: "Edited during retry" },
        send: async () => {
          starts++;
        },
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
    expect(starts).toBe(0);
  });
});

const handedOffWorkspace = WorkspaceDescriptorPayloadSchema.parse({
  id: "workspace-1",
  projectId: "project",
  projectDisplayName: "Project",
  projectRootPath: "/repo",
  workspaceDirectory: "/repo/worktree",
  projectKind: "git",
  workspaceKind: "worktree",
  name: "Ready workspace",
  status: "running",
  statusEnteredAt: null,
  activityAt: null,
  archivingAt: null,
  scripts: [],
});
const handedOffRequest = { source: { kind: "directory", path: "/repo" }, agent: request };
const destinationRequest = { ...request, config: { ...request.config, cwd: "/repo/worktree" } };
const recoveredAgent = {
  id: "agent-1",
  workspaceId: "workspace-1",
  provider: "codex",
  cwd: "/repo/worktree",
  model: null,
  createdAt: "2026-11-20T00:00:00Z",
  updatedAt: "2026-11-20T00:00:00Z",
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
  title: "Original",
  labels: {},
} satisfies import("@getpaseo/protocol/messages").AgentSnapshotPayload;

function deferredValue<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function seedWorkspaceAttempt(disk: ReturnType<typeof storage>, initialAgent = true) {
  await creationsFor(disk).submit({
    ...scope,
    kind: "workspace",
    request: initialAgent ? handedOffRequest : { source: handedOffRequest.source },
    send: async ({ idempotencyKey, onEvent }) => {
      onEvent({
        ...failure({ kind: "workspace", idempotencyKey, unknown: false }),
        phase: "workspace_ready",
        revision: 1,
        error: null,
        workspace: handedOffWorkspace,
      });
    },
  });
}

describe("creation receipt reconciliation and retirement", () => {
  it("checkpoints conclusive result receipts even when repeated legacy revisions do not advance", async () => {
    const disk = storage();
    const input = { source: handedOffRequest.source };
    for (const _attempt of [1, 2]) {
      await creationsFor(disk).submit({
        ...scope,
        kind: "workspace",
        request: input,
        send: async ({ idempotencyKey }) => ({
          error: "Unknown branch",
          creation: failure({ kind: "workspace", idempotencyKey, unknown: false }),
        }),
      });
    }
    expect(
      await creationsFor(disk).submit({
        ...scope,
        kind: "workspace",
        request: { source: { ...input.source, path: "/valid" } },
        send: async () => "corrected",
      }),
    ).toBe("corrected");
  });

  it("recovers the original completed agent after handoff and reload without creating another", async () => {
    const disk = storage();
    await seedWorkspaceAttempt(disk);
    const restored = creationsFor(disk);
    const agent = await restored.reconcileWorkspace({
      ...scope,
      workspaceId: "workspace-1",
      request: destinationRequest,
      observe: async (kind, key, onEvent) => {
        expect([kind, key]).toEqual([
          "workspace",
          draftCreationKey(scope.draftId, handedOffRequest),
        ]);
        const snapshot = {
          ...failure({ kind, idempotencyKey: key, unknown: false }),
          phase: "completed" as const,
          error: null,
          workspace: handedOffWorkspace,
          agent: recoveredAgent,
        };
        onEvent(snapshot);
        return snapshot;
      },
    });
    expect(agent).toEqual(recoveredAgent);
  });

  it("learns a definite workspace startup failure before admitting an edited standalone agent", async () => {
    const disk = storage();
    await seedWorkspaceAttempt(disk);
    const restored = creationsFor(disk);
    expect(
      await restored.reconcileWorkspace({
        ...scope,
        workspaceId: "workspace-1",
        request: destinationRequest,
        observe: async (kind, key, onEvent) => {
          const snapshot = {
            ...failure({ kind, idempotencyKey: key, unknown: false }),
            revision: 1,
          };
          onEvent(snapshot);
          return snapshot;
        },
      }),
    ).toBeUndefined();
    expect(
      await creationsFor(disk).submit({
        ...scope,
        kind: "agent",
        request: { ...destinationRequest, initialPrompt: "Edited task" },
        send: async () => "edited-agent",
      }),
    ).toBe("edited-agent");
  });

  it("keeps unknown receipts and edited completed requests protected", async () => {
    const disk = storage();
    await seedWorkspaceAttempt(disk);
    const restored = creationsFor(disk);
    await expect(
      restored.reconcileWorkspace({
        ...scope,
        workspaceId: "workspace-1",
        request: destinationRequest,
        observe: async () => null,
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
    await expect(
      restored.reconcileWorkspace({
        ...scope,
        workspaceId: "workspace-1",
        request: { ...destinationRequest, initialPrompt: "Changed" },
        observe: async (kind, key, onEvent) => {
          const snapshot = {
            ...failure({ kind, idempotencyKey: key, unknown: false }),
            phase: "completed" as const,
            error: null,
            workspace: handedOffWorkspace,
            agent: recoveredAgent,
          };
          onEvent(snapshot);
          return snapshot;
        },
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
  });

  it.each(["workspace", "agent"] as const)(
    "retires a reused workspace after a conclusive %s Chat startup failure and reload",
    async (kind) => {
      const disk = storage();
      if (kind === "agent") await seedWorkspaceAttempt(disk, false);
      await creationsFor(disk).submit({
        ...scope,
        kind,
        request: kind === "workspace" ? handedOffRequest : destinationRequest,
        send: async ({ idempotencyKey }) => ({
          creation: {
            ...failure({ kind, idempotencyKey, unknown: false }),
            workspace: handedOffWorkspace,
          },
        }),
      });
      const restored = creationsFor(disk);
      expect(
        await restored.workspaceRetry({ ...scope, request: { source: handedOffRequest.source } }),
      ).toEqual({ kind: "reuse", workspace: handedOffWorkspace });
      let retirements = 0;
      const retirement = {
        ...scope,
        workspaceId: handedOffWorkspace.id,
        retire: () => {
          retirements += 1;
        },
      };
      expect(
        await restored.retireWorkspace({ ...retirement, workspaceId: "unrelated-workspace" }),
      ).toBe(false);
      expect(await restored.retireWorkspace(retirement)).toBe(true);
      expect(retirements).toBe(1);
    },
  );

  it("prevents a delayed Terminal in another window from retiring a completed Chat admission", async () => {
    const disk = storage();
    const terminal = creationsFor(disk);
    const chat = creationsFor(disk);
    const capture = vi.fn<(revision: number) => void>();
    await seedWorkspaceAttempt(disk);
    // Use a workspace-only request after a conclusive initial Chat failure.
    await chat.submit({
      ...scope,
      kind: "workspace",
      request: handedOffRequest,
      send: async ({ idempotencyKey }) => ({
        creation: {
          ...failure({ kind: "workspace", idempotencyKey, unknown: false }),
          workspace: handedOffWorkspace,
        },
      }),
    });
    expect(
      await terminal.workspaceRetry({
        ...scope,
        request: { source: handedOffRequest.source },
        onReuse: capture,
      }),
    ).toEqual({ kind: "reuse", workspace: handedOffWorkspace });
    expect(capture).toHaveBeenCalledTimes(1);
    const admissionRevision = capture.mock.calls[0]![0];
    const retire = vi.fn();
    const retirement = { ...scope, workspaceId: handedOffWorkspace.id, admissionRevision, retire };

    const response = deferredValue<void>();
    const send = vi.fn<Parameters<typeof chat.submit>[0]["send"]>(
      async ({ idempotencyKey, onEvent }) => {
        onEvent({
          ...failure({ kind: "agent", idempotencyKey, unknown: false }),
          phase: "completed",
          error: null,
          workspace: handedOffWorkspace,
          agent: recoveredAgent,
        });
        await response.promise;
        return recoveredAgent;
      },
    );
    const chatSubmission = { ...scope, kind: "agent" as const, request: destinationRequest, send };
    const started = chat.submit(chatSubmission);
    try {
      await vi.waitFor(async () => {
        const record = await disk.getItem(
          `draft-creation:${JSON.stringify([scope.serverId, scope.draftId])}`,
        );
        expect(JSON.parse(record!).attempt.outcome).toBe("completed");
      });
      expect(await terminal.retireWorkspace(retirement)).toBe(false);
      expect(retire).toHaveBeenCalledTimes(0);
      const retry = chat.submit(chatSubmission);
      response.resolve();
      await expect(Promise.all([started, retry])).resolves.toEqual([
        recoveredAgent,
        recoveredAgent,
      ]);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      response.resolve();
      await started;
    }
  });

  it.each(["pending", "unknown"] as const)(
    "does not retire a workspace whose Chat attempt is %s",
    async (outcome) => {
      const disk = storage();
      const phases = {
        pending: "workspace_ready",
        unknown: "failed",
      } as const;
      await creationsFor(disk).submit({
        ...scope,
        kind: "workspace",
        request: handedOffRequest,
        send: async ({ idempotencyKey }) => ({
          creation: {
            ...failure({ kind: "workspace", idempotencyKey, unknown: outcome === "unknown" }),
            phase: phases[outcome],
            workspace: handedOffWorkspace,
          },
        }),
      });
      let retirements = 0;
      expect(
        await creationsFor(disk).retireWorkspace({
          ...scope,
          workspaceId: handedOffWorkspace.id,
          retire: () => {
            retirements += 1;
          },
        }),
      ).toBe(false);
      expect(retirements).toBe(0);
    },
  );

  it.each([false, true])(
    "rechecks retirement during a newer agent admission after failed Chat=%s, without waiting for its network result",
    async (failedChat) => {
      const disk = storage();
      if (failedChat) {
        await creationsFor(disk).submit({
          ...scope,
          kind: "workspace",
          request: handedOffRequest,
          send: async ({ idempotencyKey }) => ({
            creation: {
              ...failure({ kind: "workspace", idempotencyKey, unknown: false }),
              workspace: handedOffWorkspace,
            },
          }),
        });
      } else {
        await seedWorkspaceAttempt(disk, false);
      }
      const writing = deferredValue<void>();
      const persist = deferredValue<void>();
      const network = deferredValue<string>();
      const creations = creationsFor({
        getItem: disk.getItem,
        setItem: async (key, value) => {
          if ((JSON.parse(value) as { attempt?: { kind: string } }).attempt?.kind === "agent") {
            writing.resolve();
            await persist.promise;
          }
          await disk.setItem(key, value);
        },
      });
      const retire = {
        ...scope,
        workspaceId: "workspace-1",
        retire: () => {
          retirements++;
        },
      };
      let retirements = 0;
      expect(await creations.retireWorkspace(retire)).toBe(true);
      const pending = creations.submit({
        ...scope,
        kind: "agent",
        request: destinationRequest,
        send: async () => network.promise,
      });
      await writing.promise;
      const delayedRetirement = creations.retireWorkspace(retire);
      persist.resolve();
      expect(await delayedRetirement).toBe(false);
      expect(retirements).toBe(1);
      network.resolve("original-agent");
      expect(await pending).toBe("original-agent");
    },
  );
});

it("agent admission reclaims an identity retired before it acquired the lock", async () => {
  const disk = storage();
  await seedWorkspaceAttempt(disk, false);
  const creations = creationsFor(disk);
  let owner: string | undefined = scope.draftId;
  expect(
    await creations.retireWorkspace({
      ...scope,
      workspaceId: "workspace-1",
      retire: () => {
        owner = undefined;
      },
    }),
  ).toBe(true);
  expect(
    await creations.submit({
      ...scope,
      kind: "agent",
      request: destinationRequest,
      onAdmitted: async () => {
        owner = scope.draftId;
      },
      send: async () => {
        expect(owner).toBe(scope.draftId);
        return "claimed-agent";
      },
    }),
  ).toBe("claimed-agent");
});

it("coalesces identical overlapping controller submissions through the legacy SDK into one provisioning call", async () => {
  const disk = storage();
  const creations = creationsFor(disk);
  const release = deferredValue<void>();
  const started = deferredValue<void>();
  let provisions = 0;
  const sdk = new CreationClient({
    requireHost: () => {},
    supports: () => false,
    requestId: () => "request-id",
    request: async () => {
      throw new Error("Modern creation must not run");
    },
    observe: () => () => {},
    legacyAgent: async () => {
      throw new Error("Empty creation must not start an agent");
    },
    legacyWorkspace: async () => {
      provisions += 1;
      const workspace = { ...handedOffWorkspace, id: `workspace-${provisions}` };
      started.resolve();
      await release.promise;
      return { requestId: "legacy", workspace, error: null, setupTerminalId: null };
    },
  });
  const input = { source: { kind: "directory" as const, path: "/repo" } };
  expect(
    await Promise.all([
      creations.workspaceRetry({ ...scope, request: input }),
      creations.workspaceRetry({ ...scope, request: input }),
    ]),
  ).toEqual([{ kind: "create" }, { kind: "create" }]);
  const firstEvents: CreationSnapshot[] = [];
  const secondEvents: CreationSnapshot[] = [];
  const send = (options: {
    idempotencyKey: string;
    onEvent: (snapshot: CreationSnapshot) => void;
  }) => sdk.createWorkspace({ ...input, ...options });
  const first = creations.submit({
    ...scope,
    kind: "workspace",
    request: input,
    send,
    onEvent: (snapshot) => {
      firstEvents.push(snapshot);
    },
  });
  const second = creations.submit({
    ...scope,
    kind: "workspace",
    request: { source: { path: "/repo", kind: "directory" } },
    send,
    onEvent: (snapshot) => {
      secondEvents.push(snapshot);
    },
  });
  await started.promise;
  release.resolve();
  const results = await Promise.all([first, second]);
  expect(provisions).toBe(1);
  expect(results.map((result) => result.workspace?.id)).toEqual(["workspace-1", "workspace-1"]);
  expect(firstEvents.map((snapshot) => snapshot.phase)).toEqual(["workspace_ready"]);
  expect(secondEvents).toEqual(firstEvents);
});

it("releases a coalesced failed submission so the unchanged draft can retry", async () => {
  const creations = creationsFor(storage());
  const started = deferredValue<void>();
  let reject!: (error: Error) => void;
  const network = new Promise<string>((_resolve, fail) => {
    reject = fail;
  });
  let sends = 0;
  const send = async () => {
    sends += 1;
    started.resolve();
    return network;
  };
  const first = creations.submit({ ...scope, kind: "agent", request, send });
  const second = creations.submit({ ...scope, kind: "agent", request, send });
  const joined = Promise.allSettled([first, second]);
  await started.promise;
  const rejection = new NotSentError("Local validation rejected this frame");
  reject(rejection);
  expect(await joined).toEqual([
    { status: "rejected", reason: rejection },
    { status: "rejected", reason: rejection },
  ]);
  expect(
    await creations.submit({
      ...scope,
      kind: "agent",
      request,
      send: async () => {
        sends += 1;
        return "retried";
      },
    }),
  ).toBe("retried");
  expect(sends).toBe(2);
});

it("replays current progress to a caller joining an in-flight creation", async () => {
  const creations = creationsFor(storage());
  const published = deferredValue<void>();
  const network = deferredValue<string>();
  const snapshot = {
    ...failure({
      kind: "workspace",
      idempotencyKey: draftCreationKey(scope.draftId, handedOffRequest),
      unknown: false,
    }),
    phase: "workspace_ready" as const,
    error: null,
    workspace: handedOffWorkspace,
  };
  const first = creations.submit({
    ...scope,
    kind: "workspace",
    request: handedOffRequest,
    onEvent: () => {
      throw new Error("Unmounted progress consumer");
    },
    send: async ({ onEvent }) => {
      onEvent(snapshot);
      published.resolve();
      return network.promise;
    },
  });
  await published.promise;
  const joinedProgress = deferredValue<CreationSnapshot>();
  let duplicateSends = 0;
  const second = creations.submit({
    ...scope,
    kind: "workspace",
    request: handedOffRequest,
    onEvent: joinedProgress.resolve,
    send: async () => {
      duplicateSends += 1;
      return "duplicate";
    },
  });
  expect(await joinedProgress.promise).toEqual(snapshot);
  network.resolve("original");
  expect(await Promise.all([first, second])).toEqual(["original", "original"]);
  expect(duplicateSends).toBe(0);
});

it("reads a retained worktree slug during provisioning so overlapping submissions can coalesce", async () => {
  const creations = creationsFor(storage());
  expect(await creations.worktreeSlug({ ...scope, proposed: "retained-slug" })).toBe(
    "retained-slug",
  );
  const started = deferredValue<void>();
  const network = deferredValue<string>();
  let sends = 0;
  const send = async () => {
    sends += 1;
    started.resolve();
    return network.promise;
  };
  const first = creations.submit({ ...scope, kind: "workspace", request: worktreeRequest, send });
  await started.promise;
  const retained = await creations.worktreeSlug({ ...scope, proposed: "must-not-replace" });
  expect(retained).toBe("retained-slug");
  const second = creations.submit({ ...scope, kind: "workspace", request: worktreeRequest, send });
  network.resolve("one-worktree");
  expect(await Promise.all([first, second])).toEqual(["one-worktree", "one-worktree"]);
  expect(sends).toBe(1);
});

it("observes a pending standalone agent receipt after reload before admitting an edited retry", async () => {
  const disk = storage();
  await creationsFor(disk).submit({
    ...scope,
    kind: "agent",
    request,
    send: async () => undefined,
  });
  const restored = creationsFor(disk);
  const edited = { ...request, initialPrompt: "Corrected standalone task" };
  const observations: string[] = [];
  expect(
    await restored.reconcileWorkspace({
      ...scope,
      workspaceId: request.workspaceId,
      request: edited,
      observe: async (kind, key, onEvent) => {
        observations.push(kind, key);
        const receipt = failure({ kind, idempotencyKey: key, unknown: false });
        onEvent(receipt);
        return receipt;
      },
    }),
  ).toBeUndefined();
  expect(observations).toEqual(["agent", draftCreationKey(scope.draftId, request)]);
  let editable = false;
  await creationsFor(disk).reconcileWorkspace({
    ...scope,
    workspaceId: request.workspaceId,
    request: edited,
    observe: async () => {
      throw new Error("The peer already confirmed failure");
    },
    onConclusiveFailure: () => {
      editable = true;
    },
  });
  expect(editable).toBe(true);
  expect(
    await restored.submit({
      ...scope,
      kind: "agent",
      request: edited,
      send: async () => "corrected-agent",
    }),
  ).toBe("corrected-agent");
});

it("replays unchanged standalone intent with its stable key without requiring lifecycle observation", async () => {
  const disk = storage();
  await creationsFor(disk).submit({
    ...scope,
    kind: "agent",
    request,
    send: async () => undefined,
  });
  const restored = creationsFor(disk);
  expect(
    await restored.reconcileWorkspace({
      ...scope,
      workspaceId: request.workspaceId,
      request,
      observe: async () => {
        throw new Error("Unchanged retries use the original creation key");
      },
    }),
  ).toBeUndefined();
  expect(
    await restored.submit({
      ...scope,
      kind: "agent",
      request,
      send: async ({ idempotencyKey }) => {
        expect(idempotencyKey).toBe(draftCreationKey(scope.draftId, request));
        return recoveredAgent;
      },
    }),
  ).toEqual(recoveredAgent);
});

it.each(["unknown", "completed", "missing"] as const)(
  "keeps an edited standalone agent protected when its saved receipt is %s",
  async (outcome) => {
    const disk = storage();
    await creationsFor(disk).submit({
      ...scope,
      kind: "agent",
      request,
      send: async () => undefined,
    });
    await expect(
      creationsFor(disk).reconcileWorkspace({
        ...scope,
        workspaceId: request.workspaceId,
        request: { ...request, initialPrompt: "Changed intent" },
        observe: async (kind, key, onEvent) => {
          if (outcome === "missing") return null;
          const receipt = {
            ...failure({ kind, idempotencyKey: key, unknown: outcome === "unknown" }),
            phase: outcome === "unknown" ? ("failed" as const) : ("completed" as const),
            ...(outcome === "completed" ? { agent: recoveredAgent } : {}),
          };
          onEvent(receipt);
          return receipt;
        },
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
  },
);

it("recovers a host workspace receipt before routing an edited retry without a local ready milestone", async () => {
  const disk = storage();
  await creationsFor(disk).submit({
    ...scope,
    kind: "workspace",
    request: handedOffRequest,
    send: async () => undefined,
  });
  const restored = creationsFor(disk);
  const edited = {
    ...handedOffRequest,
    agent: { ...request, initialPrompt: "Corrected after early reload" },
  };
  const observed: string[] = [];
  expect(
    await restored.workspaceRetry({
      ...scope,
      request: edited,
      observe: async (kind, key, onEvent) => {
        observed.push(kind, key);
        const receipt = {
          ...failure({ kind, idempotencyKey: key, unknown: false }),
          workspace: handedOffWorkspace,
        };
        onEvent(receipt);
        return receipt;
      },
    }),
  ).toEqual({ kind: "reuse", workspace: handedOffWorkspace });
  expect(observed).toEqual(["workspace", draftCreationKey(scope.draftId, handedOffRequest)]);
  expect(
    await restored.submit({
      ...scope,
      kind: "agent",
      request: { ...destinationRequest, initialPrompt: "Corrected after early reload" },
      send: async () => "corrected-agent",
    }),
  ).toBe("corrected-agent");
});

it.each(["missing", "unknown"] as const)(
  "keeps an edited workspace retry protected without a ready milestone when its receipt is %s",
  async (outcome) => {
    const disk = storage();
    await creationsFor(disk).submit({
      ...scope,
      kind: "workspace",
      request: handedOffRequest,
      send: async () => undefined,
    });
    const restored = creationsFor(disk);
    const edited = {
      ...handedOffRequest,
      agent: { ...request, initialPrompt: "Edited before ready" },
    };
    const retry = restored.workspaceRetry({
      ...scope,
      request: edited,
      observe: async (kind, key, onEvent) => {
        if (outcome === "missing") return null;
        const receipt = failure({ kind, idempotencyKey: key, unknown: true });
        onEvent(receipt);
        return receipt;
      },
    });
    await expect(retry).rejects.toThrow(DraftCreationOutcomeUnknownError);
    let sends = 0;
    await expect(
      restored.submit({
        ...scope,
        kind: "workspace",
        request: edited,
        send: async () => {
          sends += 1;
        },
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
    expect(sends).toBe(0);
  },
);

it.each(["workspace", "agent"] as const)(
  "reconciles a cached workspace's pending %s before switching to Terminal",
  async (priorKind) => {
    const disk = storage();
    await seedWorkspaceAttempt(disk, priorKind === "workspace");
    if (priorKind === "agent") {
      await creationsFor(disk).submit({
        ...scope,
        kind: "agent",
        request: destinationRequest,
        send: async () => undefined,
      });
    }
    const restored = creationsFor(disk);
    const terminalRequest = { source: handedOffRequest.source, launchTarget: { kind: "terminal" } };
    const observed: string[] = [];
    expect(
      await restored.workspaceRetry({
        ...scope,
        request: terminalRequest,
        observe: async (kind, key, onEvent) => {
          observed.push(kind, key);
          const receipt = failure({ kind, idempotencyKey: key, unknown: false });
          onEvent(receipt);
          return receipt;
        },
      }),
    ).toEqual({ kind: "reuse", workspace: handedOffWorkspace });
    expect(observed).toEqual([
      priorKind,
      draftCreationKey(
        scope.draftId,
        priorKind === "workspace" ? handedOffRequest : destinationRequest,
      ),
    ]);
    let retired = false;
    expect(
      await restored.retireWorkspace({
        ...scope,
        workspaceId: handedOffWorkspace.id,
        retire: () => {
          retired = true;
        },
      }),
    ).toBe(true);
    expect(retired).toBe(true);
    expect(await creationsFor(disk).workspaceRetry({ ...scope, request: terminalRequest })).toEqual(
      {
        kind: "reuse",
        workspace: handedOffWorkspace,
      },
    );
  },
);

it.each([
  { priorKind: "workspace", outcome: "missing" },
  { priorKind: "workspace", outcome: "unknown" },
  { priorKind: "agent", outcome: "missing" },
  { priorKind: "agent", outcome: "unknown" },
] as const)(
  "keeps workspace-only retries protected with cached readiness when the $priorKind receipt is $outcome",
  async ({ priorKind, outcome }) => {
    const disk = storage();
    await seedWorkspaceAttempt(disk, priorKind === "workspace");
    if (priorKind === "agent") {
      await creationsFor(disk).submit({
        ...scope,
        kind: "agent",
        request: destinationRequest,
        send: async () => undefined,
      });
    }
    const restored = creationsFor(disk);
    let observations = 0;
    await expect(
      restored.workspaceRetry({
        ...scope,
        request: { source: handedOffRequest.source },
        observe: async (kind, key, onEvent) => {
          observations += 1;
          if (outcome === "missing") return null;
          const receipt = failure({ kind, idempotencyKey: key, unknown: true });
          onEvent(receipt);
          return receipt;
        },
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
    expect(observations).toBe(1);
    let retirements = 0;
    expect(
      await restored.retireWorkspace({
        ...scope,
        workspaceId: handedOffWorkspace.id,
        retire: () => {
          retirements += 1;
        },
      }),
    ).toBe(false);
    expect(retirements).toBe(0);
  },
);

it.each(["failed", "completed"] as const)(
  "recovers a handed-off workspace's %s receipt when its ready checkpoint was lost",
  async (phase) => {
    const disk = storage();
    await creationsFor(disk).submit({
      ...scope,
      kind: "workspace",
      request: handedOffRequest,
      send: async () => undefined,
    });
    let observations = 0;
    const restored = creationsFor(disk);
    const result = await restored.reconcileWorkspace({
      ...scope,
      workspaceId: handedOffWorkspace.id,
      request: destinationRequest,
      observe: async (kind, key, onEvent) => {
        observations += 1;
        const receipt = {
          ...failure({ kind, idempotencyKey: key, unknown: false }),
          phase,
          workspace: handedOffWorkspace,
          ...(phase === "completed" ? { agent: recoveredAgent, error: null } : {}),
        };
        onEvent(receipt);
        return receipt;
      },
    });
    expect(observations).toBe(1);
    expect(result).toEqual(phase === "completed" ? recoveredAgent : undefined);
  },
);

it.each(["missing", "different"] as const)(
  "refuses handed-off recovery when the observed workspace is %s",
  async (ready) => {
    const disk = storage();
    await creationsFor(disk).submit({
      ...scope,
      kind: "workspace",
      request: handedOffRequest,
      send: async () => undefined,
    });
    let observations = 0;
    await expect(
      creationsFor(disk).reconcileWorkspace({
        ...scope,
        workspaceId: handedOffWorkspace.id,
        request: destinationRequest,
        observe: async (kind, key, onEvent) => {
          observations += 1;
          const receipt = {
            ...failure({ kind, idempotencyKey: key, unknown: false }),
            ...(ready === "different"
              ? { workspace: { ...handedOffWorkspace, id: "another-workspace" } }
              : {}),
          };
          onEvent(receipt);
          return receipt;
        },
      }),
    ).rejects.toThrow(DraftCreationOutcomeUnknownError);
    expect(observations).toBe(1);
  },
);

it("reuses uploaded image descriptors after reload within their host and creation scope", async () => {
  const disk = storage();
  const image = { id: "saved-image", mimeType: "image/png", createdAt: 1 };
  let uploads = 0;
  const upload = async () => {
    uploads += 1;
    return {
      type: "uploaded_file" as const,
      role: "image" as const,
      id: `upload-${uploads}`,
      path: `/uploads/${uploads}/image.png`,
      fileName: "image.png",
      mimeType: "image/png",
      size: 4,
    };
  };
  // A missing local image has no upload handle. A later retry can read it again.
  const write = vi.spyOn(disk, "setItem");
  expect(
    await creationsFor(disk).imageUpload({ ...scope, image, upload: async () => undefined }),
  ).toBeUndefined();
  expect(write).not.toHaveBeenCalled();
  const first = await creationsFor(disk).imageUpload({ ...scope, image, upload });
  expect(await creationsFor(disk).imageUpload({ ...scope, image, upload })).toEqual(first);
  expect(uploads).toBe(1);
  const restored = creationsFor(disk);
  expect(
    await restored.imageUpload({ ...scope, serverId: "other-host", image, upload }),
  ).not.toEqual(first);
  expect(
    await restored.imageUpload({ ...scope, draftId: "new-creation", image, upload }),
  ).not.toEqual(first);
  expect(
    await restored.imageUpload({ ...scope, image: { ...image, id: "different-image" }, upload }),
  ).not.toEqual(first);
  expect(uploads).toBe(4);
});

it("shares concurrent image upload identity across controllers and checkpoints before returning", async () => {
  const disk = storage();
  const gate = deferredValue<void>();
  const started = deferredValue<void>();
  const creations = creationsFor(disk);
  let uploads = 0;
  const upload = async () => {
    const uploadNumber = ++uploads;
    started.resolve();
    await gate.promise;
    return {
      type: "uploaded_file" as const,
      role: "image" as const,
      id: `shared-upload-${uploadNumber}`,
      path: `/uploads/shared-${uploadNumber}/image.png`,
      fileName: "image.png",
      mimeType: "image/png",
      size: 4,
    };
  };
  const input = { ...scope, image: { id: "shared-image" }, upload };
  const first = creations.imageUpload(input);
  const second = creations.imageUpload(input);
  const peer = creationsFor(disk).imageUpload(input);
  await started.promise;
  gate.resolve();
  expect(await first).toEqual(await second);
  expect(await peer).toEqual(await first);
  expect(await creationsFor(disk).imageUpload(input)).toEqual(await first);
  expect(uploads).toBe(1);
});

it("rejects an image descriptor that could not be durably checkpointed", async () => {
  const disk = {
    getItem: async () => null,
    setItem: async () => {
      throw new Error("Image checkpoint failed");
    },
  };
  await expect(
    creationsFor(disk).imageUpload({
      ...scope,
      image: { id: "image" },
      upload: async () => ({
        type: "uploaded_file",
        role: "image",
        id: "volatile",
        path: "/uploads/volatile/image.png",
        fileName: "image.png",
        mimeType: "image/png",
        size: 4,
      }),
    }),
  ).rejects.toThrow("Image checkpoint failed");
});

it.each([
  { priorKind: "workspace", launch: "terminal" },
  { priorKind: "workspace", launch: "empty" },
  { priorKind: "agent", launch: "terminal" },
  { priorKind: "agent", launch: "empty" },
] as const)(
  "retires completed $priorKind ownership after $launch reuse and reload",
  async ({ priorKind, launch }) => {
    const disk = storage();
    await seedWorkspaceAttempt(disk, priorKind === "workspace");
    if (priorKind === "agent") {
      await creationsFor(disk).submit({
        ...scope,
        kind: "agent",
        request: destinationRequest,
        send: async () => undefined,
      });
    }
    const restored = creationsFor(disk);
    const workspaceOnlyRequest = {
      source: handedOffRequest.source,
      launchTarget: { kind: launch },
    };
    expect(
      await restored.workspaceRetry({
        ...scope,
        request: workspaceOnlyRequest,
        observe: async (kind, key, onEvent) => {
          const snapshot: CreationSnapshot = {
            ...failure({ kind, idempotencyKey: key, unknown: false }),
            phase: "completed",
            error: null,
            workspace: handedOffWorkspace,
            agent: recoveredAgent,
          };
          onEvent(snapshot);
          return snapshot;
        },
      }),
    ).toEqual({ kind: "reuse", workspace: handedOffWorkspace });
    // Completion remains conclusive across another reload before Terminal/empty succeeds.
    const reloaded = creationsFor(disk);
    let retirements = 0;
    const retirement = {
      ...scope,
      workspaceId: handedOffWorkspace.id,
      retire: () => {
        retirements++;
      },
    };
    expect(await reloaded.retireWorkspace({ ...retirement, workspaceId: "unrelated" })).toBe(false);
    expect(await reloaded.retireWorkspace(retirement)).toBe(true);
    expect(retirements).toBe(1);
  },
);

it("retains an earlier uncertain legacy admission when its replay recovers a workspace but sends no agent", async () => {
  const initialRequest = {
    ...handedOffRequest,
    source: { kind: "directory" as const, path: "/repo" },
  };
  const durable = storage();
  let loseWorkspaceCheckpoint = true;
  const disk = {
    getItem: durable.getItem,
    setItem: async (key: string, value: string) => {
      if (loseWorkspaceCheckpoint && JSON.parse(value).workspace)
        throw new Error("Workspace checkpoint failed");
      await durable.setItem(key, value);
    },
  };
  let agentStarts = 0;
  let rejectReplay = false;
  const makeSdk = () =>
    new CreationClient({
      requireHost: () => {},
      supports: () => false,
      requestId: () => "legacy-replay",
      request: async () => {
        throw new Error("Modern creation must not run");
      },
      observe: () => () => {},
      legacyWorkspace: async () => ({
        requestId: "legacy",
        workspace: handedOffWorkspace,
        error: null,
        setupTerminalId: null,
      }),
      legacyAgent: async () => {
        if (rejectReplay) throw new NotSentError("Replay was not sent");
        agentStarts++;
        throw new Error("Original response lost");
      },
    });
  const submit = (controller: ReturnType<typeof creationsFor>, sdk: CreationClient) =>
    controller.submit({
      ...scope,
      kind: "workspace",
      request: initialRequest,
      send: (options) => sdk.createWorkspace({ ...initialRequest, ...options }),
    });
  await expect(submit(creationsFor(disk), makeSdk())).rejects.toThrow("Original response lost");
  loseWorkspaceCheckpoint = false;
  rejectReplay = true;
  await expect(submit(creationsFor(disk), makeSdk())).rejects.toThrow("Replay was not sent");
  const restored = creationsFor(disk);
  const edited = { ...destinationRequest, initialPrompt: "An edited task" };
  expect(
    await restored.workspaceRetry({
      ...scope,
      request: {
        ...initialRequest,
        agent: edited,
      },
    }),
  ).toEqual({ kind: "reuse", workspace: handedOffWorkspace });
  let observations = 0;
  await expect(
    restored.reconcileWorkspace({
      ...scope,
      workspaceId: handedOffWorkspace.id,
      request: edited,
      observe: async () => {
        observations++;
        return null;
      },
    }),
  ).rejects.toThrow(DraftCreationOutcomeUnknownError);
  expect(observations).toBe(1);
  await expect(
    restored.submit({
      ...scope,
      kind: "agent",
      request: edited,
      send: async () => {
        agentStarts++;
        return undefined;
      },
    }),
  ).rejects.toThrow(DraftCreationOutcomeUnknownError);
  expect(agentStarts).toBe(1);
});

it("checks branch occupancy only for a fresh workspace, after retained creation reconciliation", async () => {
  const creations = creationsFor(storage());
  let checks = 0;
  const validateNewWorkspace = () => {
    checks++;
    throw new Error("Branch is occupied");
  };
  await expect(
    creations.workspaceRetry({ ...scope, request: worktreeRequest, validateNewWorkspace }),
  ).rejects.toThrow("Branch is occupied");
  expect(checks).toBe(1);
  await expect(
    creations.submit({
      ...scope,
      kind: "workspace",
      request: worktreeRequest,
      send: async ({ idempotencyKey, onEvent }) => {
        onEvent({
          ...failure({ kind: "workspace", idempotencyKey, unknown: false }),
          workspace: handedOffWorkspace,
        });
        throw new Error("Agent startup failed");
      },
    }),
  ).rejects.toThrow("Agent startup failed");
  const edited = {
    ...worktreeRequest,
    agent: { ...worktreeRequest.agent, initialPrompt: "Retry the task" },
  };
  expect(
    await creations.workspaceRetry({ ...scope, request: edited, validateNewWorkspace }),
  ).toEqual({ kind: "reuse", workspace: handedOffWorkspace });
  expect(checks).toBe(1);
});

it("lets an unchanged retained creation replay before checking occupancy when its workspace checkpoint was lost", async () => {
  const disk = storage();
  await creationsFor(disk).submit({
    ...scope,
    kind: "workspace",
    request: worktreeRequest,
    send: async () => undefined,
  });
  let checks = 0;
  expect(
    await creationsFor(disk).workspaceRetry({
      ...scope,
      request: worktreeRequest,
      validateNewWorkspace: () => {
        checks++;
        throw new Error("Branch is occupied");
      },
    }),
  ).toEqual({ kind: "create" });
  expect(checks).toBe(0);
});

it("keeps modern admission across an unsent automatic replay and reload", async () => {
  const disk = storage();
  const makeController = () =>
    createDraftCreations({
      storage: disk,
      outcomeUnknownMessage: () => "Previous start is uncertain",
      isNotSent: (error) => error instanceof CreationNotSentError,
      onPersistenceError: () => {},
    });
  let started!: () => void;
  const firstRequest = new Promise<void>((resolve) => {
    started = resolve;
  });
  let transmissions = 0;
  const sdk = new CreationClient({
    requireHost: () => {},
    supports: () => true,
    requestId: () => "automatic-replay",
    request: async () => {
      if (++transmissions === 1) {
        started();
        throw Object.assign(new Error("Disconnected"), { code: "DAEMON_CONNECTION_LOST" });
      }
      throw new CreationNotSentError(new Error("Replay canceled"));
    },
    observe: (_kind, _key, next) => {
      next(null);
      return () => {};
    },
    legacyAgent: async () => {
      throw new Error("Unexpected legacy call");
    },
    legacyWorkspace: async () => {
      throw new Error("Unexpected legacy call");
    },
  });
  const initialRequest = {
    ...worktreeRequest,
    source: { kind: "directory" as const, path: "/repo" },
  };
  const result = makeController().submit({
    ...scope,
    kind: "workspace",
    request: initialRequest,
    send: (options) => sdk.createWorkspace({ ...initialRequest, ...options }),
  });
  const rejected = expect(result).rejects.toThrow("Replay canceled");
  await firstRequest;
  await sdk.settleRequests();
  sdk.reconnect();
  await rejected;
  await expect(
    makeController().submit({
      ...scope,
      kind: "workspace",
      request: {
        ...initialRequest,
        agent: { ...initialRequest.agent, initialPrompt: "Edited task" },
      },
      send: async () => {
        throw new Error("Duplicate creation escaped admission");
      },
    }),
  ).rejects.toThrow(DraftCreationOutcomeUnknownError);
  expect(transmissions).toBe(2);
  sdk.close();
});

it("refreshes a peer's cached failure before allowing an edited retry", async () => {
  const disk = storage();
  const a = creationsFor(disk);
  const b = creationsFor(disk);
  const original = { ...request, initialPrompt: "Original shared task" };
  let sends = 0;
  const fail = async ({
    idempotencyKey,
    onEvent,
  }: {
    idempotencyKey: string;
    onEvent: (snapshot: CreationSnapshot) => void;
  }) => {
    sends++;
    onEvent({ ...failure({ kind: "agent", idempotencyKey, unknown: false }), revision: sends * 2 });
    throw new Error("Conclusive failure");
  };
  await expect(
    a.submit({ ...scope, kind: "agent", request: original, send: fail }),
  ).rejects.toThrow("Conclusive failure");
  await expect(
    b.submit({ ...scope, kind: "agent", request: original, send: fail }),
  ).rejects.toThrow("Conclusive failure");
  await expect(
    a.submit({
      ...scope,
      kind: "agent",
      request: original,
      send: async () => {
        sends++;
        throw new Error("Response lost");
      },
    }),
  ).rejects.toThrow("Response lost");
  await expect(
    b.submit({
      ...scope,
      kind: "agent",
      request: { ...original, initialPrompt: "Edited shared task" },
      send: async () => {
        sends++;
      },
    }),
  ).rejects.toThrow(DraftCreationOutcomeUnknownError);
  expect(sends).toBe(3);
});

it("serializes concurrent admissions from independently mounted controllers", async () => {
  const disk = storage();
  const controllers = [creationsFor(disk), creationsFor(disk)];
  let sends = 0;
  const results = await Promise.allSettled(
    controllers.map((controller, index) =>
      controller.submit({
        ...scope,
        kind: "agent",
        request: { ...request, initialPrompt: `Concurrent task ${index}` },
        send: async () => {
          sends++;
          throw new Error("Response lost");
        },
      }),
    ),
  );
  expect(sends).toBe(1);
  expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
});

it("does not let an older operation's progress replace a newer peer admission", async () => {
  const disk = storage();
  const a = creationsFor(disk);
  const b = creationsFor(disk);
  const released = deferredValue<void>();
  const failed = deferredValue<void>();
  let later!: () => void;
  const first = a.submit({
    ...scope,
    kind: "agent",
    request,
    send: async ({ idempotencyKey, onEvent }) => {
      onEvent(failure({ kind: "agent", idempotencyKey, unknown: false }));
      failed.resolve();
      later = () =>
        onEvent({
          ...failure({ kind: "agent", idempotencyKey, unknown: false }),
          phase: "completed",
          revision: 3,
          error: null,
        });
      await released.promise;
    },
  });
  await failed.promise;
  // Reading in B waits for the failure checkpoint through the shared admission lock.
  await a.worktreeSlug({ ...scope, proposed: "progress-barrier" });
  await expect(
    b.submit({
      ...scope,
      kind: "agent",
      request: { ...request, initialPrompt: "Peer retry" },
      send: async () => {
        throw new Error("Peer response lost");
      },
    }),
  ).rejects.toThrow("Peer response lost");
  later();
  released.resolve();
  await first;
  await expect(
    creationsFor(disk).submit({
      ...scope,
      kind: "agent",
      request: { ...request, initialPrompt: "Third idea" },
      send: async () => "must not send",
    }),
  ).rejects.toThrow(DraftCreationOutcomeUnknownError);
});

it("does not roll back a peer's pending admission when an older local request was not sent", async () => {
  const disk = storage();
  const a = creationsFor(disk);
  const b = creationsFor(disk);
  const queued = deferredValue<void>();
  const release = deferredValue<void>();
  const first = a.submit({
    ...scope,
    kind: "agent",
    request,
    send: async () => {
      queued.resolve();
      await release.promise;
      throw new NotSentError("Local frame canceled");
    },
  });
  const rejected = expect(first).rejects.toThrow("Local frame canceled");
  await queued.promise;
  await expect(
    b.submit({
      ...scope,
      kind: "agent",
      request,
      send: async () => {
        throw new Error("Peer response lost");
      },
    }),
  ).rejects.toThrow("Peer response lost");
  release.resolve();
  await rejected;
  await expect(
    creationsFor(disk).submit({
      ...scope,
      kind: "agent",
      request: { ...request, initialPrompt: "Edited after cancellation" },
      send: async () => "must not send",
    }),
  ).rejects.toThrow(DraftCreationOutcomeUnknownError);
});

it("retains shared completion when another tab's identical retry was not sent", async () => {
  const disk = storage();
  const a = creationsFor(disk);
  const b = creationsFor(disk);
  const active = deferredValue<void>();
  const finish = deferredValue<void>();
  const queued = deferredValue<void>();
  const cancel = deferredValue<void>();
  const first = a.submit({
    ...scope,
    kind: "agent",
    request,
    send: async ({ idempotencyKey, onEvent }) => {
      active.resolve();
      await finish.promise;
      onEvent({
        ...failure({ kind: "agent", idempotencyKey, unknown: false }),
        phase: "completed",
        revision: 3,
        error: null,
      });
    },
  });
  await active.promise;
  const second = b.submit({
    ...scope,
    kind: "agent",
    request,
    send: async () => {
      queued.resolve();
      await cancel.promise;
      throw new NotSentError("Peer canceled");
    },
  });
  const rejected = expect(second).rejects.toThrow("Peer canceled");
  await queued.promise;
  finish.resolve();
  await first;
  cancel.resolve();
  await rejected;
  const values = await disk.getItem(
    `draft-creation:${JSON.stringify([scope.serverId, scope.draftId])}`,
  );
  expect(JSON.parse(values!).attempt.outcome).toBe("completed");
});
describe("automatic recovery after project re-registration", () => {
  const original = {
    ...worktreeRequest,
    source: { ...worktreeRequest.source, projectId: "project" },
  };
  const changed = { ...original, source: { ...original.source, projectId: "new" } };
  async function setup(unknown = false) {
    const disk = storage();
    await creationsFor(disk).submit({
      ...scope,
      kind: "workspace",
      request: original,
      send: async ({ idempotencyKey, onEvent }) => {
        onEvent({
          ...failure({ kind: "workspace", idempotencyKey, unknown }),
          workspace: handedOffWorkspace,
        });
      },
    });
    const host = {
      fetchWorkspace: vi.fn(async (): Promise<typeof handedOffWorkspace | null> => null),
      listProjects: vi.fn(async () => ({
        projects: [{ projectRootPath: "/repo", projectId: "new" }],
      })),
    };
    return { disk, host, creations: creationsFor(disk) };
  }
  it("replaces a vanished workspace once, retaining the draft and a stable new receipt", async () => {
    const { disk, host, creations } = await setup();
    const input = { ...scope, request: changed, host };
    expect(await creations.workspaceRetry(input)).toEqual({ kind: "create" });
    const send = vi.fn(async ({ idempotencyKey }: { idempotencyKey: string }) => idempotencyKey);
    const onAdmitted = vi.fn(async (_refreshDestination: boolean) => {});
    const key = await creations.submit({ ...input, kind: "workspace", onAdmitted, send });
    expect(onAdmitted).toHaveBeenLastCalledWith(true, expect.any(Number));
    expect(key).not.toEqual(draftCreationKey(scope.draftId, original));
    expect(await creationsFor(disk).submit({ ...input, kind: "workspace", onAdmitted, send })).toBe(
      key,
    );
    expect(onAdmitted).toHaveBeenLastCalledWith(false, expect.any(Number));
    expect(host.fetchWorkspace).toHaveBeenCalledWith("workspace-1");
  });
  it("reuses a confirmed active placement without cloning it", async () => {
    const { host, creations } = await setup();
    const workspace = { ...handedOffWorkspace, projectId: "new" };
    host.fetchWorkspace.mockResolvedValue(workspace);
    expect(await creations.workspaceRetry({ ...scope, request: changed, host })).toEqual({
      kind: "reuse",
      workspace,
    });
  });
  it("refuses ambiguous catalogs, changed branches and offline lookups", async () => {
    const { host, creations } = await setup();
    host.listProjects.mockResolvedValue({
      projects: ["new", "project"].map((projectId) => ({ projectId, projectRootPath: "/repo" })),
    });
    await expect(creations.workspaceRetry({ ...scope, request: changed, host })).rejects.toThrow(
      "placement",
    );
    await expect(
      creations.workspaceRetry({
        ...scope,
        request: { ...changed, source: { ...changed.source, branchName: "elsewhere" } },
        host,
      }),
    ).rejects.toThrow("placement");
    host.fetchWorkspace.mockRejectedValue(new Error("offline"));
    await expect(creations.workspaceRetry({ ...scope, request: changed, host })).rejects.toThrow(
      "offline",
    );
  });
  it("never resets uncertain starts on a missing receipt", async () => {
    const { host, creations } = await setup(true);
    const observe = vi.fn(async () => null);
    await expect(
      creations.workspaceRetry({ ...scope, request: changed, host, observe }),
    ).rejects.toBeInstanceOf(DraftCreationOutcomeUnknownError);
    expect(observe).toHaveBeenCalledOnce();
    expect(host.fetchWorkspace).not.toHaveBeenCalled();
  });
});

it("keeps the new key when the same project loses its failed workspace", async () => {
  const disk = storage();
  const source = { ...worktreeRequest.source, projectId: "project" };
  const input = { ...scope, request: { ...worktreeRequest, source } };
  const creations = creationsFor(disk);
  const first = await creations.submit({
    ...input,
    kind: "workspace",
    send: async ({ onEvent, idempotencyKey }) => {
      onEvent({
        ...failure({ kind: "workspace", idempotencyKey, unknown: false }),
        workspace: handedOffWorkspace,
      });
      return idempotencyKey;
    },
  });
  const host = {
    fetchWorkspace: async () => null,
    listProjects: async () => ({ projects: [{ projectRootPath: "/repo", projectId: "project" }] }),
  };
  expect(await creations.workspaceRetry({ ...input, host })).toEqual({ kind: "create" });
  const retry = await creations.submit({
    ...input,
    kind: "workspace",
    send: async ({ idempotencyKey }) => idempotencyKey,
  });
  expect(retry).not.toBe(first);
  expect(
    await creationsFor(disk).submit({
      ...input,
      kind: "workspace",
      send: async ({ idempotencyKey }) => idempotencyKey,
    }),
  ).toBe(retry);
});
