import { expect, test, vi } from "vitest";
import type { PluginAccount, PluginCallOrigin } from "@getpaseo/plugin/server";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { describeHookWorkspace, validateBeforeResult, PluginHookHandlers } from "./index.js";

const paseo = createPaseoApi(
  new DaemonClient({ url: "ws://127.0.0.1:1/ws", clientId: "lifecycle-unit" }),
);

test("a failing archive check aborts the plugin's other archive checks before it reports", async () => {
  const hooks = new PluginHookHandlers(() => {});
  let siblingAborted = false;
  hooks.addHook("workspace.archive.before", async (_input, { signal }) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener(
        "abort",
        () => {
          siblingAborted = true;
          resolve();
        },
        { once: true },
      );
    });
  });
  hooks.addHook("workspace.archive.before", async () => {
    throw new Error("preview service unreachable");
  });

  await expect(
    hooks.invoke("archive-check", "workspace.archive.before", { workspace: { id: "wks" } }, paseo),
  ).rejects.toThrow("preview service unreachable");
  expect(siblingAborted).toBe(true);
});

test("removing an old registration twice preserves a newer registration for the same hook", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const remove = hooks.addHook("workspace.create.before", async ({ request }) => {
    return { ...request, title: "old" };
  });
  remove();
  hooks.addHook("workspace.create.before", async ({ request }) => {
    return { ...request, title: "new" };
  });
  remove();
  const output = await hooks.invoke(
    "operation",
    "workspace.create.before",
    {
      source: { kind: "directory", path: "/project" },
    },
    paseo,
  );
  expect(output).toEqual({ source: { kind: "directory", path: "/project" }, title: "new" });
});

test("before hooks compose returned requests and preserve the original input", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("workspace.create.before", async ({ request }) => {
    return { ...request, title: "first" };
  });
  hooks.addHook("workspace.create.before", async () => {
    return;
  });
  hooks.addHook("workspace.create.before", async ({ request }) => {
    return { ...request, title: request.title + ":second" };
  });
  const input = { source: { kind: "directory", path: "/project" } };
  expect(await hooks.invoke("operation", "workspace.create.before", input, paseo)).toEqual({
    source: { kind: "directory", path: "/project" },
    title: "first:second",
  });
  expect(input).toEqual({ source: { kind: "directory", path: "/project" } });
});

test("teardown aborts an active callback and removes its registrations", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("workspace.create.before", async (_input, context) => {
    await new Promise<void>((_resolve, reject) => {
      context.signal.addEventListener(
        "abort",
        () => {
          reject(new Error("Hook aborted"));
        },
        { once: true },
      );
    });
  });
  const invocation = hooks.invoke(
    "operation",
    "workspace.create.before",
    {
      source: { kind: "directory", path: "/project" },
    },
    paseo,
  );
  hooks.close();
  await expect(invocation).rejects.toThrow("Hook aborted");
  expect(hooks.catalog()).toEqual([]);
});

test("session-open hooks reject changes to session identity instead of silently ignoring them", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.open.before", async ({ request }) => {
    return { ...request, provider: "another-provider" };
  });
  await expect(
    hooks.invoke(
      "operation",
      "agent.open.before",
      {
        agentId: "agent",
        workspaceId: "workspace",
        provider: "claude",
        cwd: "/project",
        reason: "resume",
        purpose: "interactive",
        env: {},
        title: null,
        labels: {},
        metadata: {},
        tools: [],
        mcpServers: {},
      },
      paseo,
    ),
  ).rejects.toThrow("agent.open.before hooks can only change env");
});

test("a create hook that omits metadata passes on what an earlier hook added", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.create.before", async ({ request }) => ({
    ...request,
    metadata: { ...request.metadata, "new.plugin": { ticket: 42 } },
  }));
  hooks.addHook("agent.create.before", async ({ request }) => ({
    config: request.config,
    env: request.env,
  }));
  const seen: unknown[] = [];
  hooks.addHook("agent.create.before", async ({ request }) => {
    seen.push(request.metadata);
  });
  const result = await hooks.invoke(
    "operation",
    "agent.create.before",
    { config: { provider: "codex", cwd: "/project" }, env: {}, metadata: { original: true } },
    paseo,
  );
  expect(result).toMatchObject({ metadata: { original: true, "new.plugin": { ticket: 42 } } });
  expect(seen).toEqual([{ original: true, "new.plugin": { ticket: 42 } }]);
});

