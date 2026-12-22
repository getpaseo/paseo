import { createTempDir } from "../../test-utils/temp-dir.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import { expect, test } from "vitest";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import pino from "pino";
import { WebSocket } from "ws";
import { createPaseoApi } from "@getpaseo/client";
import type { AuthAttempt, ProviderSnapshotEntry } from "@getpaseo/protocol/messages";
import { DaemonClient } from "../test-utils/daemon-client.js";
import {
  DaemonClient as TransportClient,
  type WebSocketLike,
} from "@getpaseo/client/internal/daemon-client";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const sourcePath = fileURLToPath(new URL("./test-fixtures/authentication-source", import.meta.url));
const secondPath = fileURLToPath(
  new URL("./test-fixtures/authentication-consumer", import.meta.url),
);
const consumerPath = fileURLToPath(
  new URL("../../../../../plugin-examples/authentication-consumer", import.meta.url),
);
const logPath = "/tmp/plugin-authentication-e2e-daemon.log";

test("separate workers share credentials; remote clients own challenges and reconnect safely", async () => {
  const destination = pino.destination({ dest: logPath, sync: true, append: false });
  const daemon = await createTestPaseoDaemon({
    pluginsEnabled: true,
    logger: pino({ level: "trace" }, destination),
  });
  const config = { url: `ws://127.0.0.1:${daemon.port}/ws`, appVersion: "0.11.1" };
  const sockets: WebSocket[] = [];
  const client = new TransportClient({
    ...config,
    clientId: "auth-owner",
    webSocketFactory: (url, options) => {
      const socket = new WebSocket(url, options?.protocols, { headers: options?.headers });
      sockets.push(socket);
      return socket as unknown as WebSocketLike;
    },
  });
  const other = new DaemonClient({ ...config, clientId: "other-owner" });
  let resumed: DaemonClient | undefined;
  const observations: { release(): Promise<void> }[] = [];
  const control = (operation: string) =>
    client.invokePluginRpc("authentication-fixture", "control", { operation });
  const consume = (forceRefresh = false) =>
    client.invokePluginRpc("authentication-consumer", "authentication.summary", { forceRefresh });
  const second = (input: object = {}) =>
    client.invokePluginRpc("second-consumer", "consume", input);
  async function observe(current: TransportClient, id: string) {
    const subscription = current.authentication.observeAttempt(id);
    observations.push(subscription);
    let snapshot: AuthAttempt = (await subscription.ready).attempt;
    subscription.subscribe({
      snapshot: (value) => {
        snapshot = value.attempt;
      },
      update: (message) => {
        if (message.type === "authentication.attempt.update") snapshot = message.payload.attempt;
      },
    });
    return {
      get: () => snapshot,
      subscription,
      wait: async (state: AuthAttempt["state"]) => {
        await expect.poll(() => snapshot.state, { timeout: 10_000 }).toBe(state);
        return snapshot;
      },
      prompt: async (label: string) => {
        await expect.poll(() => snapshot.prompt?.label, { timeout: 10_000 }).toBe(label);
        return snapshot.prompt!.id;
      },
    };
  }
  try {
    await client.connect();
    await other.connect();
    const api = createPaseoApi(client);
    expect("acquire" in api.authentication).toBe(false);
    await client.installDirectoryPlugin(sourcePath);
    await client.installDirectoryPlugin(consumerPath);
    await client.installDirectoryPlugin(secondPath);
    await expect
      .poll(async () => ((await second({ initialization: true })) as { status: string }).status, {
        timeout: 10_000,
      })
      .toBe("sign_in_required");
    await expect
      .poll(
        async () =>
          (await api.authentication.listSources()).sources.find(
            (source) => source.id === "synthetic-auth",
          )?.status.status,
        {
          timeout: 10_000,
        },
      )
      .toBe("sign_in_required");
    expect(await consume()).toMatchObject({ status: "sign_in_required" });
    const sourceObservation = api.authentication.observeSources();
    observations.push(sourceObservation);
    const sourceSnapshot = await sourceObservation.ready;
    expect(sourceSnapshot.sources.find((source) => source.id === "synthetic-auth")).toMatchObject({
      id: "synthetic-auth",
      status: { status: "sign_in_required", reason: "missing" },
    });
    expect(
      Object.keys(sourceSnapshot.sources.find((source) => source.id === "synthetic-auth")!).sort(),
    ).toEqual(["credentialType", "id", "label", "methods", "status", "supportsRevoke"]);
    const { attempt } = await api.authentication.start("synthetic-auth", "sequential");
    const flow = await observe(client, attempt.id);
    const namePrompt = await flow.prompt("Name");
    expect(flow.get().step?.actions).toHaveLength(2);
    expect((await api.authentication.start("synthetic-auth", "sequential")).attempt.id).toBe(
      attempt.id,
    );
    await expect(other.authentication.start("synthetic-auth", "sequential")).rejects.toThrow(
      "busy",
    );
    await expect(other.authentication.observeAttempt(attempt.id).ready).rejects.toThrow(
      "unavailable",
    );
    await expect(other.authentication.input(attempt.id, namePrompt, "attacker")).rejects.toThrow(
      "unavailable",
    );
    await expect(other.authentication.cancel(attempt.id)).rejects.toThrow("unavailable");
    await expect(other.authentication.disconnect("synthetic-auth")).rejects.toThrow("busy");
    await api.authentication.input(attempt.id, namePrompt, "Ada");
    const keyPrompt = await flow.prompt("Key");
    await expect(api.authentication.input(attempt.id, namePrompt, "STALE_SECRET")).rejects.toThrow(
      "stale",
    );
    const oldSubscriptionId = flow.subscription.subscriptionId;
    sockets[sockets.length - 1]!.terminate();
    await expect
      .poll(() => flow.subscription.subscriptionId, { timeout: 10_000 })
      .not.toBe(oldSubscriptionId);
    await expect
      .poll(
        () =>
          flow.subscription.subscriptionId !== null &&
          flow.subscription.subscriptionId !== oldSubscriptionId,
        { timeout: 10_000 },
      )
      .toBe(true);
    expect(flow.get().prompt?.id).toBe(keyPrompt);
    // A fresh client with the same principal/client identity also resumes the attempt.
    resumed = new DaemonClient({ ...config, clientId: "auth-owner" });
    await resumed.connect();
    const resumedFlow = await observe(resumed, attempt.id);
    expect(resumedFlow.get().prompt?.id).toBe(keyPrompt);
    await resumed.authentication.input(attempt.id, keyPrompt, "RAW_CREDENTIAL_SECRET");
    await resumedFlow.wait("succeeded");
    const succeededAttempt = resumedFlow.get();
    expect(succeededAttempt.state).toBe("succeeded");
    expect(succeededAttempt.step).toBeUndefined();
    expect(succeededAttempt.prompt).toBeUndefined();
    expect(succeededAttempt.error).toBeUndefined();
    expect(Object.keys(succeededAttempt).sort()).toEqual([
      "deadline",
      "id",
      "methodId",
      "sourceId",
      "state",
    ]);
    expect(await consume()).toMatchObject({ status: "available", greeting: "Hello, Ada" });
    expect(await second({ retain: true })).toMatchObject({ status: "available", name: "Ada" });
    await expect(second({ mismatch: "id" })).rejects.toThrow();
    await expect(second({ mismatch: "schema" })).rejects.toThrow("Credential schema mismatch");
    const before = (await second()) as { changes: number };
    await control("change");
    await expect
      .poll(async () => ((await second()) as { changes: number }).changes, { timeout: 10_000 })
      .toBeGreaterThan(before.changes);
    expect(await consume()).toMatchObject({ greeting: "Hello, Changed" });
    const providers = await client.getProvidersSnapshot();
    expect(
      providers.entries.find((entry) => entry.provider === "synthetic-auth-example")
        ?.authentication,
    ).toEqual({ sourceId: "synthetic-auth", credentialType: "synthetic.example-key.v1" });
    await control("network");
    expect(await second()).toMatchObject({ status: "error" });
    await control("normal");
    expect(await second()).toMatchObject({ status: "available" });
    expect(await second({ forceRefresh: true })).toMatchObject({ status: "sign_in_required" });
    await control("expire");
    await expect
      .poll(
        async () =>
          (await api.authentication.listSources()).sources.find(
            (source) => source.id === "synthetic-auth",
          )?.status,
        {
          timeout: 10_000,
        },
      )
      .toEqual({ status: "sign_in_required", reason: "expired" });
    expect(await second()).toMatchObject({ status: "sign_in_required" });
    await control("renewable");
    const renew = await Promise.all([second(), consume()]);
    expect(renew[0]).toMatchObject({ status: "available" });
    expect(renew[1]).toMatchObject({ status: "available" });
    expect(await control("normal")).toMatchObject({ renewals: 1, renewalJoined: 2 });
    await control("revoke-fail");
    await expect(api.authentication.revoke("synthetic-auth")).rejects.toThrow(
      "local login retained",
    );
    expect(await second()).toMatchObject({ status: "available" });
    await control("revoke-ok");
    await api.authentication.revoke("synthetic-auth");
    await api.authentication.disconnect("synthetic-auth");
    expect(await second()).toMatchObject({ status: "sign_in_required" });
    expect(await second({ snapshot: true })).toMatchObject({ status: "available", name: "Ada" });
    const expired = await api.authentication.start("synthetic-auth", "expired");
    const expiredFlow = await observe(client, expired.attempt.id);
    await expiredFlow.wait("expired");
    const staged = await api.authentication.start("synthetic-auth", "staged");
    const stagedFlow = await observe(client, staged.attempt.id);
    await api.authentication.input(staged.attempt.id, await stagedFlow.prompt("Name"), "Staged");
    await api.authentication.input(
      staged.attempt.id,
      await stagedFlow.prompt("Key"),
      "STAGED_SECRET",
    );
    await expect.poll(() => stagedFlow.get().step?.message, { timeout: 10_000 }).toBe("Staged");
    expect((await api.authentication.cancel(staged.attempt.id)).outcome).toBe("cancelled");
    await control("release");
    expect(await control("inspect")).toMatchObject({ saved: 1 });
    const cancelled = await api.authentication.start("synthetic-auth", "sequential");
    const cancelFlow = await observe(client, cancelled.attempt.id);
    await cancelFlow.prompt("Name");
    expect((await api.authentication.cancel(cancelled.attempt.id)).outcome).toBe("cancelled");
    await cancelFlow.wait("cancelled");
    expect((await api.authentication.cancel(cancelled.attempt.id)).outcome).toBe("terminal");
    expect(await control("normal")).toMatchObject({ saved: 1 });
    const late = await api.authentication.start("synthetic-auth", "late");
    const lateFlow = await observe(client, late.attempt.id);
    await api.authentication.input(late.attempt.id, await lateFlow.prompt("Name"), "Late");
    await api.authentication.input(late.attempt.id, await lateFlow.prompt("Key"), "LATE_SECRET");
    await lateFlow.wait("finishing");
    expect((await api.authentication.cancel(late.attempt.id)).outcome).toBe("too_late");
    await control("release");
    await lateFlow.wait("succeeded");
    const policy = await api.authentication.start("synthetic-auth", "safe-policy");
    const policyFlow = await observe(client, policy.attempt.id);
    await policyFlow.wait("failed");
    expect(policyFlow.get().error).toBe("Team policy forbids API keys.");
    expect(await second()).toMatchObject({ name: "Late" });
    const rawError = await api.authentication.start("synthetic-auth", "raw-error");
    const rawFlow = await observe(client, rawError.attempt.id);
    await rawFlow.wait("failed");
    const failedRawAttempt = rawFlow.get();
    expect(failedRawAttempt.error).toBe("Authentication failed; check source status and retry");
    expect(failedRawAttempt.step).toBeUndefined();
    expect(failedRawAttempt.prompt).toBeUndefined();
    expect(Object.keys(failedRawAttempt).sort()).toEqual([
      "deadline",
      "error",
      "id",
      "methodId",
      "sourceId",
      "state",
    ]);
    const failed = await api.authentication.start("synthetic-auth", "failed-save");
    const failFlow = await observe(client, failed.attempt.id);
    await api.authentication.input(failed.attempt.id, await failFlow.prompt("Name"), "Failed");
    await api.authentication.input(
      failed.attempt.id,
      await failFlow.prompt("Key"),
      "FAILED_SECRET",
    );
    await failFlow.wait("failed");
    expect(await second()).toMatchObject({ name: "Late" });
    const automatic = await api.authentication.start("synthetic-auth", "automatic");
    const autoFlow = await observe(client, automatic.attempt.id);
    await api.authentication.input(
      automatic.attempt.id,
      await autoFlow.prompt("Key"),
      "AUTO_SECRET",
    );
    await autoFlow.wait("succeeded");
    const unloading = await api.authentication.start("synthetic-auth", "sequential");
    const unloadFlow = await observe(client, unloading.attempt.id);
    await unloadFlow.prompt("Name");
    await client.disablePlugin("authentication-fixture");
    await unloadFlow.wait("failed");
    expect(await second()).toMatchObject({ status: "unavailable" });
    const socket = new WebSocket(config.url);
    const messages: string[] = [];
    socket.on("message", (data) => messages.push(data.toString()));
    await new Promise<void>((resolve) => socket.once("open", resolve));
    socket.send(
      JSON.stringify({
        type: "hello",
        clientType: "browser",
        clientId: "raw-acquire",
        protocolVersion: 1,
        appVersion: "0.11.1",
        capabilities: { owned_subscriptions: true },
      }),
    );
    await expect
      .poll(() => messages.some((message) => message.includes("server_info")), { timeout: 10_000 })
      .toBe(true);
    socket.send(
      JSON.stringify({
        type: "session",
        message: {
          type: "authentication.acquire.request",
          requestId: "forbidden",
          sourceId: "synthetic-auth",
        },
      }),
    );
    await expect
      .poll(
        () =>
          messages.some(
            (message) => message.includes("unknown_schema") || message.includes("invalid_message"),
          ),
        { timeout: 10_000 },
      )
      .toBe(true);
    socket.send(
      JSON.stringify({
        type: "session",
        message: {
          type: "authentication.input.request",
          requestId: "malformed-input",
          attemptId: attempt.id,
          promptId: "wrong",
          value: { secret: "SECRET_INVALID_INPUT" },
        },
      }),
    );
    await expect
      .poll(() => messages.some((message) => message.includes("malformed-input")), {
        timeout: 10_000,
      })
      .toBe(true);
    socket.close();
    await api.dispose();
  } finally {
    await Promise.all(observations.map((subscription) => subscription.release()));
    await resumed?.close();
    await other.close();
    await client.close();
    await daemon.close();
    destination.flushSync();
    destination.end();
  }
  const logs = await readFile(logPath, "utf8");
  for (const secret of [
    "RAW_CREDENTIAL_SECRET",
    "SECRET_CHALLENGE",
    "SECRET_CODE",
    "STALE_SECRET",
    "SECRET_SAVE_ERROR",
    "SECRET_REVOKE_ERROR",
    "SECRET_NETWORK_ERROR",
    "SECRET_RAW_AUTHENTICATION_ERROR",
    "SECRET_INVALID_INPUT",
    "STAGED_SECRET",
  ])
    expect(logs).not.toContain(secret);
  expect(logs).toContain('"pluginId":"authentication-consumer","sourceId":"synthetic-auth"');
  expect(logs).toContain('"pluginId":"second-consumer","sourceId":"synthetic-auth"');
}, 90_000);

