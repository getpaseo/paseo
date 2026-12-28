import { afterEach, expect, test } from "vitest";
import type { AuthAttempt } from "@getpaseo/protocol/messages";
import { describeAttempt, observeFlow } from "./flow.js";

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
  // The browser launch is still pending. A flow that waits for it never settles,
  // so the test times out instead of racing a timer.
  const result = await flow;
  launch.resolve();
  expect(result?.attempt?.state).toBe("succeeded");
});

type ObservedOutcome =
  | { value: Awaited<ReturnType<typeof observeFlow>>; error?: never }
  | { error: unknown; value?: never };

const promptWaiting: AuthAttempt = {
  ...waiting,
  step: undefined,
  prompt: { id: "prompt", label: "Secret", secret: true },
};

const pendingModes = [
  {
    name: "browser",
    prepareReady: (ready: ReturnType<typeof adapter>["ready"]) =>
      ready.resolve({ subscriptionId: "observation", requestId: "initial", attempt: waiting }),
    openBrowser: true,
    onBrowserOpen: (
      entered: ReturnType<typeof deferred<void>>,
      operation: ReturnType<typeof deferred<void>>,
    ) => {
      entered.resolve();
      return operation.promise;
    },
    onRequestInput: async () => "PRIVATE_INPUT",
    waitReadyBeforeEvent: (entered: ReturnType<typeof deferred<void>>) => entered.promise,
    expectedInputs: 0,
  },
  {
    name: "prompt",
    prepareReady: (ready: ReturnType<typeof adapter>["ready"]) =>
      ready.resolve({
        subscriptionId: "observation",
        requestId: "initial",
        attempt: promptWaiting,
      }),
    openBrowser: false,
    onBrowserOpen: async () => {},
    onRequestInput: async (
      entered: ReturnType<typeof deferred<void>>,
      operation: ReturnType<typeof deferred<void>>,
    ) => {
      entered.resolve();
      await operation.promise;
      return "PRIVATE_INPUT";
    },
    waitReadyBeforeEvent: (entered: ReturnType<typeof deferred<void>>) => entered.promise,
    expectedInputs: 0,
  },
  {
    name: "input",
    prepareReady: (ready: ReturnType<typeof adapter>["ready"]) =>
      ready.resolve({
        subscriptionId: "observation",
        requestId: "initial",
        attempt: promptWaiting,
      }),
    openBrowser: false,
    onBrowserOpen: async () => {},
    onRequestInput: async () => "PRIVATE_INPUT",
    waitReadyBeforeEvent: (entered: ReturnType<typeof deferred<void>>) => entered.promise,
    expectedInputs: 1,
  },
  {
    name: "bootstrap",
    prepareReady: () => {},
    openBrowser: false,
    onBrowserOpen: async () => {},
    onRequestInput: async () => "PRIVATE_INPUT",
    waitReadyBeforeEvent: () => Promise.resolve(),
    expectedInputs: 0,
  },
] as const;

const interruptionEvents = [
  {
    name: "success",
    trigger: (a: ReturnType<typeof adapter>) =>
      a.update({ ...waiting, state: "succeeded", step: undefined }),
    verify: (result: ObservedOutcome) => {
      expect(result).toMatchObject({ value: { attempt: { state: "succeeded" } } });
    },
  },
  {
    name: "interrupt",
    trigger: () => {
      process.emit("SIGINT");
    },
    verify: (result: ObservedOutcome) => {
      expect(result).toMatchObject({
        value: { outcome: "cancelled", attempt: { state: "cancelled" } },
      });
      expect(process.exitCode).toBe(130);
    },
  },
  {
    name: "offline",
    trigger: (a: ReturnType<typeof adapter>) => a.offline(),
    verify: (result: ObservedOutcome) => {
      expect(result).toMatchObject({ error: { code: "AUTH_HOST_OFFLINE" } });
    },
  },
] as const;

for (const pending of pendingModes) {
  for (const event of interruptionEvents) {
    test(`${event.name} takes effect while ${pending.name} work is pending`, async () => {
      const a = adapter();
      const entered = deferred<void>(),
        operation = deferred<void>();
      pending.prepareReady(a.ready);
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
      const flow: Promise<ObservedOutcome> = observeFlow(a.client, waiting.id, {
        wait: true,
        interactive: true,
        human: false,
        openBrowser: pending.openBrowser,
        browser: {
          open: () => pending.onBrowserOpen(entered, operation),
        },
        requestInput: () => pending.onRequestInput(entered, operation),
      }).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await pending.waitReadyBeforeEvent(entered);
      event.trigger(a);
      // The pending operation stays unresolved until the flow returns on its own.
      const result = await flow;
      operation.resolve();
      a.ready.resolve({ subscriptionId: "observation", requestId: "initial", attempt: waiting });
      expect(inputs).toBe(pending.expectedInputs);
      event.verify(result);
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

test("describeAttempt renders copy_command and skips unknown future action types", () => {
  const attemptWithActions = {
    ...waiting,
    step: {
      message: "Run command",
      actions: [
        { type: "copy_command", command: "demo auth login", label: "Sign-in command" },
        { type: "future_action", secret: "ignored" },
      ],
    },
  } as unknown as AuthAttempt;
  const output = describeAttempt(attemptWithActions);
  expect(output).toContain("Sign-in command: demo auth login");
  expect(output).not.toContain("future_action");
  expect(output).not.toContain("ignored");
});

const futureAction = { type: "future_action", foo: 1 };

test("a step with unknown actions prints and opens the known ones", async () => {
  const mixed: AuthAttempt = {
    ...waiting,
    step: { message: "Approve sign-in", actions: [futureAction, ...waiting.step!.actions] },
  };
  expect(describeAttempt(mixed)).toContain("Sign in: https://example.com/login");
  expect(describeAttempt(mixed)).not.toContain("Update the CLI");

  const a = adapter();
  a.ready.resolve({ subscriptionId: "observation", requestId: "initial", attempt: mixed });
  const opened = deferred<string>();
  const flow = observeFlow(a.client, waiting.id, {
    wait: true,
    interactive: false,
    human: false,
    openBrowser: true,
    browser: {
      open: async (url) => {
        opened.resolve(url);
      },
    },
  });
  expect(await opened.promise).toBe("https://example.com/login");
  a.update({ ...waiting, state: "succeeded", step: undefined });
  await flow;
});

test("a step with nothing this CLI can act on says to update it", () => {
  const description = describeAttempt({
    ...waiting,
    step: { message: "Approve sign-in", actions: [futureAction] },
  });
  expect(description).toContain("Approve sign-in");
  expect(description).toContain("Update the CLI to continue this sign-in");
});

test("waiting continues through a state this CLI does not know", async () => {
  const a = adapter();
  const unknown: AuthAttempt = { ...waiting, state: "awaiting_approval" };
  a.ready.resolve({ subscriptionId: "observation", requestId: "initial", attempt: unknown });
  const opened = deferred<void>();
  const flow = observeFlow(a.client, waiting.id, {
    wait: true,
    interactive: false,
    human: false,
    openBrowser: true,
    browser: {
      open: async () => {
        opened.resolve();
      },
    },
  });
  await opened.promise;
  a.update({ ...waiting, state: "succeeded", step: undefined });
  expect((await flow).attempt?.state).toBe("succeeded");
});