test("a workspace create hook that omits metadata passes on what an earlier hook added", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("workspace.create.before", async ({ request }) => ({
    ...request,
    metadata: { ...request.metadata, "new.plugin": { ticket: 42 } },
  }));
  hooks.addHook("workspace.create.before", async ({ request }) => ({ source: request.source }));
  const seen: unknown[] = [];
  hooks.addHook("workspace.create.before", async ({ request }) => {
    seen.push(request.metadata);
  });
  const result = await hooks.invoke(
    "operation",
    "workspace.create.before",
    { source: { kind: "directory", path: "/project" }, metadata: { original: true } },
    paseo,
  );
  expect(result).toMatchObject({ metadata: { original: true, "new.plugin": { ticket: 42 } } });
  expect(seen).toEqual([{ original: true, "new.plugin": { ticket: 42 } }]);

  const replacing = new PluginHookHandlers(() => {});
  replacing.addHook("workspace.create.before", async ({ request }) => ({
    ...request,
    metadata: {},
  }));
  await expect(
    replacing.invoke(
      "operation",
      "workspace.create.before",
      { source: { kind: "directory", path: "/project" }, metadata: { original: true } },
      paseo,
    ),
  ).resolves.toMatchObject({ metadata: {} });
});

test("a session-open hook that returns its own object without metadata or background leaves them unchanged", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.open.before", async ({ request }) => ({
    agentId: request.agentId,
    workspaceId: request.workspaceId,
    provider: request.provider,
    cwd: request.cwd,
    reason: request.reason,
    purpose: request.purpose,
    title: request.title,
    labels: request.labels,
    tools: request.tools,
    env: { HOOK: "1" },
    mcpServers: request.mcpServers,
  }));
  const result = await hooks.invoke(
    "operation",
    "agent.open.before",
    {
      agentId: "agent",
      workspaceId: null,
      provider: "codex",
      cwd: "/project",
      title: null,
      background: true,
      labels: {},
      metadata: { "linear.issue": { id: "ENG-1" } },
      tools: [],
      mcpServers: {},
      env: {},
      reason: "resume",
      purpose: "interactive",
    },
    paseo,
  );
  expect(result).toMatchObject({
    env: { HOOK: "1" },
    background: true,
    metadata: { "linear.issue": { id: "ENG-1" } },
  });
});

test.each([{ title: "Changed" }, { labels: { changed: "true" } }, { background: true }])(
  "session-open targeting metadata is read-only: %j",
  async (patch) => {
    const hooks = new PluginHookHandlers(() => {});
    hooks.addHook("agent.open.before", async ({ request }) => ({ ...request, ...patch }));
    await expect(
      hooks.invoke(
        "operation",
        "agent.open.before",
        {
          agentId: "agent",
          workspaceId: null,
          provider: "codex",
          cwd: "/project",
          title: "Original",
          background: false,
          labels: {},
          metadata: {},
          tools: [],
          mcpServers: {},
          env: {},
          reason: "create",
          purpose: "interactive",
        },
        paseo,
      ),
    ).rejects.toThrow(
      "agent.open.before hooks can only change env, tools, mcpServers, appendSystemPrompt, and wrap",
    );
  },
);

test("new request-changing registrations compose with legacy registrations in registration order", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.before("workspace.create", ({ request }) => ({ ...request, title: "legacy" }));
  hooks.addHook("workspace.create.before", async ({ request }) => ({
    ...request,
    title: request.title + ":new",
  }));
  hooks.before("workspace.create", ({ request }) => ({
    ...request,
    title: request.title + ":last",
  }));
  expect(
    await hooks.invoke(
      "operation",
      "workspace.create.before",
      {
        source: { kind: "directory", path: "/project" },
      },
      paseo,
    ),
  ).toEqual({ source: { kind: "directory", path: "/project" }, title: "legacy:new:last" });
});

test.each(["agent.session_open", "agent.create.prepare", "nonsense"])(
  "addHook rejects unsupported name %s at registration",
  (name) => {
    const hooks = new PluginHookHandlers(() => {});
    // @ts-expect-error Runtime validation also protects untyped plugins.
    expect(() => hooks.addHook(name, async () => {})).toThrow(name);
  },
);

