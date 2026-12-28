import { expect, test, vi } from "vitest";
import { z } from "zod";
import { AuthenticationService } from "./index.js";

test("a cancelled attempt never admits credential storage", async () => {
  const host = new AuthenticationService();
  let saved = false;
  let commit!: () => Promise<void>;
  host.register({
    metadata: {
      id: "synthetic",
      label: "Synthetic",
      credentialType: "synthetic.v1",
      methods: [{ id: "key", label: "Key" }],
      supportsRevoke: false,
    },
    port: {
      call: async ({ operation, input }) => {
        if (operation === "status") return { status: "sign_in_required", reason: "missing" };
        if (operation === "authenticate") {
          const { attemptId } = input as { attemptId: string };
          commit = async () => {
            host.admitCommit({ pluginId: "source-plugin", id: attemptId });
            saved = true;
          };
          await new Promise(() => {});
        }
      },
      cancel: () => {},
    },
    pluginId: "source-plugin",
  });
  const attempt = host.start({ owner: "owner", sourceId: "synthetic", methodId: "key" });
  await Promise.resolve();
  expect(host.cancel({ owner: "owner", id: attempt.id }).outcome).toBe("cancelled");
  await expect(commit()).rejects.toThrow("Attempt is not active");
  expect(saved).toBe(false);
  host.close();
});

test("unloading a source during acquisition returns unavailable", async () => {
  const host = new AuthenticationService();
  host.register({
    metadata,
    port: {
      call: async ({ operation, signal }) =>
        operation === "status"
          ? missing
          : new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("Worker stopped")), {
                once: true,
              });
            }),
      cancel() {},
    },
    pluginId: "plugin",
  });
  const result = host.acquire({
    pluginId: "consumer",
    request: {
      sourceId: metadata.id,
      credentialType: metadata.credentialType,
      forceRefresh: false,
    },
    signal: new AbortController().signal,
  });
  host.unregisterPlugin("plugin");
  await expect(result).resolves.toEqual({
    status: "unavailable",
    message: "Authentication source is unavailable",
  });
  host.close();
});
const metadata = {
  id: "fixture",
  label: "Fixture",
  credentialType: "fixture.v1",
  methods: [{ id: "key", label: "Key" }],
  supportsRevoke: true,
};
const missing = { status: "sign_in_required", reason: "missing" };

test("only the current prompt accepts input, and replacement rejects the previous waiter", async () => {
  const host = new AuthenticationService();
  host.register({
    metadata,
    port: {
      call: async ({ operation }) => (operation === "status" ? missing : new Promise(() => {})),
      cancel() {},
    },
    pluginId: "plugin",
  });
  const attempt = host.start({ owner: "principal-a/client", sourceId: "fixture", methodId: "key" });
  const first = host.requestInput({
    pluginId: "plugin",
    id: attempt.id,
    raw: {
      message: "First",
      actions: [],
      input: { label: "First", secret: false },
    },
  });
  const firstResult = expect(first).rejects.toThrow("prompt ended");
  const firstId = host.get({ owner: "principal-a/client", id: attempt.id }).prompt!.id;
  const second = host.requestInput({
    pluginId: "plugin",
    id: attempt.id,
    raw: {
      message: "Second",
      actions: [],
      input: { label: "Second", secret: true },
    },
  });
  await firstResult;
  const secondId = host.get({ owner: "principal-a/client", id: attempt.id }).prompt!.id;
  expect(() =>
    host.input({ owner: "principal-a/client", id: attempt.id, promptId: firstId, value: "stale" }),
  ).toThrow("stale");
  expect(() =>
    host.input({
      owner: "principal-b/client",
      id: attempt.id,
      promptId: secondId,
      value: "other principal",
    }),
  ).toThrow("unavailable");
  host.input({ owner: "principal-a/client", id: attempt.id, promptId: secondId, value: "secret" });
  expect(() =>
    host.input({
      owner: "principal-a/client",
      id: attempt.id,
      promptId: secondId,
      value: "duplicate",
    }),
  ).toThrow("stale");
  await expect(second).resolves.toBe("secret");
  const settled = host.get({ owner: "principal-a/client", id: attempt.id });
  expect(settled.state).toBe("waiting");
  expect(settled.prompt).toBeUndefined();
  expect(settled.step).toEqual({ message: "Second", actions: [] });
  expect(settled.error).toBeUndefined();
  expect(Object.keys(settled).sort()).toEqual([
    "deadline",
    "id",
    "methodId",
    "prompt",
    "sourceId",
    "state",
    "step",
  ]);
  host.close();
});