test("checked-in synthetic source and independent consumer examples run without a vendor", async () => {
  const daemon = await createTestPaseoDaemon({ pluginsEnabled: true });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.11.1",
  });
  let subscription: ReturnType<typeof client.authentication.observeAttempt> | undefined;
  try {
    await client.connect();
    await client.installDirectoryPlugin(
      fileURLToPath(
        new URL("../../../../../plugin-examples/authentication-source", import.meta.url),
      ),
    );
    await client.installDirectoryPlugin(consumerPath);
    await expect(client.authentication.revoke("synthetic-auth")).rejects.toThrow(
      "Revocation is unavailable",
    );
    const { attempt } = await client.authentication.start("synthetic-auth", "demonstrate");
    subscription = client.authentication.observeAttempt(attempt.id);
    let snapshot = (await subscription.ready).attempt;
    subscription.subscribe({
      snapshot: (value) => {
        snapshot = value.attempt;
      },
      update: (message) => {
        if (message.type === "authentication.attempt.update") snapshot = message.payload.attempt;
      },
    });
    await expect.poll(() => snapshot.prompt?.label, { timeout: 10_000 }).toBe("Display name");
    await client.authentication.input(attempt.id, snapshot.prompt!.id, "Demo");
    await expect.poll(() => snapshot.prompt?.label, { timeout: 10_000 }).toBe("Synthetic secret");
    await client.authentication.input(attempt.id, snapshot.prompt!.id, "synthetic-only");
    await expect.poll(() => snapshot.state, { timeout: 10_000 }).toBe("succeeded");
    expect(
      await client.invokePluginRpc("authentication-consumer", "authentication.summary", {}),
    ).toMatchObject({ status: "available", greeting: "Hello, Demo" });
  } finally {
    await subscription?.release();
    await client.close();
    await daemon.close();
  }
}, 60_000);