test.each([
  ["workspace.create", "workspace.create.before"],
  ["workspace.created", "workspace.create.after"],
  ["workspace.archived", "workspace.archive.after"],
  ["agent.create", "agent.create.before"],
  ["agent.created", "agent.create.after"],
  ["agent.session_open", "agent.open.before"],
  ["agent.closed", "agent.close.after"],
  ["agent.archived", "agent.archive.after"],
  ["agent.turn_started", "agent.turn.before"],
  ["agent.turn_ended", "agent.turn.after"],
  ["agent.permission_requested", "agent.permission.before"],
  ["agent.permission_resolved", "agent.permission.after"],
] as const)("legacy %s registers only %s across the process boundary", (oldName, newName) => {
  const hooks = new PluginHookHandlers(() => {});
  const handler = async () => {};
  const remove =
    oldName === "workspace.create" || oldName === "agent.create" || oldName === "agent.session_open"
      ? hooks.before(oldName, handler)
      : hooks.on(oldName, handler);
  hooks.addHook(newName, async () => {});
  expect(hooks.catalog()).toEqual([newName]);
  remove();
  expect(hooks.catalog()).toEqual([newName]);
  hooks.close();
  expect(hooks.catalog()).toEqual([]);
});

test("legacy notifications and addHook share payloads, registration order, and cleanup", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const received: unknown[] = [];
  const remove = hooks.on("workspace.created", (event) => {
    received.push(["old", event]);
  });
  hooks.addHook("workspace.create.after", async (event) => {
    received.push(["new", event]);
  });
  const payload = {
    workspace: {
      id: "workspace",
      projectId: "project",
      cwd: "/project",
      name: null,
      archivedAt: null,
    },
  };
  await hooks.invoke("first", "workspace.create.after", payload, paseo);
  remove();
  remove();
  await hooks.invoke("second", "workspace.create.after", payload, paseo);
  expect(received).toEqual([
    ["old", payload],
    ["new", payload],
    ["new", payload],
  ]);
});

test("a waiting after hook propagates failures and stops later handlers", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const received: string[] = [];
  hooks.addHook("worktree.create.after", async ({ worktree }) => {
    received.push(worktree.path);
    throw new Error("cannot initialize worktree");
  });
  hooks.addHook("worktree.create.after", async () => {
    received.push("unexpected later handler");
  });
  await expect(
    hooks.invoke(
      "worktree",
      "worktree.create.after",
      {
        worktree: { path: "/worktree", branch: "feature", sourceCheckout: "/source" },
      },
      paseo,
    ),
  ).rejects.toThrow("cannot initialize worktree");
  expect(received).toEqual(["/worktree"]);
});

test("checkout-branch hooks strip and warn on an unknown field while still enforcing worktree invariants", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const request = {
      kind: "checkout-branch" as const,
      repoRoot: "/repo",
      sourceCheckout: "/repo",
      branch: "feature",
      slug: "feature",
      path: "/work/feature",
    };
    await expect(
      validateBeforeResult("worktree.create.before", request, { ...request, baseRef: "main" }),
    ).resolves.toEqual(request);
    expect(warn).toHaveBeenCalled();

    await expect(
      validateBeforeResult("worktree.create.before", request, {
        ...request,
        repoRoot: "/other",
      }),
    ).rejects.toThrow("worktree.create.before hooks cannot change repoRoot or sourceCheckout");
  } finally {
    warn.mockRestore();
  }
});

test("session-open instructions compose, survive old hooks, and are ignored for history", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    appendSystemPrompt: [...(request.appendSystemPrompt ?? []), "first"],
  }));
  hooks.addHook("agent.open.before", async ({ request }) => {
    const { appendSystemPrompt: _ignored, ...oldRequest } = request;
    return oldRequest;
  });
  hooks.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    appendSystemPrompt: [...(request.appendSystemPrompt ?? []), "second"],
  }));
  const input = {
    agentId: "agent",
    workspaceId: null,
    provider: "codex",
    cwd: "/project",
    reason: "resume",
    purpose: "interactive",
    env: {},
    title: null,
    labels: {},
    metadata: {},
    tools: [],
    mcpServers: {},
  };
  const interactive = await hooks.invoke("interactive", "agent.open.before", input, paseo);
  expect(interactive).toMatchObject({ appendSystemPrompt: ["first", "second"] });
  const history = await hooks.invoke(
    "history",
    "agent.open.before",
    { ...input, purpose: "history" },
    paseo,
  );
  expect(history).not.toHaveProperty("appendSystemPrompt");
});

