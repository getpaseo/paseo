import { expect, test } from "vitest";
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
      call: async (operation, input) => {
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
      call: async (operation, _input, signal) =>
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
      call: async (operation) => (operation === "status" ? missing : new Promise(() => {})),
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
  expect(JSON.stringify(host.get({ owner: "principal-a/client", id: attempt.id }))).not.toContain(
    "secret",
  );
  host.close();
});

test("expired attempt rejects late input even before its scheduled timer runs", async () => {
  let now = Date.parse("2026-10-08T00:00:00Z");
  const host = new AuthenticationService({ now: () => now });
  host.register({
    metadata,
    port: {
      call: async (operation) => (operation === "status" ? missing : new Promise(() => {})),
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
      call: async (operation) =>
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
  await expect.poll(() => host.get({ owner: "owner", id: attempt.id }).state).toBe("failed");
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
  expect(JSON.stringify(host.list())).not.toContain("CHALLENGE_SECRET");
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

test("published expiry clears connected status without idle acquisition", async () => {
  const host = new AuthenticationService();
  let acquisitions = 0;
  const expiresAt = new Date(Date.now() + 100).toISOString();
  host.register({
    metadata,
    port: {
      call: async (operation) => {
        if (operation === "acquire") acquisitions++;
        return { status: "connected", expiresAt };
      },
      cancel() {},
    },
    pluginId: "plugin",
  });
  await Promise.resolve();
  expect(host.list()[0]?.status).toEqual({ status: "connected", expiresAt });
  await expect
    .poll(() => host.list()[0]?.status)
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
      .poll(() => host.list()[0]?.status)
      .toEqual({ status: "connected", accountLabel: "Second" });
  } finally {
    host.close();
  }
});

test("unloading an inline worker keeps an admitted writer excluded until its save settles", async () => {
  const { z } = await import("zod");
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
      .poll(() => {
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
      })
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
      call: async (operation) =>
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
    await expect.poll(() => host.list()[0]?.status).toEqual(sameStatus);
    const attempt = host.start({ owner: "owner", sourceId: "fixture", methodId: "key" });
    host.admitCommit({ pluginId: "plugin", id: attempt.id });
    await expect.poll(() => host.get({ owner: "owner", id: attempt.id }).state).toBe("failed");
    await Promise.resolve();

    const notifications: string[] = [];
    host.subscribe((sourceId) => {
      notifications.push(sourceId);
    });
    host.saved({ pluginId: "plugin", id: attempt.id });
    resolveFlow();
    await expect.poll(() => notifications).toEqual(["fixture"]);
  } finally {
    host.close();
  }
});