interface SavingRecoveryContext {
  client: DaemonClient;
  flow(method: string, name: string): Promise<() => AuthAttempt>;
  first(): AuthAttempt;
}
async function expectConsumerName(client: DaemonClient, name: string): Promise<void> {
  expect(await client.invokePluginRpc("second-consumer", "consume", {})).toMatchObject({ name });
}
async function releaseSaveAndWaitForOldAccount(client: DaemonClient): Promise<void> {
  await client.invokePluginRpc("authentication-fixture", "control", { operation: "release" });
  await expect
    .poll(
      async () =>
        ((await client.invokePluginRpc("second-consumer", "consume", {})) as { name?: string })
          .name,
      { timeout: 10_000 },
    )
    .toBe("Old");
}
const savingRecoveries = [
  {
    name: "new-login",
    rejectWhileFinishing: (client: DaemonClient) =>
      expect(client.authentication.start("synthetic-auth", "sequential")).rejects.toThrow(
        "finishing",
      ),
    recover: async ({ client, flow, first }: SavingRecoveryContext) => {
      await releaseSaveAndWaitForOldAccount(client);
      const second = await flow("sequential", "New");
      await expect.poll(() => second().state, { timeout: 10_000 }).toBe("succeeded");
      await expectConsumerName(client, "New");
      expect(first().state).toBe("failed");
    },
  },
  {
    name: "disconnect",
    rejectWhileFinishing: (client: DaemonClient) =>
      expect(client.authentication.disconnect("synthetic-auth")).rejects.toThrow("finishing"),
    recover: async ({ client, first }: SavingRecoveryContext) => {
      await releaseSaveAndWaitForOldAccount(client);
      await client.authentication.disconnect("synthetic-auth");
      expect(await client.invokePluginRpc("second-consumer", "consume", {})).toMatchObject({
        status: "sign_in_required",
      });
      expect(first().state).toBe("failed");
    },
  },
  {
    name: "reload",
    rejectWhileFinishing: (client: DaemonClient) =>
      expect(client.authentication.disconnect("synthetic-auth")).rejects.toThrow("finishing"),
    recover: async ({ client, flow }: SavingRecoveryContext) => {
      await client.disablePlugin("authentication-fixture");
      await client.enablePlugin("authentication-fixture");
      const replacement = await flow("sequential", "Replacement");
      await expect.poll(() => replacement().state, { timeout: 10_000 }).toBe("succeeded");
      await expectConsumerName(client, "Replacement");
    },
  },
];