const openInput = {
  agentId: "agent",
  workspaceId: null,
  provider: "codex",
  cwd: "/project",
  reason: "resume",
  purpose: "interactive",
  env: {},
  title: null,
  labels: {},
  metadata: {},
  tools: [],
  mcpServers: {},
};

type OpenHookResult = (request: Record<string, unknown>) => Record<string, unknown>;

/** Runs `results` as successive `agent.open.before` hooks of one plugin. */
async function invokeOpen(results: OpenHookResult[], input: Record<string, unknown> = openInput) {
  const hooks = new PluginHookHandlers(() => {});
  for (const result of results) {
    hooks.addHook("agent.open.before", async ({ request }) => result(request) as never);
  }
  return await hooks.invoke("open", "agent.open.before", input, paseo);
}

const withWrap =
  (...wrap: string[]): OpenHookResult =>
  (request) => ({ ...request, wrap });

test("a session-open hook can select a launch wrap", async () => {
  expect(await invokeOpen([withWrap("/usr/local/bin/sandbox", "--profile", "a b")])).toMatchObject({
    wrap: ["/usr/local/bin/sandbox", "--profile", "a b"],
  });
});

test("before hook results strip and warn on unknown keys across all 6 hooks while enforcing read-only fields", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    // agent.open.before (local result schema + capabilities)
    const opened = await invokeOpen([
      (request) => ({
        ...request,
        notAHookField: true,
        env: { HOOK: "1" },
      }),
    ]);
    expect(opened).toMatchObject({ env: { HOOK: "1" } });
    expect(opened).not.toHaveProperty("notAHookField");

    // agent.create.before
    const createReq = {
      config: { provider: "claude", cwd: "/work/a" },
      metadata: { a: 1 },
      workspaceId: "wks_a",
    };
    const createRes = await validateBeforeResult("agent.create.before", createReq, {
      ...createReq,
      futureCreateField: "ok",
    });
    expect(createRes).toEqual(createReq);

    // workspace.create.before
    const wsReq = { source: { kind: "directory" as const, path: "/project" } };
    const wsRes = await validateBeforeResult("workspace.create.before", wsReq, {
      ...wsReq,
      futureWorkspaceField: true,
    });
    expect(wsRes).toEqual(wsReq);

    // terminal.create.before
    const termReq = {
      workspaceId: "wks_a",
      cwd: "/work/a",
      source: "client" as const,
      name: "Shell",
      command: null,
      args: [],
      input: null,
      env: {},
    };
    const termRes = await validateBeforeResult("terminal.create.before", termReq, {
      ...termReq,
      env: { A: "1" },
      futureTerminalField: 42,
    });
    expect(termRes).toEqual({ ...termReq, env: { A: "1" } });

    // command.run.before
    const cmdReq = {
      workspaceId: null,
      cwd: "/work/a",
      purpose: "setup" as const,
      command: "npm test",
      env: {},
    };
    const cmdRes = await validateBeforeResult("command.run.before", cmdReq, {
      ...cmdReq,
      env: { B: "2" },
      futureCommandField: "ignored",
    });
    expect(cmdRes).toEqual({ ...cmdReq, env: { B: "2" } });

    expect(warn.mock.calls.length).toBeGreaterThanOrEqual(5);

    // Launch-control fields on hooks that do not support them must fail closed instead of stripping.
    await expect(
      validateBeforeResult("agent.create.before", createReq, {
        ...createReq,
        wrap: ["/usr/bin/sandbox"],
      }),
    ).rejects.toThrow(/wrap/);
    await expect(
      validateBeforeResult("workspace.create.before", wsReq, {
        ...wsReq,
        wrap: ["/usr/bin/sandbox"],
      }),
    ).rejects.toThrow(/wrap/);
    await expect(
      validateBeforeResult("terminal.create.before", termReq, {
        ...termReq,
        mcpServers: { extra: { type: "stdio", command: "/bin/server" } },
      }),
    ).rejects.toThrow(/mcpServers/);
  } finally {
    warn.mockRestore();
  }
});

test.each<[string, OpenHookResult, Record<string, unknown>]>([
  [
    "omits it",
    ({ wrap: _wrap, ...request }) => ({ ...request, env: { LATER: "1" } }),
    { wrap: ["/usr/local/bin/sandbox"], env: { LATER: "1" } },
  ],
  ["repeats it", withWrap("/usr/local/bin/sandbox"), { wrap: ["/usr/local/bin/sandbox"] }],
])("an earlier wrap stays when a later session-open hook %s", async (_case, later, expected) => {
  expect(await invokeOpen([withWrap("/usr/local/bin/sandbox"), later])).toMatchObject(expected);
});

