import { expect, test } from "vitest";
import type { AuthAttempt, AuthSource } from "@getpaseo/protocol/authentication";
import { openAuthentication, type AuthenticationClient, type AuthenticationPorts } from "./model";
import { openRecoveryStore } from "./recovery";
import { releasable } from "@/test/releasable";

type Client = AuthenticationClient;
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

test("attaches initial client synchronously as online and retains source and attempt across disconnect and client swaps", async () => {
  const first = harness();
  const model = openAuthentication("source", "key", first.ports);
  // Initial connected client is attached synchronously: never starts offline.
  expect(model.getState().online).toBe(true);
  await flush();
  await model.start();
  expect(model.getState().source?.id).toBe("source");
  expect(model.getState().attempt?.id).toBe("attempt");

  // Detach client transiently: source and attempt stay visible while offline.
  model.attachClient(null);
  expect(model.getState().online).toBe(false);
  expect(model.getState().source?.id).toBe("source");
  expect(model.getState().attempt?.id).toBe("attempt");

  // Swap in a replacement client: re-observes sources and attempt without wiping the loaded attempt.
  const second = harness();
  model.attachClient(second.client);
  expect(model.getState().online).toBe(true);
  expect(model.getState().attempt?.id).toBe("attempt");
  expect(second.observed).toEqual(["attempt"]);

  second.update({ ...waiting, state: "succeeded", prompt: undefined });
  expect(model.getState().attempt?.state).toBe("succeeded");
  model.close();
});

test("in-flight start across a client swap is cleanly ignored without clearing a newer attempt's pending state", async () => {
  const first = harness();
  const firstStart = deferred<Awaited<ReturnType<Client["authentication"]["start"]>>>();
  first.client.authentication.start = () => firstStart.promise;

  const model = openAuthentication("source", "key", first.ports);
  await flush();
  const staleStart = model.start();
  expect(model.getState().pending).toBe("Starting sign-in");

  // Swap to a second client while the first start is still in flight.
  const second = harness();
  const secondStart = deferred<Awaited<ReturnType<Client["authentication"]["start"]>>>();
  second.client.authentication.start = () => secondStart.promise;
  model.attachClient(second.client);
  expect(model.getState().pending).toBeNull();

  // Start a newer attempt on the second client.
  const activeStart = model.start();
  expect(model.getState().pending).toBe("Starting sign-in");

  // Old start resolves late: must NOT replace the new attempt or clear its pending state.
  firstStart.resolve({ requestId: "stale", attempt: { ...waiting, id: "stale-attempt" } });
  await staleStart;
  expect(model.getState().pending).toBe("Starting sign-in");
  expect(model.getState().attemptId).toBeNull();
  expect(second.observed).toEqual([]);

  // New start completes cleanly.
  secondStart.resolve({ requestId: "fresh", attempt: { ...waiting, id: "fresh-attempt" } });
  await activeStart;
  expect(model.getState().pending).toBeNull();
  expect(model.getState().attempt?.id).toBe("fresh-attempt");
  model.close();
});

test("in-flight submit across a client swap during save or input neither throws nor clears a newer pending state", async () => {
  const first = harness();
  const model = await started(first);

  // Case 1: client detaches to null during await save(...).
  const saved = deferred<void>();
  const originalReserve = first.ports.attempts.reserveWrite;
  first.ports.attempts.reserveWrite = () => () => saved.promise;
  const submitDuringSave = model.submit("first", "secret");
  model.attachClient(null);
  saved.resolve();
  await submitDuringSave;
  expect(first.submitted).toEqual([]);
  expect(model.getState().submittedPrompt).toBeNull();

  // Case 2: client swaps during in-flight input() while a newer cancel is pending on the new client.
  first.ports.attempts.reserveWrite = originalReserve;
  const second = harness();
  const secondInput = deferred<Awaited<ReturnType<Client["authentication"]["input"]>>>();
  second.client.authentication.input = () => secondInput.promise;
  model.attachClient(second.client);
  second.update(waiting);

  const staleSubmit = model.submit("first", "secret");
  await flush();
  expect(model.getState().pending).toBe("Submitting answer");

  const third = harness();
  const thirdCancel = deferred<Awaited<ReturnType<Client["authentication"]["cancel"]>>>();
  third.client.authentication.cancel = () => thirdCancel.promise;
  model.attachClient(third.client);
  const activeCancel = model.cancel();
  expect(model.getState().pending).toBe("Cancelling sign-in");

  // Old input rejects late: must NOT post a stale notice or clear activeCancel's pending state.
  secondInput.reject(new Error("old socket closed"));
  await staleSubmit;
  expect(model.getState().pending).toBe("Cancelling sign-in");
  expect(model.getState().notice).toBeNull();

  thirdCancel.resolve({
    requestId: "cancel",
    attempt: { ...waiting, state: "cancelled", prompt: undefined },
    outcome: "cancelled",
  });
  await activeCancel;
  expect(model.getState().pending).toBeNull();
  model.close();
});

