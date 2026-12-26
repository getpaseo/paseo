import { expect, test } from "vitest";
import type { AuthAttempt, AuthSource } from "@getpaseo/protocol/authentication";
import { openAuthentication, type AuthenticationPorts } from "./model";
import { openRecoveryStore } from "./recovery";
import { releasable } from "@/test/releasable";

type Client = NonNullable<AuthenticationPorts["client"]>;
type AttemptObservation = ReturnType<Client["authentication"]["observeAttempt"]>;
type SourceObservation = ReturnType<Client["authentication"]["observeSources"]>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const source: AuthSource = {
  id: "source",
  label: "Account",
  credentialType: "key",
  methods: [{ id: "browser", label: "Browser" }],
  supportsRevoke: true,
  status: { status: "sign_in_required", reason: "missing" },
};
const waiting: AuthAttempt = {
  id: "attempt",
  sourceId: "source",
  methodId: "browser",
  state: "waiting",
  deadline: "2099-01-01T00:00:00.000Z",
  prompt: { id: "first", label: "Name", secret: false },
  step: { message: "Approve", actions: [] },
};
async function flush() {
  await new Promise<void>((resolve) => setImmediate(resolve));
}
function harness() {
  const attemptReady = deferred<Awaited<AttemptObservation["ready"]>>();
  let attemptObserver: Parameters<AttemptObservation["subscribe"]>[0] | undefined;
  let sourceObserver: Parameters<SourceObservation["subscribe"]>[0] | undefined;
  let connection: Parameters<Client["subscribeConnectionStatus"]>[0] | undefined;
  let stored: Awaited<ReturnType<AuthenticationPorts["attempts"]["read"]>> = null;
  const observed: string[] = [],
    submitted: string[] = [];
  let writeRevision = 0;
  let starts = 0,
    cancels = 0,
    released = 0;
  const client: Client = {
    subscribeConnectionStatus(listener) {
      connection = listener;
      listener({ status: "connected" });
      return () => {
        connection = undefined;
      };
    },
    authentication: {
      observeSources: () => ({
        subscriptionId: "sources",
        ready: Promise.resolve({
          requestId: "sources",
          subscriptionId: "sources",
          sources: [source],
        }),
        subscribe(listener) {
          sourceObserver = listener;
          return () => {
            sourceObserver = undefined;
          };
        },
        ...releasable(),
      }),
      observeAttempt: (id) => {
        observed.push(id);
        return {
          subscriptionId: "attempts",
          ready: attemptReady.promise,
          subscribe(listener) {
            attemptObserver = listener;
            return () => {
              attemptObserver = undefined;
            };
          },
          ...releasable(() => {
            released++;
          }),
        };
      },
      start: async () => {
        starts++;
        return { requestId: "start", attempt: waiting };
      },
      input: async (_id, prompt) => {
        submitted.push(prompt);
        return { requestId: "input", attempt: waiting };
      },
      cancel: async () => {
        cancels++;
        return {
          requestId: "cancel",
          attempt: { ...waiting, state: "cancelled", prompt: undefined },
          outcome: "cancelled",
        };
      },
      disconnect: async () => ({ requestId: "disconnect" }),
      revoke: async () => ({ requestId: "revoke" }),
    },
  };
  const ports: AuthenticationPorts = {
    client,
    attempts: {
      read: async () => stored,
      reserveWrite: () => {
        const revision = ++writeRevision;
        return async (receipt) => {
          if (revision === writeRevision) stored = receipt;
        };
      },
      retire: async (id) => {
        if (stored?.id === id) stored = null;
      },
    },
    confirmMutation: async () => true,
    openUrl: async () => {},
    copy: async () => true,
  };
  return {
    ports,
    client,
    observed,
    submitted,
    attemptReady,
    get stored() {
      return stored;
    },
    get starts() {
      return starts;
    },
    get cancels() {
      return cancels;
    },
    get released() {
      return released;
    },
    update(attempt: AuthAttempt) {
      attemptObserver?.snapshot({ requestId: "update", subscriptionId: "attempts", attempt });
    },
    attemptError(error: unknown) {
      attemptObserver?.error?.(error);
    },
    sources(items: AuthSource[]) {
      sourceObserver?.snapshot({ requestId: "update", subscriptionId: "sources", sources: items });
    },
    online(value: boolean) {
      connection?.({ status: value ? "connected" : "disconnected" });
    },
  };
}
async function started(h: ReturnType<typeof harness>) {
  const model = openAuthentication("source", "key", h.ports);
  await flush();
  await model.start();
  return model;
}