test.each<[string, OpenHookResult[], string]>([
  [
    "a later hook returns a different wrap",
    [withWrap("/usr/local/bin/sandbox"), withWrap("/usr/local/bin/other")],
    "cannot change a wrap",
  ],
  ["the executable is relative", [withWrap("sandbox")], "must be an absolute path"],
  ["the executable is empty", [withWrap("")], "must be an absolute path"],
])("a session-open wrap fails the open when %s", async (_case, results, message) => {
  await expect(invokeOpen(results)).rejects.toThrow(message);
});

test("a history open keeps the wrap while tools and MCP servers are stripped", async () => {
  const history = await invokeOpen(
    [
      (request) => ({
        ...request,
        wrap: ["/usr/local/bin/sandbox"],
        mcpServers: { extra: { type: "stdio", command: "/bin/server" } },
        appendSystemPrompt: ["history"],
      }),
    ],
    { ...openInput, purpose: "history" },
  );
  expect(history).toMatchObject({ wrap: ["/usr/local/bin/sandbox"], tools: [], mcpServers: {} });
  expect(history).not.toHaveProperty("appendSystemPrompt");
});

const terminalRequest = {
  workspaceId: "wks_a",
  cwd: "/work/a",
  source: "client" as const,
  name: "Shell",
  command: null,
  args: [],
  input: null,
  env: {},
};
const commandRequest = {
  workspaceId: null,
  cwd: "/work/a",
  purpose: "teardown" as const,
  command: "make clean && rm -rf build",
  env: {},
};

test("terminal and command hooks can change env and wrap", async () => {
  await expect(
    validateBeforeResult("terminal.create.before", terminalRequest, {
      ...terminalRequest,
      env: { WRAPPED: "1" },
      wrap: ["/usr/bin/sandbox", "--workspace", "wks_a"],
    }),
  ).resolves.toEqual({
    ...terminalRequest,
    env: { WRAPPED: "1" },
    wrap: ["/usr/bin/sandbox", "--workspace", "wks_a"],
  });
  await expect(
    validateBeforeResult("command.run.before", commandRequest, {
      ...commandRequest,
      wrap: ["/usr/bin/sandbox"],
    }),
  ).resolves.toMatchObject({ command: "make clean && rm -rf build", wrap: ["/usr/bin/sandbox"] });
});

test.each<[string, "terminal.create.before" | "command.run.before", object, object, string]>([
  [
    "a terminal's directory",
    "terminal.create.before",
    terminalRequest,
    { cwd: "/elsewhere" },
    "terminal.create.before hooks can only change env and wrap",
  ],
  [
    "a terminal's program",
    "terminal.create.before",
    terminalRequest,
    { command: "/usr/bin/sandbox" },
    "terminal.create.before hooks can only change env and wrap",
  ],
  [
    "a command's text",
    "command.run.before",
    commandRequest,
    { command: "sandbox make clean" },
    "command.run.before hooks can only change env and wrap",
  ],
  [
    "a command's purpose",
    "command.run.before",
    commandRequest,
    { purpose: "setup" },
    "command.run.before hooks can only change env and wrap",
  ],
  [
    "a relative wrap",
    "command.run.before",
    commandRequest,
    { wrap: ["sandbox"] },
    "wrap executable must be an absolute path",
  ],
])("a hook cannot change %s", async (_case, name, request, change, message) => {
  await expect(
    validateBeforeResult(name, request as never, { ...request, ...change }),
  ).rejects.toThrow(message);
});

test.each(["terminal.create.before", "command.run.before"] as const)(
  "%s keeps the first wrap and rejects a different one",
  async (name) => {
    const initial = name === "terminal.create.before" ? terminalRequest : commandRequest;
    const hooks = new PluginHookHandlers(() => {});
    hooks.addHook(
      name,
      async ({ request }) => ({ ...request, wrap: ["/usr/bin/sandbox"] }) as never,
    );
    hooks.addHook(name, async ({ request }) => {
      const { wrap: _omitted, ...rest } = request as typeof request & { wrap?: unknown };
      return { ...rest, env: { LATER: "1" } } as never;
    });
    await expect(hooks.invoke("first", name, initial, paseo)).resolves.toMatchObject({
      wrap: ["/usr/bin/sandbox"],
      env: { LATER: "1" },
    });
    hooks.addHook(name, async ({ request }) => ({ ...request, wrap: ["/usr/bin/other"] }) as never);
    await expect(hooks.invoke("second", name, initial, paseo)).rejects.toThrow(
      `${name} hooks cannot change a wrap an earlier hook selected`,
    );
  },
);