test.each(savingRecoveries)(
  "timed-out admitted save keeps writer ownership through $name recovery",
  async ({ rejectWhileFinishing, recover }) => {
    const daemon = await createTestPaseoDaemon({
      pluginsEnabled: true,
      authenticationOptions: { finalizationMs: 80, retentionMs: 1 },
    });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.11.1",
    });
    const observations: { release(): Promise<void> }[] = [];
    async function flow(method: string, name: string) {
      const { attempt } = await client.authentication.start("synthetic-auth", method);
      const subscription = client.authentication.observeAttempt(attempt.id);
      observations.push(subscription);
      let snapshot = (await subscription.ready).attempt;
      subscription.subscribe({
        snapshot: (value) => {
          snapshot = value.attempt;
        },
        update: (message) => {
          if (message.type === "authentication.attempt.update") snapshot = message.payload.attempt;
        },
      });
      await expect.poll(() => snapshot.prompt?.label, { timeout: 10_000 }).toBe("Name");
      await client.authentication.input(attempt.id, snapshot.prompt!.id, name);
      await expect.poll(() => snapshot.prompt?.label, { timeout: 10_000 }).toBe("Key");
      await client.authentication.input(attempt.id, snapshot.prompt!.id, "synthetic-secret");
      return () => snapshot;
    }
    try {
      await client.connect();
      await client.installDirectoryPlugin(sourcePath);
      await client.installDirectoryPlugin(secondPath);
      const first = await flow("late", "Old");
      await expect.poll(() => first().state, { timeout: 10_000 }).toBe("failed");
      expect(first().error).toContain("result unknown");
      await rejectWhileFinishing(client);
      await expect(client.authentication.revoke("synthetic-auth")).rejects.toThrow("finishing");
      expect((await client.authentication.cancel(first().id)).outcome).toBe("too_late");
      await recover({ client, flow, first });
    } finally {
      await Promise.all(observations.map((item) => item.release()));
      await client.close();
      await daemon.close();
    }
  },
  30_000,
);

