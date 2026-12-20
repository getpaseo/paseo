import { defineSubscription } from "@getpaseo/plugin";
import { subscribePluginRpc } from "@getpaseo/plugin/client/host";
import type { PluginSubscriptionContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { expect, test } from "vitest";
import { z } from "zod";
import type { PluginProcessMessage } from "./plugin-process-protocol.js";
import { PluginSubscriptionHandlers } from "./subscription-handlers.js";

const lengths = defineSubscription({
  name: "lengths",
  input: z.object({ times: z.string().transform(Number) }),
  event: z.string().transform((text) => text.length),
});

/** The plugin process's handlers wired to the client helper through the channel between them. */
function connect(
  handler: (input: unknown, context: PluginSubscriptionContext) => unknown,
  onMessage?: (message: PluginProcessMessage, handlers: PluginSubscriptionHandlers) => void,
) {
  let handlers!: PluginSubscriptionHandlers;
  const messages: PluginProcessMessage[] = [];
  let observer: Parameters<Parameters<typeof subscribePluginRpc>[1]>[2] | null = null;
  function deliver(message: PluginProcessMessage) {
    messages.push(message);
    onMessage?.(message, handlers);
    if (message.type === "subscription.event") observer?.event(message.event);
    if (message.type === "subscription.closed") {
      observer?.closed(message.error ? new Error(message.error) : undefined);
    }
  }
  handlers = new PluginSubscriptionHandlers({
    send: (message) => deliver(message),
    sendAndWait: async (message) => deliver(message),
  });
  handlers.register(lengths, handler);
  const subscribe = (method: string, input: unknown, next: NonNullable<typeof observer>) => {
    observer = next;
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const initialCount = messages.length;
    handlers.start(
      { type: "subscribe", requestId: "r", subscriptionId: "s", method, input },
      {} as PaseoApi,
    );
    const ack = messages
      .slice(initialCount)
      .find((entry) => entry.type === "result" || entry.type === "error");
    if (ack?.type === "error") readyReject(new Error(ack.error));
    else readyResolve();
    return Object.assign(() => handlers.release("s"), {
      ready,
      release: async () => handlers.release("s"),
    });
  };
  return { subscribe, handlers, messages };
}

test("an event schema that transforms is applied once, on the receiving side", async () => {
  const handled: unknown[] = [];
  const received: number[] = [];
  const closed: unknown[] = [];
  const { subscribe } = connect(async (input, { push }) => {
    handled.push(input);
    await push("abc");
  });
  subscribePluginRpc(lengths, subscribe, { times: "2" }, (length) => received.push(length), {
    onClosed: (result) => closed.push(result),
  });
  await expect.poll(() => received).toEqual([3]);
  expect(handled).toEqual([{ times: 2 }]);
  expect(closed).toEqual([{}]);
});

test("sync handler returning cleanup stays open until release and calls cleanup once", async () => {
  let cleanups = 0;
  let abortedOnCleanup = false;
  const received: number[] = [];
  const closed: unknown[] = [];
  let pushEvent!: (value: string) => Promise<void>;

  const { subscribe, handlers } = connect((_input, { push, signal }) => {
    pushEvent = push;
    return () => {
      abortedOnCleanup = signal.aborted;
      cleanups += 1;
    };
  });

  const handle = subscribePluginRpc(
    lengths,
    subscribe,
    { times: "1" },
    (length) => received.push(length),
    { onClosed: (result) => closed.push(result) },
  );
  await handle.ready;
  await pushEvent("ab");
  await expect.poll(() => received).toEqual([2]);
  expect(closed).toEqual([]);
  expect(cleanups).toBe(0);

  await handle.release();
  handlers.release("s");
  expect(cleanups).toBe(1);
  expect(abortedOnCleanup).toBe(true);
});

test("sync handler returning cleanup when signal already aborted invokes cleanup immediately", async () => {
  let cleanups = 0;
  const { subscribe, handlers } = connect(() => {
    handlers.release("s");
    return () => {
      cleanups += 1;
    };
  });

  const handle = subscribePluginRpc(lengths, subscribe, { times: "1" }, () => undefined);
  await handle.ready;
  expect(cleanups).toBe(1);
  await handle.release();
  expect(cleanups).toBe(1);
});

test("async handler returning cleanup stays open after resolving until release", async () => {
  let cleanups = 0;
  let abortedOnCleanup = false;
  let resolveSetup!: () => void;
  let pushEvent!: (value: string) => Promise<void>;
  const received: number[] = [];
  const closed: unknown[] = [];

  const { subscribe, handlers } = connect(async (_input, { push, signal }) => {
    pushEvent = push;
    await new Promise<void>((resolve) => {
      resolveSetup = resolve;
    });
    return () => {
      abortedOnCleanup = signal.aborted;
      cleanups += 1;
    };
  });

  const handle = subscribePluginRpc(
    lengths,
    subscribe,
    { times: "1" },
    (length) => received.push(length),
    { onClosed: (result) => closed.push(result) },
  );
  await handle.ready;
  resolveSetup();
  await Promise.resolve();
  await pushEvent("hello");
  await expect.poll(() => received).toEqual([5]);
  expect(closed).toEqual([]);
  expect(cleanups).toBe(0);

  await handle.release();
  handlers.release("s");
  expect(cleanups).toBe(1);
  expect(abortedOnCleanup).toBe(true);
});

test("async handler aborted mid-setup invokes returned cleanup immediately upon resolution", async () => {
  let cleanups = 0;
  let resolveSetup!: () => void;
  const closed: unknown[] = [];

  const { subscribe, messages } = connect(async () => {
    await new Promise<void>((resolve) => {
      resolveSetup = resolve;
    });
    return () => {
      cleanups += 1;
    };
  });

  const handle = subscribePluginRpc(lengths, subscribe, { times: "1" }, () => undefined, {
    onClosed: (result) => closed.push(result),
  });
  await handle.ready;
  await handle.release();
  expect(cleanups).toBe(0);

  resolveSetup();
  await expect.poll(() => cleanups).toBe(1);
  expect(closed).toEqual([]);
  expect(messages.filter((m) => m.type === "subscription.closed")).toEqual([]);
});

test("cleanup throw or rejected promise is handled without crashing and releaseAll settles async cleanup", async () => {
  let asyncCleanupSettled = false;
  const { subscribe, handlers } = connect(() => {
    return () => {
      throw new Error("sync cleanup failure");
    };
  });

  const handle1 = subscribePluginRpc(lengths, subscribe, { times: "1" }, () => undefined);
  await handle1.ready;
  expect(() => handlers.release("s")).not.toThrow();

  const asyncHandlers = new PluginSubscriptionHandlers({
    send: () => undefined,
    sendAndWait: async () => undefined,
  });
  asyncHandlers.register(lengths, () => async () => {
    await Promise.resolve();
    asyncCleanupSettled = true;
    throw new Error("async cleanup rejection");
  });
  asyncHandlers.start(
    {
      type: "subscribe",
      requestId: "r2",
      subscriptionId: "s2",
      method: "lengths",
      input: { times: "1" },
    },
    {} as PaseoApi,
  );
  await asyncHandlers.releaseAll();
  expect(asyncCleanupSettled).toBe(true);
});

test("sync throw refuses subscription and async rejection closes with error", async () => {
  const closed: Array<{ error?: string }> = [];
  const syncReject = connect(() => {
    throw new Error("sync setup failed");
  });
  const refused = subscribePluginRpc(
    lengths,
    syncReject.subscribe,
    { times: "1" },
    () => undefined,
  );
  await expect(refused.ready).rejects.toThrow("sync setup failed");

  const asyncReject = connect(async () => {
    await Promise.resolve();
    throw new Error("async setup failed");
  });
  const failing = subscribePluginRpc(
    lengths,
    asyncReject.subscribe,
    { times: "1" },
    () => undefined,
    {
      onClosed: (result) => closed.push(result.error ? { error: result.error.message } : {}),
    },
  );
  await failing.ready;
  await expect.poll(() => closed).toEqual([{ error: "async setup failed" }]);
});

test("releaseAll during async setup waits for late setup and its async cleanup", async () => {
  let resolveSetup!: () => void;
  let resolveCleanup!: () => void;
  let cleanupFinished = false;
  const handlers = new PluginSubscriptionHandlers({
    send: () => undefined,
    sendAndWait: async () => undefined,
  });
  handlers.register(lengths, async () => {
    await new Promise<void>((resolve) => {
      resolveSetup = resolve;
    });
    return async () => {
      await new Promise<void>((resolve) => {
        resolveCleanup = resolve;
      });
      cleanupFinished = true;
    };
  });
  handlers.start(
    {
      type: "subscribe",
      requestId: "r3",
      subscriptionId: "s3",
      method: "lengths",
      input: { times: "1" },
    },
    {} as PaseoApi,
  );

  let releaseDone = false;
  const released = (async () => {
    await handlers.releaseAll();
    releaseDone = true;
  })();
  await Promise.resolve();
  expect(releaseDone).toBe(false);

  resolveSetup();
  await expect.poll(() => typeof resolveCleanup).toBe("function");
  expect(releaseDone).toBe(false);

  resolveCleanup();
  await released;
  expect(cleanupFinished).toBe(true);
  expect(releaseDone).toBe(true);
});

test("tracks contract permissions in permissionCatalog and forwards caller account and origin", async () => {
  const collabLengths = defineSubscription({
    name: "collab.lengths",
    input: z.object({}),
    event: z.object({ accountId: z.string(), transport: z.string().optional() }),
    permissions: ["workspace.read"],
  });
  const events: unknown[] = [];
  const handlers = new PluginSubscriptionHandlers({
    send: (msg) => {
      if (msg.type === "subscription.event") events.push(msg.event);
    },
    sendAndWait: async (msg) => {
      if (msg.type === "subscription.event") events.push(msg.event);
    },
  });
  handlers.register(lengths, () => undefined);
  handlers.register(collabLengths, async (_input, { push, account, origin }) => {
    await push({ accountId: account.id, transport: origin.transport });
  });

  expect(handlers.permissionCatalog()).toEqual({
    lengths: ["daemon.manage"],
    "collab.lengths": ["workspace.read"],
  });

  handlers.start(
    {
      type: "subscribe",
      requestId: "r-perm",
      subscriptionId: "s-perm",
      method: "collab.lengths",
      input: {},
      account: {
        id: "acc_collab",
        service: false,
        label: "Collab",
        permissions: ["workspace.read"],
        metadata: {},
      },
      origin: { sessionId: "sess_9", transport: "relay" },
    },
    {} as PaseoApi,
  );
  await expect.poll(() => events).toEqual([{ accountId: "acc_collab", transport: "relay" }]);
});