test("agent creation hooks keep the workspace, including from plugins that omit it", async () => {
  const request = {
    config: { provider: "claude", cwd: "/work/a" },
    metadata: { "issues.id": "ENG-1" },
    workspaceId: "wks_a",
  };
  // A result built before either field existed keeps both.
  await expect(
    validateBeforeResult("agent.create.before", request, { config: request.config }),
  ).resolves.toEqual(request);
  await expect(
    validateBeforeResult("agent.create.before", request, {
      config: request.config,
      metadata: { "issues.id": "ENG-2" },
    }),
  ).resolves.toEqual({ ...request, metadata: { "issues.id": "ENG-2" } });
  await expect(
    validateBeforeResult("agent.create.before", request, { ...request, workspaceId: "wks_b" }),
  ).rejects.toThrow("agent.create.before hooks cannot change the workspace");
});

test("describeHookWorkspace exposes untrusted based on untrustedSource", () => {
  const base = {
    workspaceId: "wks_1",
    projectId: "prj_1",
    cwd: "/work/a",
    kind: "worktree" as const,
    displayName: "pr-42",
    title: null,
    metadata: {},
    createdAt: "2026-04-22T00:00:00.000Z",
    updatedAt: "2026-04-22T00:00:00.000Z",
    archivedAt: null,
  };
  expect(describeHookWorkspace(base)).toMatchObject({ id: "wks_1", untrusted: false });
  expect(
    describeHookWorkspace({
      ...base,
      untrustedSource: {
        kind: "change_request",
        forge: "github",
        number: 42,
        headRepository: "fork-owner/repo",
      },
    }),
  ).toMatchObject({ id: "wks_1", untrusted: true });
});