test.each(["reference", "compact", "full"])(
  "observing %s client sees source-linked provider catalogs without manual refresh",
  async (encoding) => {
    const daemon = await createTestPaseoDaemon({ pluginsEnabled: true });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.11.1",
      capabilities: {
        compact_provider_snapshots: encoding !== "full",
        provider_snapshot_references: encoding === "reference",
      },
    });
    let observation: ReturnType<typeof client.observeEvents> | undefined;
    let login: ReturnType<typeof client.authentication.observeAttempt> | undefined;
    try {
      await client.connect();
      await client.installDirectoryPlugin(sourcePath);
      await client.installDirectoryPlugin(secondPath);
      observation = client.observeEvents(["providers_snapshot_update"]);
      await observation.ready;
      let provider: ProviderSnapshotEntry | undefined;
      observation.subscribe({
        snapshot: () => {},
        update: (message) => {
          if (message.type === "providers_snapshot_update")
            provider = message.payload.entries.find(
              (entry) => entry.provider === "linked-auth-fixture",
            );
        },
      });
      // One initial read establishes the viewed target; everything thereafter is a push or SDK resolution.
      await client.getProvidersSnapshot();
      await expect
        .poll(() => ({ status: provider?.status, error: provider?.error }), { timeout: 10_000 })
        .toEqual({ status: "error", error: "Sign in to the synthetic source" });
      const { attempt } = await client.authentication.start("synthetic-auth", "sequential");
      login = client.authentication.observeAttempt(attempt.id);
      let snapshot = (await login.ready).attempt;
      login.subscribe({
        snapshot: (value) => {
          snapshot = value.attempt;
        },
        update: (message) => {
          if (message.type === "authentication.attempt.update") snapshot = message.payload.attempt;
        },
      });
      await expect.poll(() => snapshot.prompt?.label, { timeout: 10_000 }).toBe("Name");
      await client.authentication.input(attempt.id, snapshot.prompt!.id, "First-model");
      await expect.poll(() => snapshot.prompt?.label, { timeout: 10_000 }).toBe("Key");
      await client.authentication.input(attempt.id, snapshot.prompt!.id, "synthetic-secret");
      await expect.poll(() => snapshot.state, { timeout: 10_000 }).toBe("succeeded");
      await expect
        .poll(() => ({ status: provider?.status, model: provider?.models?.[0]?.id }), {
          timeout: 10_000,
        })
        .toEqual({ status: "ready", model: "First-model" });
      await client.invokePluginRpc("authentication-fixture", "control", { operation: "change" });
      await expect
        .poll(() => ({ status: provider?.status, model: provider?.models?.[0]?.id }), {
          timeout: 10_000,
        })
        .toEqual({ status: "ready", model: "Changed" });
      await client.authentication.disconnect("synthetic-auth");
      await expect
        .poll(() => ({ status: provider?.status, error: provider?.error }), { timeout: 10_000 })
        .toEqual({ status: "error", error: "Sign in to the synthetic source" });
      expect(provider?.models).toBeUndefined();
    } finally {
      await login?.release();
      await observation?.release();
      await client.close();
      await daemon.close();
    }
  },
  30_000,
);