test("one method is selected automatically, dismissal releases observation without cancelling, reopening observes the same attempt", async () => {
  const h = harness();
  const model = await started(h);
  expect(model.getState().methodId).toBe("browser");
  await model.start();
  expect(h.starts).toBe(1);
  model.close();
  expect(h.cancels).toBe(0);
  expect(h.released).toBe(1);
  const returned = openAuthentication("source", "key", h.ports);
  await flush();
  expect(h.observed).toEqual(["attempt", "attempt"]);
  h.update({ ...waiting, state: "succeeded", prompt: undefined });
  expect(returned.getState().attempt?.state).toBe("succeeded");
  returned.close();
});
test("stale input cannot submit and a lost acknowledgement is never blindly resubmitted after reobserve or reopening", async () => {
  const h = harness();
  const model = await started(h);
  h.update({ ...waiting, prompt: { id: "second", label: "Key", secret: true } });
  await model.submit("first", "stale");
  expect(h.submitted).toEqual([]);
  h.client.authentication.input = async () => {
    h.submitted.push("second");
    throw new Error("RAW_SECRET_ERROR");
  };
  await model.submit("second", "secret-value");
  expect(model.getState().notice?.message).toContain("not confirmed");
  model.reobserve();
  h.update({ ...waiting, prompt: { id: "second", label: "Key", secret: true } });
  await model.submit("second", "secret-value");
  expect(h.submitted).toEqual(["second"]);
  model.close();
  const returned = openAuthentication("source", "key", h.ports);
  await flush();
  h.update({ ...waiting, prompt: { id: "second", label: "Key", secret: true } });
  await returned.submit("second", "secret-value");
  expect(h.submitted).toEqual(["second"]);
  expect(h.stored).toEqual({ id: "attempt", submittedPrompt: "second" });
  returned.close();
});
test("late input acknowledgement cannot overwrite a newer prompt or terminal observation", async () => {
  const h = harness();
  const model = await started(h);
  const reply = deferred<Awaited<ReturnType<Client["authentication"]["input"]>>>();
  h.client.authentication.input = () => reply.promise;
  const input = model.submit("first", "name");
  await flush();
  h.update({ ...waiting, state: "succeeded", prompt: undefined });
  reply.resolve({ requestId: "reply", attempt: waiting });
  await input;
  expect(model.getState().attempt?.state).toBe("succeeded");
  model.close();
});
test("source updates and offline state stay separate from the retained attempt; reconnect never starts another login", async () => {
  const h = harness();
  const model = await started(h);
  h.online(false);
  await model.start();
  await model.submit("first", "name");
  await model.cancel();
  expect(h.starts).toBe(1);
  expect(h.submitted).toEqual([]);
  expect(h.cancels).toBe(0);
  h.sources([]);
  expect(model.getState().source).toBeNull();
  h.online(true);
  h.sources([{ ...source, status: { status: "connected", accountLabel: "Account" } }]);
  h.update({ ...waiting, state: "succeeded" });
  expect(model.getState().source?.status.status).toBe("connected");
  expect(h.starts).toBe(1);
  model.close();
});
test("too-late cancellation is explicit even for a failed unknown-result save; lost cancellation acknowledgement is unknown", async () => {
  const h = harness();
  const model = await started(h);
  h.update({ ...waiting, state: "failed", error: "Result unknown" });
  h.client.authentication.cancel = async () => ({
    requestId: "cancel",
    attempt: { ...waiting, state: "failed" },
    outcome: "too_late",
  });
  await model.cancel();
  expect(model.getState().notice?.message).toContain("too late");
  h.client.authentication.cancel = async () => {
    throw new Error("SECRET");
  };
  await model.cancel();
  expect(model.getState().notice?.message).toContain("outcome is unknown");
  model.close();
});
test("safe errors remain visible while raw client failures are generic; link/copy/revoke/disconnect report outcomes", async () => {
  const h = harness();
  const model = await started(h);
  h.update({ ...waiting, state: "failed", error: "Team policy forbids API keys." });
  expect(model.getState().attempt?.error).toBe("Team policy forbids API keys.");
  h.ports.openUrl = async () => {
    throw new Error("RAW");
  };
  await model.openUrl("https://example.com");
  expect(model.getState().notice).toEqual({
    kind: "error",
    message:
      "Unable to open link. Copy the displayed URL into your browser, or check whether opening links is blocked and retry.",
  });
  h.ports.copy = async () => false;
  await model.copy("code");
  expect(model.getState().notice).toEqual({
    kind: "error",
    message:
      "Unable to copy. Check clipboard access, or select and copy the displayed value manually.",
  });
  h.client.authentication.revoke = async () => {
    throw new Error("RAW");
  };
  await model.revoke();
  expect(model.getState().notice?.kind).toBe("error");
  expect(model.getState().notice?.message).toContain("Unable to revoke");
  expect(model.getState().notice?.message).not.toContain("RAW");
  await model.disconnect();
  expect(model.getState()).toMatchObject({
    attempt: { error: "Team policy forbids API keys." },
    notice: {
      kind: "success",
      message: "Disconnected. Running sessions can retain credentials already issued to them.",
    },
    pending: null,
  });
  model.close();
});
test("readiness cannot replace a newer observation and expired recovery leaves a clear restart path", async () => {
  const h = harness();
  const model = await started(h);
  h.update({ ...waiting, state: "succeeded" });
  h.attemptReady.resolve({ requestId: "ready", subscriptionId: "attempts", attempt: waiting });
  await flush();
  expect(model.getState().attempt?.state).toBe("succeeded");
  model.close();
  const expired = harness();
  const first = await started(expired);
  first.close();
  const returned = openAuthentication("source", "key", expired.ports);
  await flush();
  expired.attemptReady.reject(new Error("not found"));
  await flush();
  expect(returned.getState().recovering).toBe(false);
  expect(returned.getState().notice?.message).toContain("result expired");
  returned.close();
});