test("agent.open.before preserves omitted capabilities and rejects mutating capabilities", async () => {
  const capabilities = {
    tools: true,
    disabledTools: ["list_agents"],
    appendSystemPrompt: true,
    mcpServers: true,
  };
  const inputWithCaps = {
    ...openInput,
    background: false,
    metadata: {},
    capabilities,
  };

  // Omitting capabilities (older plugin) preserves capabilities for downstream hooks and result.
  const hooks = new PluginHookHandlers(() => {});
  const downstreamSeen: unknown[] = [];
  hooks.addHook("agent.open.before", async ({ request }) => {
    const { capabilities: _omitted, ...rest } = request as typeof request & {
      capabilities?: unknown;
    };
    return { ...rest, env: { FIRST: "1" } } as never;
  });
  hooks.addHook("agent.open.before", async ({ request }) => {
    downstreamSeen.push((request as typeof request & { capabilities?: unknown }).capabilities);
    return undefined;
  });
  const preserved = await hooks.invoke("preserve-caps", "agent.open.before", inputWithCaps, paseo);
  expect(downstreamSeen).toEqual([capabilities]);
  expect(preserved).toMatchObject({ env: { FIRST: "1" }, capabilities });

  // Returning modified capabilities is rejected.
  const mutateReturn = new PluginHookHandlers(() => {});
  mutateReturn.addHook("agent.open.before", async ({ request }) => {
    const req = request as typeof request & { capabilities: typeof capabilities };
    return {
      ...req,
      capabilities: { ...req.capabilities, tools: false },
    } as never;
  });
  await expect(
    mutateReturn.invoke("mutate-return", "agent.open.before", inputWithCaps, paseo),
  ).rejects.toThrow(
    "agent.open.before hooks can only change env, tools, mcpServers, appendSystemPrompt, and wrap",
  );

  // Returning mutated disabledTools is also rejected.
  const mutateDisabled = new PluginHookHandlers(() => {});
  mutateDisabled.addHook("agent.open.before", async ({ request }) => {
    const req = request as typeof request & { capabilities: typeof capabilities };
    return {
      ...req,
      capabilities: { ...req.capabilities, disabledTools: [] },
    } as never;
  });
  await expect(
    mutateDisabled.invoke("mutate-disabled", "agent.open.before", inputWithCaps, paseo),
  ).rejects.toThrow(
    "agent.open.before hooks can only change env, tools, mcpServers, appendSystemPrompt, and wrap",
  );

  // In-place mutation cannot affect the host's capabilities (either throws on frozen object or is ignored).
  const mutateInPlace = new PluginHookHandlers(() => {});
  mutateInPlace.addHook("agent.open.before", async ({ request }) => {
    try {
      const req = request as typeof request & {
        capabilities: { tools: boolean; disabledTools: string[] };
      };
      req.capabilities.tools = false;
      req.capabilities.disabledTools.push("extra");
    } catch {
      // Expected if frozen.
    }
    return undefined;
  });
  const afterInPlace = await mutateInPlace.invoke(
    "mutate-in-place",
    "agent.open.before",
    inputWithCaps,
    paseo,
  );
  expect(afterInPlace).toMatchObject({ capabilities });

  // Partial or newer capabilities object strips unknown keys with a warning and restores read-only capabilities.
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const partialNewer = new PluginHookHandlers(() => {});
    partialNewer.addHook("agent.open.before", async ({ request }) => {
      return {
        ...request,
        capabilities: { tools: true, futureCapability: true },
        env: { PARTIAL_CAPS: "1" },
      } as never;
    });
    const partialResult = await partialNewer.invoke(
      "partial-caps",
      "agent.open.before",
      inputWithCaps,
      paseo,
    );
    expect(partialResult).toMatchObject({ env: { PARTIAL_CAPS: "1" }, capabilities });
    expect(warn).toHaveBeenCalled();

    // Partial capabilities that mutates a known field still fails tamper protection.
    const partialMutated = new PluginHookHandlers(() => {});
    partialMutated.addHook("agent.open.before", async ({ request }) => {
      return {
        ...request,
        capabilities: { tools: false, futureCapability: true },
      } as never;
    });
    await expect(
      partialMutated.invoke("partial-mutated", "agent.open.before", inputWithCaps, paseo),
    ).rejects.toThrow(
      "agent.open.before hooks can only change env, tools, mcpServers, appendSystemPrompt, and wrap",
    );
  } finally {
    warn.mockRestore();
  }
});

test("delivers frozen caller account and origin to before and audit hooks with system fallback", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const seen: Array<{
    hook: string;
    account: PluginAccount;
    origin: PluginCallOrigin;
    event?: unknown;
  }> = [];
  hooks.addHook("workspace.create.before", async ({ request }, { account, origin }) => {
    expect(Object.isFrozen(account)).toBe(true);
    expect(Object.isFrozen(account.permissions)).toBe(true);
    expect(Object.isFrozen(account.metadata)).toBe(true);
    expect(Object.isFrozen(origin)).toBe(true);
    seen.push({ hook: "before", account, origin });
    return request;
  });
  hooks.addHook("access.admit.after", async (event, { account, origin }) => {
    expect(Object.isFrozen(account)).toBe(true);
    expect(Object.isFrozen(account.permissions)).toBe(true);
    expect(Object.isFrozen(account.metadata)).toBe(true);
    expect(Object.isFrozen(origin)).toBe(true);
    seen.push({ hook: "after", event, account, origin });
  });

  await hooks.invoke(
    "hook-1",
    "workspace.create.before",
    { source: { kind: "directory", path: "/repo" } },
    paseo,
    {
      account: {
        id: "acc_alice",
        service: false,
        label: "Alice",
        permissions: ["workspace.write"],
        metadata: { team: "infra" },
      },
      origin: { sessionId: "sess_1", transport: "direct" },
    },
  );
  await hooks.invoke(
    "hook-2",
    "access.admit.after",
    { outcome: "admitted", transport: "local_ipc" },
    paseo,
  );

  expect(seen).toEqual([
    {
      hook: "before",
      account: {
        id: "acc_alice",
        service: false,
        label: "Alice",
        permissions: ["workspace.write"],
        metadata: { team: "infra" },
      },
      origin: { sessionId: "sess_1", transport: "direct" },
    },
    {
      hook: "after",
      event: { outcome: "admitted", transport: "local_ipc" },
      account: {
        id: "system",
        service: true,
        label: "System",
        permissions: expect.any(Array),
        metadata: {},
      },
      origin: {},
    },
  ]);
});