test("login-only sources, isLocalClient, env_override, copy_command, and credentialBindingKey siblings work end-to-end", async () => {
  const daemon = await createTestPaseoDaemon({ pluginsEnabled: true });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.11.1",
    clientId: "phase1b-e2e-owner",
  });
  let providerSub: { release(): Promise<void> } | undefined;
  let sourceSub: { release(): Promise<void> } | undefined;
  let attemptSub: { release(): Promise<void> } | undefined;

  try {
    await client.connect();
    await client.installDirectoryPlugin(sourcePath);
    await client.installDirectoryPlugin(secondPath);

    // 1. Login-only source & sibling expose optional credentialType on source and linked providers.
    await expect
      .poll(async () => (await client.authentication.listSources()).sources.map((s) => s.id), {
        timeout: 10_000,
      })
      .toEqual(
        expect.arrayContaining(["synthetic-auth", "synthetic-login-only", "synthetic-sibling"]),
      );

    const listed = await client.authentication.listSources();
    const loginOnly = listed.sources.find((s) => s.id === "synthetic-login-only");
    expect(loginOnly?.credentialType).toBeUndefined();

    // acquire() on a login-only source cleanly returns unavailable across worker IPC.
    const acquireResult = (await client.invokePluginRpc("second-consumer", "consume", {
      sourceId: "synthetic-login-only",
    })) as { status: string };
    expect(acquireResult.status).toBe("unavailable");

    // Providers linked without credentialType start at initial catalog count 1.
    let primaryProvider: ProviderSnapshotEntry | undefined;
    let siblingProvider: ProviderSnapshotEntry | undefined;
    providerSub = client.observeEvents(["providers_snapshot_update"]);
    await providerSub.ready;
    providerSub.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "providers_snapshot_update") {
          primaryProvider =
            message.payload.entries.find(
              (entry) => entry.provider === "linked-login-only-fixture",
            ) ?? primaryProvider;
          siblingProvider =
            message.payload.entries.find((entry) => entry.provider === "linked-sibling-fixture") ??
            siblingProvider;
        }
      },
    });
    await client.getProvidersSnapshot();
    await expect
      .poll(
        () => ({
          primary: primaryProvider?.models?.[0]?.id,
          sibling: siblingProvider?.models?.[0]?.id,
        }),
        { timeout: 10_000 },
      )
      .toEqual({
        primary: "login-only-model-1",
        sibling: "sibling-model-1",
      });

    // 2. isLocalClient is derived true for loopback direct clients, and respects explicit false.
    const { attempt: localAttempt } = await client.authentication.start(
      "synthetic-login-only",
      "command",
    );
    attemptSub = client.authentication.observeAttempt(localAttempt.id);
    const localSnapshot = await attemptSub.ready;
    let current = localSnapshot.attempt;
    attemptSub.subscribe({
      snapshot: (v) => {
        current = v.attempt;
      },
      update: (msg) => {
        if (msg.type === "authentication.attempt.update") current = msg.payload.attempt;
      },
    });
    await expect.poll(() => current.prompt?.label, { timeout: 10_000 }).toBe("Account label");
    expect(current.step?.actions).toEqual(
      expect.arrayContaining([
        {
          type: "copy_command",
          command: "paseo auth login synthetic-login-only --method command",
          label: "Copy CLI command",
        },
        expect.objectContaining({ type: "show_code", code: "LOCAL-CLIENT" }),
      ]),
    );
    await client.authentication.cancel(localAttempt.id);
    await expect.poll(() => current.state, { timeout: 10_000 }).toBe("cancelled");
    await attemptSub.release();
    attemptSub = undefined;

    const { attempt: headlessAttempt } = await client.authentication.start(
      "synthetic-login-only",
      "command",
      { isLocalClient: false },
    );
    attemptSub = client.authentication.observeAttempt(headlessAttempt.id);
    const headlessReady = await attemptSub.ready;
    current = headlessReady.attempt;
    attemptSub.subscribe({
      snapshot: (v) => {
        current = v.attempt;
      },
      update: (msg) => {
        if (msg.type === "authentication.attempt.update") current = msg.payload.attempt;
      },
    });
    await expect.poll(() => current.prompt?.label, { timeout: 10_000 }).toBe("Account label");
    expect(current.step?.actions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "show_code", code: "REMOTE-CLIENT" }),
      ]),
    );
    expect(current.step?.actions.some((action) => action.type === "open_url")).toBe(false);
    await client.authentication.cancel(headlessAttempt.id);
    await expect.poll(() => current.state, { timeout: 10_000 }).toBe("cancelled");
    await attemptSub.release();
    attemptSub = undefined;

    // 3. credentialBindingKey serializes sibling flows and invalidates sibling source + linked providers together.
    const { attempt: stagedAttempt } = await client.authentication.start(
      "synthetic-login-only",
      "staged",
    );
    attemptSub = client.authentication.observeAttempt(stagedAttempt.id);
    current = (await attemptSub.ready).attempt;
    attemptSub.subscribe({
      snapshot: (v) => {
        current = v.attempt;
      },
      update: (msg) => {
        if (msg.type === "authentication.attempt.update") current = msg.payload.attempt;
      },
    });
    await expect.poll(() => current.prompt?.label, { timeout: 10_000 }).toBe("Account label");

    // Sibling start & disconnect must reject while shared credentialBindingKey is locked.
    await expect(client.authentication.start("synthetic-sibling", "command")).rejects.toThrow();
    await expect(client.authentication.disconnect("synthetic-sibling")).rejects.toThrow();

    await client.authentication.input(stagedAttempt.id, current.prompt!.id, "Shared Alice");
    await expect
      .poll(() => current.step?.message, { timeout: 10_000 })
      .toBe("Waiting for sibling lock release");
    const beforePrimaryModel = primaryProvider?.models?.[0]?.id;
    const beforeSiblingModel = siblingProvider?.models?.[0]?.id;
    await client.invokePluginRpc("authentication-fixture", "control", { operation: "release" });
    await expect.poll(() => current.state, { timeout: 10_000 }).toBe("succeeded");

    // Both sibling sources report the shared login AND both sibling linked providers refreshed their catalogs.
    await expect
      .poll(
        async () => {
          const res = await client.authentication.listSources();
          return {
            primary: res.sources.find((s) => s.id === "synthetic-login-only")?.status,
            sibling: res.sources.find((s) => s.id === "synthetic-sibling")?.status,
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({
        primary: { status: "connected", via: "login", accountLabel: "Shared Alice" },
        sibling: { status: "connected", via: "login", accountLabel: "Shared Alice" },
      });

    await expect
      .poll(
        () => ({
          primaryChanged:
            typeof primaryProvider?.models?.[0]?.id === "string" &&
            primaryProvider.models[0].id !== beforePrimaryModel,
          siblingChanged:
            typeof siblingProvider?.models?.[0]?.id === "string" &&
            siblingProvider.models[0].id !== beforeSiblingModel,
        }),
        { timeout: 10_000 },
      )
      .toEqual({
        primaryChanged: true,
        siblingChanged: true,
      });

    // 4. env_override surfaces via & envKey cleanly through source list and updates.
    sourceSub = client.authentication.observeSources();
    await sourceSub.ready;
    await client.invokePluginRpc("authentication-fixture", "control", {
      operation: "env-override",
    });
    await expect
      .poll(
        async () => {
          const res = await client.authentication.listSources();
          return res.sources.find((s) => s.id === "synthetic-login-only")?.status;
        },
        { timeout: 10_000 },
      )
      .toEqual({
        status: "connected",
        via: "env_override",
        envKey: "SYNTHETIC_DEMO_KEY",
      });
  } finally {
    await attemptSub?.release();
    await sourceSub?.release();
    await providerSub?.release();
    await client.close();
    await daemon.close();
  }
}, 45_000);