test("source completion remains actionable while browser launch is unresolved", async () => {
  const h = harness();
  const model = await started(h);
  const browser = deferred<void>();
  h.ports.openUrl = () => browser.promise;
  const open = model.openUrl("https://example.com");
  h.update({ ...waiting, state: "succeeded", prompt: undefined });
  expect(model.getState().pending).toBeNull();
  browser.resolve();
  await open;
  expect(model.getState().notice).toBeNull();
  model.close();
});

test("rejected retry while a timed-out save still runs keeps its attempt identity and actionable guidance", async () => {
  const h = harness();
  const model = await started(h);
  h.update({
    ...waiting,
    state: "failed",
    error: "Authentication save timed out; result unknown. Check source status",
  });
  h.client.authentication.start = async () => {
    const error = new Error(
      "Request failed: Authentication is finishing; wait for save or reload the source plugin requestType=authentication.start.request code=handler_error",
    );
    error.name = "DaemonRpcError";
    throw error;
  };
  await model.start();
  expect(model.getState().notice?.message).toContain("still finishing");
  expect(model.getState().notice?.message).not.toContain("recovery ID");
  expect(model.getState().attempt?.id).toBe("attempt");
  expect(model.getState().attempt?.state).toBe("failed");
  // A failed attempt may still have a running writer, so its receipt stays for recovery.
  expect(h.stored?.id).toBe("attempt");
  model.close();
});

test("start keeps input disabled until its recovery identity is saved", async () => {
  const h = harness();
  const saved = deferred<void>();
  const write = h.ports.attempts.reserveWrite();
  h.ports.attempts.reserveWrite = () => async (receipt) => {
    await saved.promise;
    await write(receipt);
  };
  const model = openAuthentication("source", "key", h.ports);
  await flush();
  const start = model.start();
  await flush();
  await model.submit("first", "secret");
  expect(h.submitted).toEqual([]);
  expect(model.getState().pending).toBe("Starting sign-in");
  saved.resolve();
  await start;
  model.close();
});

test("terminal update during receipt storage cannot send a stale prompt", async () => {
  const h = harness();
  const model = await started(h);
  const saved = deferred<void>();
  h.ports.attempts.reserveWrite = () => () => saved.promise;
  const input = model.submit("first", "secret");
  h.update({ ...waiting, state: "failed", error: "Result unknown" });
  saved.resolve();
  await input;
  expect(h.submitted).toEqual([]);
  model.close();
});