test("expired attempt rejects late input even before its scheduled timer runs", async () => {
  let now = Date.parse("2026-10-08T00:00:00Z");
  const host = new AuthenticationService({ now: () => now });
  host.register({
    metadata,
    port: {
      call: async ({ operation }) => (operation === "status" ? missing : new Promise(() => {})),
      cancel() {},
    },
    pluginId: "plugin",
  });
  const attempt = host.start({ owner: "owner", sourceId: "fixture", methodId: "key" });
  const waiting = host.requestInput({
    pluginId: "plugin",
    id: attempt.id,
    raw: {
      message: "Input",
      actions: [],
      input: { label: "Input", secret: false },
    },
  });
  const ended = expect(waiting).rejects.toThrow("prompt ended");
  const promptId = host.get({ owner: "owner", id: attempt.id }).prompt!.id;
  now += 600_001;
  expect(() => host.input({ owner: "owner", id: attempt.id, promptId, value: "late" })).toThrow(
    "stale",
  );
  await ended;
  expect(host.get({ owner: "owner", id: attempt.id }).state).toBe("expired");
  host.close();
});

test("finalization is irrevocable; safe failure replaces raw source exceptions", async () => {
  const host = new AuthenticationService();
  let rejectFlow!: (error: Error) => void;
  host.register({
    metadata,
    port: {
      call: async ({ operation }) =>
        operation === "status"
          ? missing
          : new Promise((_resolve, reject) => {
              rejectFlow = reject;
            }),
      cancel() {},
    },
    pluginId: "plugin",
  });
  const attempt = host.start({ owner: "owner", sourceId: "fixture", methodId: "key" });
  host.admitCommit({ pluginId: "plugin", id: attempt.id });
  expect(host.cancel({ owner: "owner", id: attempt.id }).outcome).toBe("too_late");
  await expect(
    host.disconnect({ owner: "other", sourceId: "fixture", revoke: false }),
  ).rejects.toThrow("busy");
  await expect(
    host.disconnect({ owner: "owner", sourceId: "fixture", revoke: false }),
  ).rejects.toThrow("finishing");
  expect(() => host.admitCommit({ pluginId: "plugin", id: attempt.id })).toThrow("not active");
  rejectFlow(new Error("RAW_VENDOR_SECRET"));
  await expect
    .poll(() => host.get({ owner: "owner", id: attempt.id }).state, { timeout: 10_000 })
    .toBe("failed");
  expect(host.get({ owner: "owner", id: attempt.id }).error).toBe(
    "Authentication failed; check source status and retry",
  );
  host.close();
});

