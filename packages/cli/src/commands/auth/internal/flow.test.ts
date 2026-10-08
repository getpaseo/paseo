import { afterEach, expect, test } from "vitest";
import type { AuthAttempt } from "@getpaseo/protocol/messages";
import { observeFlow } from "./flow.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const waiting: AuthAttempt = {
  id: "browser-attempt",
  sourceId: "source",
  methodId: "browser",
  state: "waiting",
  deadline: "2099-01-01T00:00:00.000Z",
  step: {
    message: "Approve sign-in",
    actions: [{ type: "open_url", url: "https://example.com/login", label: "Sign in" }],
  },
};
type Client = Parameters<typeof observeFlow>[0];
type Observer = Parameters<ReturnType<Client["authentication"]["observeAttempt"]>["subscribe"]>[0];
function adapter() {
  let observer: Observer | undefined;
  let connection: Parameters<Client["subscribeConnectionStatus"]>[0] | undefined;
  const ready =
    deferred<Awaited<ReturnType<Client["authentication"]["observeAttempt"]>["ready"]>>();
  const client: Client = {
    authentication: {
      observeAttempt: () => ({
        subscriptionId: "observation",
        ready: ready.promise,
        subscribe: (listener) => {
          observer = listener;
          return () => {
            observer = undefined;
          };
        },
        release: async () => {},
      }),
      input: async () => ({ requestId: "input", attempt: waiting }),
      cancel: async () => ({
        requestId: "cancel",
        attempt: { ...waiting, state: "cancelled" },
        outcome: "cancelled",
      }),
    },
    subscribeConnectionStatus: (listener) => {
      connection = listener;
      listener({ status: "connected" });
      return () => {
        connection = undefined;
      };
    },
  };
  return {
    client,
    ready,
    update: (attempt: AuthAttempt) =>
      observer?.update?.({
        type: "authentication.attempt.update",
        payload: { subscriptionId: "observation", attempt },
      }),
    offline: () => connection?.({ status: "disconnected" }),
  };
}
afterEach(() => {
  process.exitCode = 0;
});

test("browser-only completion returns without waiting for browser launch or another update", async () => {
  const a = adapter();
  a.ready.resolve({ subscriptionId: "observation", requestId: "initial", attempt: waiting });
  const opened = deferred<void>(),
    launch = deferred<void>();
  const flow = observeFlow(a.client, waiting.id, {
    wait: true,
    interactive: false,
    human: false,
    openBrowser: true,
    browser: {
      open: () => {
        opened.resolve();
        return launch.promise;
      },
    },
  });
  await opened.promise;
  a.update({ ...waiting, state: "succeeded", step: undefined });
  // Cleanup remains possible on the buggy implementation; the assertion observes
  // whether source completion needs an unrelated browser event.
  const result = await Promise.race([
    flow,
    new Promise<undefined>((resolve) => setTimeout(resolve, 100)),
  ]);
  launch.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  process.emit("SIGINT");
  await flow;
  expect(result?.attempt?.state).toBe("succeeded");
});

for (const pending of ["browser", "prompt", "input", "bootstrap"] as const) {
  for (const event of ["success", "interrupt", "offline"] as const) {
    test(`${event} takes effect while ${pending} work is pending`, async () => {
      const a = adapter();
      const entered = deferred<void>(),
        operation = deferred<void>();
      if (pending !== "bootstrap")
        a.ready.resolve({
          subscriptionId: "observation",
          requestId: "initial",
          attempt:
            pending === "input" || pending === "prompt"
              ? {
                  ...waiting,
                  step: undefined,
                  prompt: { id: "prompt", label: "Secret", secret: true },
                }
              : waiting,
        });
      let inputs = 0;
      a.client.authentication.input = async () => {
        inputs++;
        entered.resolve();
        await operation.promise;
        return { requestId: "input", attempt: waiting };
      };
      // Simulate teardown awaiting bootstrap too. Returning the outcome must
      // not depend on subscription teardown completing.
      a.client.authentication.observeAttempt = (
        (observe) =>
        (...args) => {
          const observation = observe(...args);
          return { ...observation, release: () => operation.promise };
        }
      )(a.client.authentication.observeAttempt);
      const flow = observeFlow(a.client, waiting.id, {
        wait: true,
        interactive: true,
        human: false,
        openBrowser: pending === "browser",
        browser: {
          open: () => {
            entered.resolve();
            return operation.promise;
          },
        },
        requestInput: async () => {
          if (pending === "prompt") {
            entered.resolve();
            await operation.promise;
          }
          return "PRIVATE_INPUT";
        },
      }).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      if (pending === "bootstrap") await Promise.resolve();
      else await entered.promise;
      if (event === "success") a.update({ ...waiting, state: "succeeded", step: undefined });
      if (event === "interrupt") process.emit("SIGINT");
      if (event === "offline") a.offline();
      const result = await Promise.race([
        flow,
        new Promise<undefined>((resolve) => setTimeout(resolve, 100)),
      ]);
      operation.resolve();
      a.ready.resolve({ subscriptionId: "observation", requestId: "initial", attempt: waiting });
      await flow;
      if (pending === "prompt") expect(inputs).toBe(0);
      expect(result).toBeDefined();
      if (event === "success")
        expect(result).toMatchObject({ value: { attempt: { state: "succeeded" } } });
      if (event === "interrupt") {
        expect(result).toMatchObject({
          value: { outcome: "cancelled", attempt: { state: "cancelled" } },
        });
        expect(process.exitCode).toBe(130);
      }
      if (event === "offline")
        expect(result).toMatchObject({ error: { code: "AUTH_HOST_OFFLINE" } });
    });
  }
}

test("failed interrupt acknowledgement preserves exit 130 and an explicitly unknown outcome", async () => {
  const a = adapter();
  a.ready.resolve({ subscriptionId: "observation", requestId: "initial", attempt: waiting });
  a.client.authentication.cancel = async () => {
    throw new Error("transport lost");
  };
  const flow = observeFlow(a.client, waiting.id, {
    wait: true,
    interactive: false,
    human: false,
    openBrowser: false,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  process.emit("SIGINT");
  expect(await flow).toMatchObject({
    attemptId: waiting.id,
    outcome: "unknown",
    error: expect.stringContaining("Cancellation could not be confirmed"),
    next: { observe: expect.stringContaining(waiting.id) },
  });
  expect(process.exitCode).toBe(130);
});

test("subscription replay is newer than the initial observation reply", async () => {
  const a = adapter();
  const flow = observeFlow(a.client, waiting.id, {
    wait: true,
    interactive: false,
    human: false,
    openBrowser: false,
  });
  a.update({ ...waiting, state: "succeeded", step: undefined });
  a.ready.resolve({ subscriptionId: "observation", requestId: "stale-initial", attempt: waiting });
  expect((await flow).attempt?.state).toBe("succeeded");
});