test("dismissed start completion cannot replace a newer view's attempt identity", async () => {
  const h = harness();
  const model = openAuthentication("source", "key", h.ports);
  await flush();
  const first = deferred<Awaited<ReturnType<Client["authentication"]["start"]>>>();
  h.client.authentication.start = () => first.promise;
  const oldStart = model.start();
  model.close();
  const returned = openAuthentication("source", "key", h.ports);
  await flush();
  h.client.authentication.start = async () => ({
    requestId: "new",
    attempt: { ...waiting, id: "new-attempt" },
  });
  await returned.start();
  first.resolve({ requestId: "old", attempt: waiting });
  await oldStart;
  expect(returned.getState().attemptId).toBe("new-attempt");
  expect(h.stored?.id).toBe("new-attempt");
  returned.close();
});
test("recovery storage rejects older reserved writes across views and preserves submitted IDs on same-attempt start replies", async () => {
  const records = new Map<string, string>();
  const storage = {
    getItem: async (key: string) => records.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      records.set(key, value);
    },
    removeItem: async (key: string) => {
      records.delete(key);
    },
  };
  const first = openRecoveryStore(storage, Promise.resolve("host-client-source"));
  const old = first.reserveWrite();
  const returned = openRecoveryStore(storage, Promise.resolve("host-client-source"));
  await returned.reserveWrite()({ id: "new", submittedPrompt: "submitted" });
  await old({ id: "old", submittedPrompt: null });
  expect(await returned.read()).toEqual({ id: "new", submittedPrompt: "submitted" });
  await first.reserveWrite()({ id: "new", submittedPrompt: null });
  expect(await first.read()).toEqual({ id: "new", submittedPrompt: "submitted" });
  expect(
    await openRecoveryStore(storage, Promise.resolve("other-host-client-source")).read(),
  ).toBeNull();
});

test.each(["succeeded", "cancelled"] as const)(
  "a %s result retires its receipt so reopening does not try to recover it",
  async (state) => {
    const h = harness();
    const model = await started(h);
    expect(h.stored?.id).toBe("attempt");
    h.update({ ...waiting, state, prompt: undefined });
    await flush();
    expect(h.stored).toBeNull();
    model.close();
  },
);
test("a start reply that already ended the attempt leaves no receipt", async () => {
  const h = harness();
  h.client.authentication.start = async () => ({
    requestId: "start",
    attempt: { ...waiting, state: "succeeded", prompt: undefined },
  });
  const model = await started(h);
  await flush();
  expect(h.stored).toBeNull();
  model.close();
});
test("revoke guidance tells the user to disconnect when only local cleanup failed", async () => {
  const h = harness();
  h.client.authentication.revoke = async () => {
    const error = new Error(
      "Request failed: Authentication was revoked, but the local login could not be cleared; disconnect to finish requestType=authentication.revoke.request code=handler_error",
    );
    error.name = "DaemonRpcError";
    throw error;
  };
  const model = openAuthentication("source", "key", h.ports);
  await flush();
  await model.revoke();
  expect(model.getState().notice?.message).toContain("Choose Disconnect to finish");
  model.close();
});
test("retiring a receipt keeps a newer attempt's receipt", async () => {
  const records = new Map<string, string>();
  const storage = {
    getItem: async (key: string) => records.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      records.set(key, value);
    },
    removeItem: async (key: string) => {
      records.delete(key);
    },
  };
  const store = openRecoveryStore(storage, Promise.resolve("host-client-source"));
  await store.reserveWrite()({ id: "old", submittedPrompt: null });
  await store.reserveWrite()({ id: "new", submittedPrompt: null });
  await store.retire("old");
  expect(await store.read()).toEqual({ id: "new", submittedPrompt: null });
  await store.retire("new");
  expect(await store.read()).toBeNull();
});

test("repeated terminal snapshots do not release a pending account mutation", async () => {
  const h = harness();
  const model = await started(h);
  h.update({ ...waiting, state: "succeeded", prompt: undefined });
  const finish = deferred<{ requestId: string }>();
  h.client.authentication.revoke = () => finish.promise;
  const revoke = model.revoke();
  await flush();
  h.update({ ...waiting, state: "succeeded", prompt: undefined });
  expect(model.getState().pending).toBe("Revoke");
  finish.resolve({ requestId: "revoke" });
  await revoke;
  expect(model.getState().notice?.message).toBe("Revoked and disconnected");
  model.close();
});

test("cancel cannot replace a pending retry with cancellation of the older terminal attempt", async () => {
  const h = harness();
  const model = await started(h);
  h.update({ ...waiting, state: "failed" });
  const reply = deferred<Awaited<ReturnType<Client["authentication"]["start"]>>>();
  h.client.authentication.start = () => reply.promise;
  const start = model.start();
  await model.cancel();
  expect(h.cancels).toBe(0);
  expect(model.getState().pending).toBe("Starting sign-in");
  reply.resolve({ requestId: "new", attempt: { ...waiting, id: "new" } });
  await start;
  model.close();
});