test("metadata excludes challenges; source formats are checked and duplicate IDs rejected", async () => {
  const host = new AuthenticationService();
  const port = { call: async () => missing, cancel() {} };
  host.register({ metadata, port, pluginId: "plugin" });
  expect(() => host.register({ metadata, port, pluginId: "other-plugin" })).toThrow("Duplicate");
  expect(() => host.start({ owner: "owner", sourceId: "fixture", methodId: "unknown" })).toThrow(
    "Unknown",
  );
  const attempt = host.start({ owner: "owner", sourceId: "fixture", methodId: "key" });
  // Do not let this fake source finish while testing the current challenge.
  const step = {
    message: "Login",
    actions: [{ type: "show_code", code: "CHALLENGE_SECRET", instruction: "Compare" }],
  };
  host.publish({ pluginId: "plugin", id: attempt.id, raw: step });
  expect(host.list()).toEqual([
    {
      id: "fixture",
      label: "Fixture",
      credentialType: "fixture.v1",
      methods: [{ id: "key", label: "Key" }],
      supportsRevoke: true,
      status: { status: "unavailable", message: "Checking authentication" },
    },
  ]);
  expect(() => host.publish({ pluginId: "other-plugin", id: attempt.id, raw: step })).toThrow(
    "not active",
  );
  expect(() =>
    host.publish({
      pluginId: "plugin",
      id: attempt.id,
      raw: {
        message: "Dangerous",
        actions: [{ type: "open_url", url: "file:///etc/passwd", label: "File" }],
      },
    }),
  ).toThrow();
  await expect(
    host.acquire({
      pluginId: "consumer",
      request: { sourceId: "fixture", credentialType: "wrong", forceRefresh: false },
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow("mismatch");
  host.close();
});

test("a status probe that ignores cancellation fails at the service deadline", async () => {
  vi.useFakeTimers();
  try {
    const host = new AuthenticationService();
    host.register({
      metadata,
      port: { call: () => new Promise(() => {}), cancel() {} },
      pluginId: "plugin",
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(host.list()[0]?.status).toEqual({
      status: "error",
      message: "Unable to check authentication",
    });
    host.close();
  } finally {
    vi.useRealTimers();
  }
});

test("published expiry clears connected status without idle acquisition", async () => {
  const host = new AuthenticationService();
  let acquisitions = 0;
  const expiresAt = new Date(Date.now() + 500).toISOString();
  host.register({
    metadata,
    port: {
      call: async ({ operation }) => {
        if (operation === "acquire") acquisitions++;
        return { status: "connected", expiresAt };
      },
      cancel() {},
    },
    pluginId: "plugin",
  });
  await expect
    .poll(() => host.list()[0]?.status, { timeout: 10_000 })
    .toEqual({ status: "connected", expiresAt });
  await expect
    .poll(() => host.list()[0]?.status, { timeout: 10_000 })
    .toEqual({ status: "sign_in_required", reason: "expired" });
  expect(acquisitions).toBe(0);
  host.close();
});

test("a change arriving as a status check settles is rechecked", async () => {
  const host = new AuthenticationService();
  let label = "First";
  let scheduled = false;
  host.subscribe(() => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      label = "Second";
      host.changed("fixture");
    });
  });
  host.register({
    metadata,
    port: { call: async () => ({ status: "connected", accountLabel: label }), cancel() {} },
    pluginId: "plugin",
  });
  try {
    await expect
      .poll(() => host.list()[0]?.status, { timeout: 10_000 })
      .toEqual({ status: "connected", accountLabel: "Second" });
  } finally {
    host.close();
  }
});

test("unloading an inline worker keeps an admitted writer excluded until its save settles", async () => {
  const { createAuthenticationWorker } = await import("./worker.js");
  const { createAuthenticationPluginBridge } = await import("./index.js");
  const host = new AuthenticationService();
  let release!: () => void, entered!: () => void;
  const staged = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const save = new Promise<void>((resolve) => {
    release = resolve;
  });
  let worker: ReturnType<typeof createAuthenticationWorker>;
  const bridge = createAuthenticationPluginBridge(host, {
    pluginId: "plugin",
    send: async (message) => {
      queueMicrotask(() => worker.receive(message));
    },
  });
  worker = createAuthenticationWorker({
    send: (message) => {
      queueMicrotask(() => bridge.receive(message));
    },
  });
  worker.register({
    id: "fixture",
    label: "Fixture",
    methods: [{ id: "key", label: "Key" }],
    credential: { id: "fixture.v1", schema: z.object({ key: z.string() }) },
    async status() {
      return { status: "sign_in_required", reason: "missing" };
    },
    async acquire() {
      return { status: "sign_in_required", reason: "missing" };
    },
    async disconnect() {},
    async authenticate(_method, flow) {
      await flow.commit(async () => {
        entered();
        await save;
      });
    },
  });
  bridge.publish(worker.catalog());
  try {
    host.start({ owner: "owner", sourceId: "fixture", methodId: "key" });
    await staged;
    host.unregisterPlugin("plugin");
    await Promise.resolve();
    expect(() =>
      host.register({
        metadata,
        port: { call: async () => missing, cancel() {} },
        pluginId: "replacement",
      }),
    ).toThrow("finishing");
    let stopped = false;
    const shutdown = Promise.resolve(worker.close()).then(() => {
      stopped = true;
      return undefined;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await shutdown;
    bridge.close();
    await expect
      .poll(
        () => {
          try {
            host.register({
              metadata,
              port: { call: async () => missing, cancel() {} },
              pluginId: "replacement",
            });
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 10_000 },
      )
      .toBe(true);
  } finally {
    release();
    await worker.close();
    bridge.close();
    host.close();
  }
});

test("late save settlement after finalization timeout emits change even when status matches", async () => {
  const host = new AuthenticationService({ finalizationMs: 20 });
  let resolveFlow!: () => void;
  const sameStatus = { status: "connected" as const, accountLabel: "Same Account" };
  host.register({
    metadata,
    port: {
      call: async ({ operation }) =>
        operation === "status"
          ? sameStatus
          : new Promise<void>((resolve) => {
              resolveFlow = resolve;
            }),
      cancel() {},
    },
    pluginId: "plugin",
  });
  try {
    await expect.poll(() => host.list()[0]?.status, { timeout: 10_000 }).toEqual(sameStatus);
    const attempt = host.start({ owner: "owner", sourceId: "fixture", methodId: "key" });
    host.admitCommit({ pluginId: "plugin", id: attempt.id });
    await expect
      .poll(() => host.get({ owner: "owner", id: attempt.id }).state, { timeout: 10_000 })
      .toBe("failed");
    await Promise.resolve();

    const notifications: string[] = [];
    host.subscribe((sourceId) => {
      notifications.push(sourceId);
    });
    host.saved({ pluginId: "plugin", id: attempt.id });
    resolveFlow();
    await expect.poll(() => notifications, { timeout: 10_000 }).toEqual(["fixture"]);
  } finally {
    host.close();
  }
});

test("cancelling a sign-in before it saves does not announce an account change", async () => {
  const host = new AuthenticationService();
  let abandon!: (error: Error) => void;
  let flow!: Promise<void>;
  const connected = { status: "connected" as const, accountLabel: "Current Account" };
  host.register({
    metadata,
    port: {
      call: ({ operation }) => {
        if (operation === "status") return Promise.resolve(connected);
        flow = new Promise<void>((_, reject) => {
          abandon = reject;
        });
        return flow;
      },
      cancel: () => abandon(new Error("cancelled")),
    },
    pluginId: "plugin",
  });
  try {
    await expect.poll(() => host.list()[0]?.status, { timeout: 10_000 }).toEqual(connected);
    const notifications: string[] = [];
    host.subscribe((sourceId) => {
      notifications.push(sourceId);
    });
    const attempt = host.start({ owner: "owner", sourceId: "fixture", methodId: "key" });
    const waiting = host.requestInput({
      pluginId: "plugin",
      id: attempt.id,
      raw: { message: "Name", actions: [], input: { label: "Name", secret: false } },
    });
    const rejected = expect(waiting).rejects.toThrow();
    expect(host.cancel({ owner: "owner", id: attempt.id }).outcome).toBe("cancelled");
    await rejected;
    await flow.catch(() => {});
    expect(notifications).toEqual([]);
  } finally {
    host.close();
  }
});

interface AuthenticateFlow {
  resolve(output: unknown): void;
  reject(error: Error): void;
}

/** Runs a sign-in that admits its save (and optionally acknowledges it), ends it as told, and reports what callers see. */
async function endAdmittedSignIn({
  acknowledgeSave,
  end,
}: {
  acknowledgeSave: boolean;
  end: (flow: AuthenticateFlow) => void;
}) {
  const host = new AuthenticationService();
  const connected = { status: "connected" as const, accountLabel: "Previous Account" };
  let flow!: AuthenticateFlow;
  let authenticating!: () => void;
  const started = new Promise<void>((resolve) => {
    authenticating = resolve;
  });
  host.register({
    metadata,
    port: {
      call: ({ operation }) => {
        if (operation === "status") return Promise.resolve(connected);
        authenticating();
        return new Promise<unknown>((resolve, reject) => {
          flow = { resolve, reject };
        });
      },
      cancel() {},
    },
    pluginId: "plugin",
  });
  try {
    await expect.poll(() => host.list()[0]?.status, { timeout: 10_000 }).toEqual(connected);
    const notifications: string[] = [];
    host.subscribe((sourceId) => {
      notifications.push(sourceId);
    });
    const { id } = host.start({ owner: "owner", sourceId: "fixture", methodId: "key" });
    await started;
    host.admitCommit({ pluginId: "plugin", id });
    if (acknowledgeSave) host.saved({ pluginId: "plugin", id });
    end(flow);
    await expect
      .poll(() => host.get({ owner: "owner", id }).state, { timeout: 10_000 })
      .not.toBe("finishing");
    return { attempt: host.get({ owner: "owner", id }), notifications };
  } finally {
    host.close();
  }
}

test("a sign-in that throws before acknowledging its admitted save fails and announces an account change", async () => {
  const { attempt, notifications } = await endAdmittedSignIn({
    acknowledgeSave: false,
    end: (flow) => flow.reject(new Error("failed after the new credentials were written")),
  });
  expect(attempt.state).toBe("failed");
  expect(attempt.error).toBe("Authentication failed; check source status and retry");
  expect(notifications).toContain("fixture");
});

test("a failure reported after an acknowledged save wins over success and announces an account change", async () => {
  const { attempt, notifications } = await endAdmittedSignIn({
    acknowledgeSave: true,
    end: (flow) =>
      flow.resolve({ failure: "Cleanup failed after the new credentials were written" }),
  });
  expect(attempt.state).toBe("failed");
  expect(attempt.error).toBe("Cleanup failed after the new credentials were written");
  expect(notifications).toContain("fixture");
});

test("registerSource supports login-only in-process sources, isLocalClient, and unavailable acquire", async () => {
  const { AuthenticationError } = await import("@getpaseo/plugin/server/authentication");
  const host = new AuthenticationService();
  let signedIn = false;
  let seenLocal: boolean | undefined;
  let disconnectCalls = 0;
  const reg = host.registerSource({
    id: "in-process-login",
    label: "In-process login",
    methods: [
      { id: "flow", label: "Flow" },
      { id: "policy", label: "Policy" },
      { id: "raw", label: "Raw" },
    ],
    async status() {
      return signedIn
        ? { status: "connected", accountLabel: "In-process user", via: "login" }
        : { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(methodId, flow) {
      seenLocal = flow.isLocalClient;
      if (methodId === "policy") throw new AuthenticationError("Blocked by policy");
      if (methodId === "raw") throw new Error("SECRET_IN_PROCESS_ERROR");
      flow.publish({
        message: "Copy command",
        actions: [{ type: "copy_command", command: "demo login", label: "Run" }],
      });
      await flow.commit(async () => {
        signedIn = true;
      });
    },
    async disconnect() {
      disconnectCalls++;
      signedIn = false;
    },
  });
  try {
    await expect
      .poll(() => host.list()[0]?.status, { timeout: 10_000 })
      .toEqual({
        status: "sign_in_required",
        reason: "missing",
      });
    expect(host.list()[0]?.credentialType).toBeUndefined();
    await expect(
      host.acquire({
        pluginId: "consumer",
        request: { sourceId: "in-process-login", credentialType: "any.v1", forceRefresh: false },
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({
      status: "unavailable",
      message: "Authentication source does not provide credentials",
    });

    const attempt = host.start({
      owner: "owner",
      sourceId: "in-process-login",
      methodId: "flow",
      isLocalClient: true,
    });
    await expect
      .poll(() => host.get({ owner: "owner", id: attempt.id }).state, { timeout: 10_000 })
      .toBe("succeeded");
    expect(seenLocal).toBe(true);
    await expect
      .poll(() => host.list()[0]?.status, { timeout: 10_000 })
      .toEqual({
        status: "connected",
        accountLabel: "In-process user",
        via: "login",
      });

    const policyAttempt = host.start({
      owner: "owner",
      sourceId: "in-process-login",
      methodId: "policy",
      isLocalClient: false,
    });
    await expect
      .poll(() => host.get({ owner: "owner", id: policyAttempt.id }).state, { timeout: 10_000 })
      .toBe("failed");
    expect(seenLocal).toBe(false);
    expect(host.get({ owner: "owner", id: policyAttempt.id }).error).toBe("Blocked by policy");

    const rawAttempt = host.start({
      owner: "owner",
      sourceId: "in-process-login",
      methodId: "raw",
    });
    await expect
      .poll(() => host.get({ owner: "owner", id: rawAttempt.id }).state, { timeout: 10_000 })
      .toBe("failed");
    expect(host.get({ owner: "owner", id: rawAttempt.id }).error).not.toContain(
      "SECRET_IN_PROCESS_ERROR",
    );

    await host.disconnect({ owner: "owner", sourceId: "in-process-login", revoke: false });
    expect(disconnectCalls).toBe(1);
    reg.unregister();
    expect(host.list()).toEqual([]);
  } finally {
    host.close();
  }
});

test("revoke reports a failed local cleanup separately from a failed remote revocation", async () => {
  const host = new AuthenticationService();
  let revoked = 0;
  let failRevoke = false;
  const reg = host.registerSource({
    id: "revocable",
    label: "Revocable",
    methods: [{ id: "flow", label: "Flow" }],
    async status() {
      return { status: "sign_in_required", reason: "missing" };
    },
    async authenticate() {},
    async revoke() {
      revoked++;
      if (failRevoke) throw new Error("remote down");
    },
    async disconnect() {
      throw new Error("disk locked");
    },
  });
  try {
    await expect.poll(() => host.list().length, { timeout: 10_000 }).toBe(1);
    await expect(
      host.disconnect({ owner: "owner", sourceId: "revocable", revoke: true }),
    ).rejects.toThrow(
      "Authentication was revoked, but the local login could not be cleared; disconnect to finish",
    );
    expect(revoked).toBe(1);

    failRevoke = true;
    await expect(
      host.disconnect({ owner: "owner", sourceId: "revocable", revoke: true }),
    ).rejects.toThrow("Unable to revoke authentication; local login retained");
  } finally {
    reg.unregister();
    host.close();
  }
});

test("credentialBindingKey serializes mutations across siblings and notifies all siblings on change", async () => {
  const host = new AuthenticationService();
  let sharedAccount: string | undefined;
  let releaseSave!: () => void;
  let saveStarted!: () => void;
  let releaseDisconnect!: () => void;
  let disconnectStarted!: () => void;

  const regA = host.registerSource({
    id: "sibling-a",
    label: "Sibling A",
    credentialBindingKey: "shared-dir:/tmp/a",
    methods: [{ id: "save", label: "Save" }],
    async status() {
      return sharedAccount
        ? { status: "connected", accountLabel: sharedAccount }
        : { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(_method, flow) {
      await flow.commit(async () => {
        saveStarted();
        await new Promise<void>((resolve) => {
          releaseSave = resolve;
        });
        sharedAccount = "SharedUser";
      });
    },
    async disconnect() {
      disconnectStarted();
      await new Promise<void>((resolve) => {
        releaseDisconnect = resolve;
      });
      sharedAccount = undefined;
    },
  });
  const regB = host.registerSource({
    id: "sibling-b",
    label: "Sibling B",
    credentialBindingKey: "shared-dir:/tmp/a",
    methods: [{ id: "save", label: "Save" }],
    async status() {
      return sharedAccount
        ? { status: "connected", accountLabel: sharedAccount }
        : { status: "sign_in_required", reason: "missing" };
    },
    async authenticate() {},
    async disconnect() {
      sharedAccount = undefined;
    },
  });
  const regIndependent = host.registerSource({
    id: "independent",
    label: "Independent",
    methods: [{ id: "save", label: "Save" }],
    async status() {
      return { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(_m, flow) {
      await flow.commit(async () => {});
    },
    async disconnect() {},
  });

  try {
    await expect
      .poll(() => host.list().every((s) => s.status.status === "sign_in_required"), {
        timeout: 10_000,
      })
      .toBe(true);
    const notified: string[] = [];
    host.subscribe((sourceId) => {
      notified.push(sourceId);
    });

    const savePromise = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const attemptA = host.start({ owner: "owner-a", sourceId: "sibling-a", methodId: "save" });
    await savePromise;

    // Sibling B cannot start or disconnect while A is saving, even for same owner; independent source can.
    expect(() => host.start({ owner: "owner-a", sourceId: "sibling-b", methodId: "save" })).toThrow(
      /finishing|busy/,
    );
    await expect(
      host.disconnect({ owner: "owner-a", sourceId: "sibling-b", revoke: false }),
    ).rejects.toThrow(/finishing|busy/);
    const indAttempt = host.start({ owner: "owner-a", sourceId: "independent", methodId: "save" });
    await expect
      .poll(() => host.get({ owner: "owner-a", id: indAttempt.id }).state, { timeout: 10_000 })
      .toBe("succeeded");

    notified.length = 0;
    releaseSave();
    await expect
      .poll(() => host.get({ owner: "owner-a", id: attemptA.id }).state, { timeout: 10_000 })
      .toBe("succeeded");
    await expect
      .poll(() => host.list().find((s) => s.id === "sibling-b")?.status, { timeout: 10_000 })
      .toEqual({
        status: "connected",
        accountLabel: "SharedUser",
      });
    expect(notified).toContain("sibling-a");
    expect(notified).toContain("sibling-b");

    // Explicit changed() on B also notifies and refreshes A.
    notified.length = 0;
    sharedAccount = "UpdatedUser";
    regB.changed();
    await expect
      .poll(() => host.list().find((s) => s.id === "sibling-a")?.status, { timeout: 10_000 })
      .toEqual({
        status: "connected",
        accountLabel: "UpdatedUser",
      });
    expect(notified).toContain("sibling-a");
    expect(notified).toContain("sibling-b");

    // Disconnect on A locks sibling B until disconnect finishes.
    const disconnectPromise = new Promise<void>((resolve) => {
      disconnectStarted = resolve;
    });
    const disconnecting = host.disconnect({
      owner: "owner-a",
      sourceId: "sibling-a",
      revoke: false,
    });
    await disconnectPromise;
    expect(() => host.start({ owner: "owner-a", sourceId: "sibling-b", methodId: "save" })).toThrow(
      /busy/,
    );
    await expect(
      host.disconnect({ owner: "owner-a", sourceId: "sibling-b", revoke: false }),
    ).rejects.toThrow(/busy/);
    releaseDisconnect();
    await disconnecting;
    await expect
      .poll(() => host.list().find((s) => s.id === "sibling-b")?.status, { timeout: 10_000 })
      .toEqual({
        status: "sign_in_required",
        reason: "missing",
      });
    regA.unregister();
    regB.unregister();
    regIndependent.unregister();
  } finally {
    host.close();
  }
});

test("retired source completing an admitted save still refreshes and notifies active siblings", async () => {
  const host = new AuthenticationService({ now: Date.now });
  let sharedAccount: string | undefined;
  let saveStarted!: () => void;
  let releaseSave!: () => void;
  const saveGate = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });

  const regA = host.registerSource({
    id: "retiring-a",
    label: "Retiring A",
    credentialBindingKey: "shared:retiring",
    methods: [{ id: "save", label: "Save" }],
    async status() {
      return sharedAccount
        ? { status: "connected", accountLabel: sharedAccount }
        : { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(_m, flow) {
      await flow.commit(async () => {
        saveStarted();
        await saveGate;
        sharedAccount = "RetiredSaveUser";
      });
    },
    async disconnect() {},
  });
  const regB = host.registerSource({
    id: "active-b",
    label: "Active B",
    credentialBindingKey: "shared:retiring",
    methods: [{ id: "save", label: "Save" }],
    async status() {
      return sharedAccount
        ? { status: "connected", accountLabel: sharedAccount }
        : { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(_m, flow) {
      await flow.commit(async () => {});
    },
    async disconnect() {},
  });

  try {
    await expect
      .poll(() => host.list().every((s) => s.status.status === "sign_in_required"), {
        timeout: 10_000,
      })
      .toBe(true);
    const notified: string[] = [];
    host.subscribe((sourceId) => {
      notified.push(sourceId);
    });

    const started = new Promise<void>((resolve) => {
      saveStarted = resolve;
    });
    const attemptA = host.start({ owner: "owner-a", sourceId: "retiring-a", methodId: "save" });
    await started;

    // Retire source A while its admitted commit is still in flight.
    regA.unregister();
    expect(host.list().map((s) => s.id)).toEqual(["active-b"]);
    expect(host.get({ owner: "owner-a", id: attemptA.id }).state).toBe("failed");

    notified.length = 0;
    releaseSave();
    await expect
      .poll(() => host.list().find((s) => s.id === "active-b")?.status, { timeout: 10_000 })
      .toEqual({
        status: "connected",
        accountLabel: "RetiredSaveUser",
      });
    expect(notified).toContain("active-b");

    regB.unregister();
  } finally {
    host.close();
  }
});

test("rejects mismatched credential/acquire pairs and empty credentialBindingKey", () => {
  const host = new AuthenticationService({ now: Date.now });
  try {
    expect(() =>
      host.registerSource({
        id: "cred-only",
        label: "Cred only",
        credential: { id: "demo.key", schema: z.object({ key: z.string() }) },
        methods: [{ id: "save", label: "Save" }],
        async status() {
          return { status: "sign_in_required", reason: "missing" };
        },
        async authenticate() {},
        async disconnect() {},
      } as unknown as Parameters<typeof host.registerSource>[0]),
    ).toThrow("Authentication source must define both credential and acquire, or neither");

    expect(() =>
      host.registerSource({
        id: "acquire-only",
        label: "Acquire only",
        methods: [{ id: "save", label: "Save" }],
        async status() {
          return { status: "sign_in_required", reason: "missing" };
        },
        async authenticate() {},
        async acquire() {
          return { status: "unavailable", message: "missing" };
        },
        async disconnect() {},
      } as unknown as Parameters<typeof host.registerSource>[0]),
    ).toThrow("Authentication source must define both credential and acquire, or neither");

    expect(() =>
      host.registerSource({
        id: "empty-binding",
        label: "Empty binding",
        credentialBindingKey: "",
        methods: [{ id: "save", label: "Save" }],
        async status() {
          return { status: "sign_in_required", reason: "missing" };
        },
        async authenticate() {},
        async disconnect() {},
      }),
    ).toThrow("Authentication source credentialBindingKey must not be empty");
  } finally {
    host.close();
  }
});

test("credentialBindingKey covers retired disconnects, revoke locks, acquire forceRefresh, mixed siblings, and publish aborts", async () => {
  const host = new AuthenticationService({ now: Date.now });
  let sharedAccount: string | undefined = "InitialUser";
  let disconnectStarted!: () => void;
  let releaseDisconnect!: () => void;
  const disconnectGate = new Promise<void>((resolve) => {
    releaseDisconnect = resolve;
  });
  let revokeStarted!: () => void;
  let releaseRevoke!: () => void;
  const revokeGate = new Promise<void>((resolve) => {
    releaseRevoke = resolve;
  });

  const regA = host.registerSource({
    id: "inproc-retire-disconnect",
    label: "Inproc A",
    credentialBindingKey: "mixed:shared",
    methods: [{ id: "save", label: "Save" }],
    async status() {
      return sharedAccount
        ? { status: "connected", accountLabel: sharedAccount }
        : { status: "sign_in_required", reason: "missing" };
    },
    async authenticate() {},
    async disconnect() {
      disconnectStarted();
      await disconnectGate;
      sharedAccount = undefined;
    },
  });

  // Register a worker-style port source sharing the same credentialBindingKey.
  host.register({
    pluginId: "worker-plugin",
    credentialBindingKey: "mixed:shared",
    metadata: {
      id: "worker-b",
      label: "Worker B",
      credentialType: "demo.token.v1",
      methods: [{ id: "save", label: "Save" }],
      supportsRevoke: true,
    },
    port: {
      async call({ operation, input }) {
        if (operation === "status") {
          return sharedAccount
            ? { status: "connected", accountLabel: sharedAccount }
            : { status: "sign_in_required", reason: "missing" };
        }
        if (operation === "acquire") {
          const { forceRefresh } = z.object({ forceRefresh: z.boolean() }).parse(input);
          if (forceRefresh) {
            sharedAccount = undefined;
            return { status: "sign_in_required", reason: "rejected" };
          }
          return sharedAccount
            ? { status: "available", value: { token: "t" } }
            : { status: "sign_in_required", reason: "missing" };
        }
        if (operation === "revoke") {
          revokeStarted();
          await revokeGate;
          sharedAccount = undefined;
          return null;
        }
        return null;
      },
      cancel() {},
    },
  });

  // Separate binding source verifies publish rejection aborts flow.signal matching worker parity.
  let publishAborted = false;
  const regPublish = host.registerSource({
    id: "publish-abort",
    label: "Publish Abort",
    methods: [{ id: "run", label: "Run" }],
    async status() {
      return { status: "sign_in_required", reason: "missing" };
    },
    async authenticate(_m, flow) {
      flow.publish({
        message: "invalid",
        actions: [{ type: "open_url", url: "javascript:alert(1)", label: "Bad" }],
      });
      publishAborted = flow.signal.aborted;
    },
    async disconnect() {},
  });

  try {
    await expect
      .poll(
        () => host.list().every((s) => s.status.status === "connected" || s.id === "publish-abort"),
        { timeout: 10_000 },
      )
      .toBe(true);

    // 1. Mixed in-process + worker sibling: revoke on worker B serializes A until settled.
    const revokePending = new Promise<void>((resolve) => {
      revokeStarted = resolve;
    });
    const revoking = host.disconnect({ owner: "owner-b", sourceId: "worker-b", revoke: true });
    await revokePending;
    expect(() =>
      host.start({ owner: "owner-a", sourceId: "inproc-retire-disconnect", methodId: "save" }),
    ).toThrow(/busy/);
    releaseRevoke();
    await revoking;
    await expect
      .poll(() => host.list().find((s) => s.id === "inproc-retire-disconnect")?.status, {
        timeout: 10_000,
      })
      .toEqual({ status: "sign_in_required", reason: "missing" });

    // Restore account and verify acquire({ forceRefresh: true }) refreshes in-process sibling A.
    sharedAccount = "RenewedUser";
    host.changed("worker-b");
    await expect
      .poll(() => host.list().find((s) => s.id === "inproc-retire-disconnect")?.status, {
        timeout: 10_000,
      })
      .toEqual({ status: "connected", accountLabel: "RenewedUser" });

    const notified: string[] = [];
    host.subscribe((sourceId) => notified.push(sourceId));
    const acquired = await host.acquire({
      pluginId: "consumer",
      request: { sourceId: "worker-b", credentialType: "demo.token.v1", forceRefresh: true },
      signal: AbortSignal.timeout(5_000),
    });
    expect(acquired).toEqual({ status: "sign_in_required", reason: "rejected" });
    await expect
      .poll(() => host.list().find((s) => s.id === "inproc-retire-disconnect")?.status, {
        timeout: 10_000,
      })
      .toEqual({ status: "sign_in_required", reason: "missing" });
    expect(notified).toContain("inproc-retire-disconnect");

    // 2. Retired source A completing disconnect still refreshes surviving worker B.
    sharedAccount = "BeforeRetiredDisconnect";
    host.changed("worker-b");
    await expect
      .poll(() => host.list().find((s) => s.id === "worker-b")?.status, { timeout: 10_000 })
      .toEqual({ status: "connected", accountLabel: "BeforeRetiredDisconnect" });

    notified.length = 0;
    const discStarted = new Promise<void>((resolve) => {
      disconnectStarted = resolve;
    });
    const disconnecting = host.disconnect({
      owner: "owner-a",
      sourceId: "inproc-retire-disconnect",
      revoke: false,
    });
    await discStarted;
    regA.unregister();
    releaseDisconnect();
    await disconnecting;
    await expect
      .poll(() => host.list().find((s) => s.id === "worker-b")?.status, { timeout: 10_000 })
      .toEqual({ status: "sign_in_required", reason: "missing" });
    expect(notified).toContain("worker-b");

    // 3. Invalid host publish aborts controller in registerSource without throwing out of flow.publish.
    const pubAttempt = host.start({ owner: "owner-p", sourceId: "publish-abort", methodId: "run" });
    await expect
      .poll(() => host.get({ owner: "owner-p", id: pubAttempt.id }).state, { timeout: 10_000 })
      .toBe("failed");
    expect(publishAborted).toBe(true);
    regPublish.unregister();
  } finally {
    host.close();
  }
});

test("a plugin step with an action the host does not define is rejected", () => {
  const host = new AuthenticationService();
  host.register({
    metadata,
    port: {
      call: async ({ operation }) => (operation === "status" ? missing : new Promise(() => {})),
      cancel() {},
    },
    pluginId: "plugin",
  });
  const attempt = host.start({ owner: "owner", sourceId: metadata.id, methodId: "key" });
  for (const actions of [
    [{ type: "future_action", foo: 1 }],
    [{ type: "open_url", url: "vscode://login", label: "Sign in" }],
    Array(9).fill({ type: "show_code", code: "ABCD", instruction: "Enter" }),
  ]) {
    expect(() =>
      host.publish({ pluginId: "plugin", id: attempt.id, raw: { message: "Approve", actions } }),
    ).toThrow();
  }
  expect(host.get({ owner: "owner", id: attempt.id }).step).toBeUndefined();
  host.close();
});