test("in-flight disconnect confirmation across a client swap does not dispatch to old or new client", async () => {
  const first = harness();
  let firstDisconnects = 0;
  let secondDisconnects = 0;
  const confirm = deferred<boolean>();
  first.ports.confirmMutation = () => confirm.promise;
  first.client.authentication.disconnect = async () => {
    firstDisconnects += 1;
    return { requestId: "disconnect" };
  };

  const model = openAuthentication("source", "key", first.ports);
  await flush();
  const pendingDisconnect = model.disconnect();
  expect(model.getState().pending).toBe("Disconnect");

  const second = harness();
  second.client.authentication.disconnect = async () => {
    secondDisconnects += 1;
    return { requestId: "disconnect" };
  };
  model.attachClient(second.client);
  expect(model.getState().pending).toBeNull();

  confirm.resolve(true);
  await pendingDisconnect;
  expect(firstDisconnects).toBe(0);
  expect(secondDisconnects).toBe(0);
  model.close();
});

test("clearing an unsent submittedPrompt persists to recovery storage so reopening can retry, without overwriting a newer submission", async () => {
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
  const writeGate = deferred<void>();
  let holdNextWrite = false;
  const gatedStorage = {
    getItem: storage.getItem,
    setItem: async (key: string, value: string) => {
      if (holdNextWrite) {
        holdNextWrite = false;
        await writeGate.promise;
      }
      await storage.setItem(key, value);
    },
    removeItem: storage.removeItem,
  };

  const first = harness();
  first.ports.attempts = openRecoveryStore(gatedStorage, Promise.resolve("host-client-source"));
  const model = await started(first);

  // Start submit, hold AsyncStorage write, then detach client before input() can send.
  holdNextWrite = true;
  const abortedSubmit = model.submit("first", "secret");
  model.attachClient(null);
  writeGate.resolve();
  await abortedSubmit;

  expect(first.submitted).toEqual([]);
  expect(model.getState().submittedPrompt).toBeNull();
  expect(await first.ports.attempts.read()).toEqual({ id: "attempt", submittedPrompt: null });
  model.close();

  // Reopen with the same recovery store: waiting prompt must still be submittable.
  const reopenedHarness = harness();
  reopenedHarness.ports.attempts = openRecoveryStore(
    storage,
    Promise.resolve("host-client-source"),
  );
  const reopened = openAuthentication("source", "key", reopenedHarness.ports);
  await flush();
  reopenedHarness.update(waiting);
  expect(reopened.getState().submittedPrompt).toBeNull();
  await reopened.submit("first", "secret");
  expect(reopenedHarness.submitted).toEqual(["first"]);
  reopened.close();

  // A stale clearPrompt from an older reservation must never erase a newer submission.
  const store = openRecoveryStore(storage, Promise.resolve("host-client-source-2"));
  const olderSave = store.reserveWrite();
  await olderSave({ id: "attempt", submittedPrompt: "first" });
  const newerSave = store.reserveWrite();
  await newerSave({ id: "attempt", submittedPrompt: "first" });
  await olderSave({ id: "attempt", submittedPrompt: null }, { clearPrompt: "first" });
  expect(await store.read()).toEqual({ id: "attempt", submittedPrompt: "first" });
});

test("a state this app does not know stays an active sign-in that accepts its prompt", async () => {
  const h = harness();
  const model = await started(h);
  h.update({ ...waiting, state: "awaiting_approval" });
  await model.start();
  expect(h.starts).toBe(1);
  await model.submit("first", "answer");
  expect(h.submitted).toEqual(["first"]);
  await model.cancel();
  expect(h.cancels).toBe(1);
  model.close();
});