test("reobserving restores the attempt method without replacing an explicit newer choice", async () => {
  const h = harness();
  const model = await started(h);
  h.sources([
    {
      ...source,
      methods: [
        { id: "browser", label: "Browser" },
        { id: "key", label: "Key" },
      ],
    },
  ]);
  model.close();
  const returned = openAuthentication("source", "key", h.ports);
  await flush();
  h.sources([
    {
      ...source,
      methods: [
        { id: "browser", label: "Browser" },
        { id: "key", label: "Key" },
      ],
    },
  ]);
  returned.selectMethod("key");
  h.update(waiting);
  expect(returned.getState().methodId).toBe("key");
  h.sources([]);
  h.sources([
    {
      ...source,
      methods: [
        { id: "browser", label: "Browser" },
        { id: "key", label: "Key" },
      ],
    },
  ]);
  expect(returned.getState().methodId).toBe("browser");
  returned.close();
});

test("reconnect error after ready clears stale active attempt and unlocks start", async () => {
  const h = harness();
  const model = await started(h);
  h.attemptReady.resolve({ requestId: "ready", subscriptionId: "attempts", attempt: waiting });
  await flush();
  expect(model.getState().attempt?.state).toBe("waiting");

  h.online(false);
  h.online(true);
  h.attemptError(new Error("Authentication attempt is unavailable"));

  expect(model.getState().attempt).toBeNull();
  expect(model.getState().recovering).toBe(false);
  expect(model.getState().notice?.message).toContain("Unable to recover this sign-in");

  await model.start();
  expect(h.starts).toBe(2);
  model.close();
});

test("matches login-only source without credentialType and blocks mutations under env_override", async () => {
  const h = harness();
  let disconnects = 0;
  let revokes = 0;
  h.client.authentication.disconnect = async () => {
    disconnects++;
    return { requestId: "disconnect" };
  };
  h.client.authentication.revoke = async () => {
    revokes++;
    return { requestId: "revoke" };
  };
  const loginOnlySource: AuthSource = {
    id: "login-only",
    label: "Login only",
    methods: [{ id: "browser", label: "Browser" }],
    supportsRevoke: true,
    status: { status: "connected", via: "env_override", envKey: "TEST_ENV_KEY" },
  };
  const model = openAuthentication("login-only", undefined, h.ports);
  await flush();
  h.sources([loginOnlySource]);
  expect(model.getState().source?.id).toBe("login-only");
  expect(model.getState().source?.status).toEqual({
    status: "connected",
    via: "env_override",
    envKey: "TEST_ENV_KEY",
  });
  await model.start();
  await model.disconnect();
  await model.revoke();
  expect(h.starts).toBe(0);
  expect(disconnects).toBe(0);
  expect(revokes).toBe(0);

  // env_override without envKey also blocks local mutations cleanly.
  h.sources([{ ...loginOnlySource, status: { status: "connected", via: "env_override" } }]);
  expect(model.getState().source?.status).toEqual({ status: "connected", via: "env_override" });
  await model.start();
  await model.disconnect();
  await model.revoke();
  expect(h.starts).toBe(0);
  expect(disconnects).toBe(0);
  expect(revokes).toBe(0);
  model.close();
});

test("an answer that never left the client can be given again after the connection returns", async () => {
  const h = harness();
  const model = await started(h);
  const saved = deferred<void>();
  const reserveWrite = h.ports.attempts.reserveWrite;
  h.ports.attempts.reserveWrite = () => () => saved.promise;
  const first = model.submit("first", "name");
  h.online(false);
  saved.resolve();
  await first;
  expect(h.submitted).toEqual([]);
  expect(model.getState().submittedPrompt).toBeNull();
  h.ports.attempts.reserveWrite = reserveWrite;
  h.online(true);
  await model.submit("first", "name");
  expect(h.submitted).toEqual(["first"]);
  model.close();
});

test("a host that stops offering authentication shows a notice instead of throwing on open or reobserve", async () => {
  const h = harness();
  const unsupported = () => {
    throw new Error("Host does not support authentication");
  };
  h.client.authentication.observeSources = unsupported;
  const model = openAuthentication("source", "key", h.ports);
  await flush();
  expect(model.getState().notice?.message).toContain("Unable to check the account");
  model.close();

  const reopened = harness();
  const returned = await started(reopened);
  reopened.client.authentication.observeAttempt = unsupported;
  expect(() => returned.reobserve()).not.toThrow();
  expect(returned.getState().recovering).toBe(false);
  expect(returned.getState().notice?.message).toContain("Unable to recover this sign-in");
  returned.close();
});