test("the bundled ACP provider signs in through its configured launch", async () => {
  const home = await createTempDir("acp-login-");
  const fake = fileURLToPath(new URL("../../test-utils/fake-provider-login.cjs", import.meta.url));
  const daemon = await createTestPaseoDaemon({
    pluginsEnabled: true,
    builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
    providerOverrides: {
      antigravity: {
        command: [process.execPath, fake, "acp"],
        env: { LOGIN_TEST_DIR: home, HOME: home },
      },
    },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.11.1",
    clientId: "acp-login",
  });
  try {
    await client.connect();
    const sourceId = "provider:antigravity";
    const providers = await client.getProvidersSnapshot({ cwd: daemon.workDir });
    expect(
      providers.entries.find((entry) => entry.provider === "antigravity")?.authentication,
    ).toEqual({ sourceId });
    const { attempt } = await client.authentication.start(sourceId, "login");
    const subscription = client.authentication.observeAttempt(attempt.id);
    try {
      let current = (await subscription.ready).attempt;
      subscription.subscribe({
        snapshot: (value) => {
          current = value.attempt;
        },
        update: (msg) => {
          if (msg.type === "authentication.attempt.update") current = msg.payload.attempt;
        },
      });
      await expect.poll(() => current.prompt?.secret, { timeout: 10_000 }).toBe(true);
      await client.authentication.input(attempt.id, current.prompt!.id, "example-code");
      await expect.poll(() => current.state, { timeout: 10_000 }).toBe("succeeded");
      await expect(client.authentication.disconnect(sourceId)).rejects.toThrow(
        "Sign out in Antigravity",
      );
    } finally {
      await subscription.release();
    }
  } finally {
    await client.close();
    await daemon.close();
  }
}, 30000);