test("attachClient keeps loaded source and attempt across transient null client and client swap", async () => {
  const first = harness();
  const model = await started(first);
  expect(model.getState().online).toBe(true);
  expect(model.getState().source?.id).toBe("source");
  expect(model.getState().attempt?.id).toBe("attempt");

  // Transient disconnect: client drops to null.
  model.attachClient(null);
  expect(model.getState().online).toBe(false);
  expect(model.getState().source?.id).toBe("source");
  expect(model.getState().attempt?.id).toBe("attempt");

  // New client attaches (clientGeneration swap): source/attempt stay visible and re-subscribe.
  const second = harness();
  model.attachClient(second.ports.client);
  await flush();
  expect(model.getState().online).toBe(true);
  expect(model.getState().source?.id).toBe("source");
  expect(model.getState().attempt?.id).toBe("attempt");
  expect(second.observed).toEqual(["attempt"]);
  model.close();
});

test("a direct client swap clears pending so dismissing a confirmation never freezes controls", async () => {
  const first = harness();
  const confirm = deferred<boolean>();
  first.ports.confirmMutation = () => confirm.promise;
  const model = await started(first);
  const disconnecting = model.disconnect();
  expect(model.getState().pending).toBe("Disconnect");

  const second = harness();
  model.attachClient(second.ports.client);
  expect(model.getState().pending).toBeNull();

  confirm.resolve(false);
  await disconnecting;
  expect(model.getState().pending).toBeNull();
  expect(model.getState().online).toBe(true);
  model.close();
});

test("accepting a stale revoke or disconnect confirmation after client swap, null client, or disconnect never dispatches", async () => {
  // 1. Direct client swap while confirmation is open -> neither client receives revoke.
  const first = harness();
  let firstRevokes = 0;
  let secondRevokes = 0;
  first.client.authentication.revoke = async () => {
    firstRevokes++;
    return { requestId: "revoke-1" };
  };
  const swapConfirm = deferred<boolean>();
  first.ports.confirmMutation = () => swapConfirm.promise;
  const swapModel = await started(first);
  const swapPending = swapModel.revoke();
  expect(swapModel.getState().pending).toBe("Revoke");

  const second = harness();
  second.client.authentication.revoke = async () => {
    secondRevokes++;
    return { requestId: "revoke-2" };
  };
  swapModel.attachClient(second.ports.client);
  expect(swapModel.getState().pending).toBeNull();

  swapConfirm.resolve(true);
  await swapPending;
  expect(firstRevokes).toBe(0);
  expect(secondRevokes).toBe(0);
  expect(swapModel.getState().notice).toBeNull();
  swapModel.close();

  // 2. Client becomes null while confirmation is open -> does not throw or dispatch.
  const detached = harness();
  let detachedDisconnects = 0;
  detached.client.authentication.disconnect = async () => {
    detachedDisconnects++;
    return { requestId: "disconnect-1" };
  };
  const nullConfirm = deferred<boolean>();
  detached.ports.confirmMutation = () => nullConfirm.promise;
  const nullModel = await started(detached);
  const nullPending = nullModel.disconnect();

  nullModel.attachClient(null);
  nullConfirm.resolve(true);
  await expect(nullPending).resolves.toBeUndefined();
  expect(detachedDisconnects).toBe(0);
  expect(nullModel.getState().online).toBe(false);
  expect(nullModel.getState().pending).toBeNull();
  nullModel.close();

  // 3. Same client goes offline while confirmation is open -> does not dispatch or report success.
  const offline = harness();
  let offlineRevokes = 0;
  offline.client.authentication.revoke = async () => {
    offlineRevokes++;
    return { requestId: "revoke-offline" };
  };
  const offlineConfirm = deferred<boolean>();
  offline.ports.confirmMutation = () => offlineConfirm.promise;
  const offlineModel = await started(offline);
  const offlinePending = offlineModel.revoke();

  offline.online(false);
  offlineConfirm.resolve(true);
  await offlinePending;
  expect(offlineRevokes).toBe(0);
  expect(offlineModel.getState().notice).toBeNull();
  expect(offlineModel.getState().pending).toBeNull();
  offlineModel.close();
});
