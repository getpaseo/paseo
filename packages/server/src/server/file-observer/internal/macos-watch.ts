import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import type { WatchDirectory } from "./contracts.js";

// Closing one macOS watcher can block libuv while it registers all remaining paths.
// Keep every handle for this observer on the same worker, including during teardown.
const WORKER_SOURCE = `
const { watch } = require("node:fs");
const { parentPort } = require("node:worker_threads");
const watchers = new Map();
let events = [];
let flushTask;

function flush() {
  if (flushTask) clearImmediate(flushTask);
  flushTask = undefined;
  if (events.length) parentPort.postMessage({ type: "events", events });
  events = [];
}

parentPort.on("message", ({ type, id, root }) => {
  if (type === "stop") {
    parentPort.close();
    return;
  }
  if (type === "close") {
    const watcher = watchers.get(id);
    watchers.delete(id);
    watcher?.close();
    parentPort.postMessage({ type: "closed", id });
    return;
  }
  const fail = (error) => parentPort.postMessage({ type: "error", id, error, code: error.code });
  try {
    const watcher = watch(root, { recursive: true }, (kind, path) => {
      events.push([id, kind, path]);
      if (events.length >= 256) flush();
      else flushTask ??= setImmediate(flush);
    });
    watchers.set(id, watcher);
    watcher.on("error", fail);
    parentPort.postMessage({ type: "ready", id });
  } catch (error) {
    fail(error);
  }
});
`;

type Reply =
  | { type: "events"; events: Array<[number, string, string | null]> }
  | { type: "ready" | "closed"; id: number }
  | { type: "error"; id: number; error: Error; code?: string };

function completion() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, rejectPromise) => {
    resolve = done;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

interface Subscription {
  state: "opening" | "active" | "closing";
  listener: Parameters<WatchDirectory>[1];
  opened: ReturnType<typeof completion>;
  released: ReturnType<typeof completion>;
  emitter: EventEmitter;
}

function fail(subscription: Subscription, error: Error): void {
  if (subscription.state === "opening") subscription.opened.reject(error);
  if (subscription.state === "active") subscription.emitter.emit("error", error);
}

export function createMacWatch(): WatchDirectory {
  let current: ReturnType<typeof spawn> | undefined;
  let nextId = 0;

  function spawn() {
    const worker = new Worker(WORKER_SOURCE, { eval: true, execArgv: [] });
    const subscriptions = new Map<number, Subscription>();
    const group = { worker, subscriptions };

    function onFailure(error: Error) {
      if (current === group) current = undefined;
      for (const subscription of subscriptions.values()) {
        subscription.released.resolve();
        fail(subscription, error);
      }
      subscriptions.clear();
    }

    worker.once("error", onFailure);
    worker.once("exit", (code) =>
      onFailure(new Error("macOS watch worker exited with code " + code)),
    );
    worker.on("message", (reply: Reply) => {
      if (reply.type === "events") {
        for (const [id, kind, path] of reply.events) {
          const subscription = subscriptions.get(id);
          if (subscription?.state === "active") subscription.listener(kind, path);
        }
        return;
      }
      const subscription = subscriptions.get(reply.id);
      if (!subscription) return;
      if (reply.type === "closed") {
        subscriptions.delete(reply.id);
        subscription.released.resolve();
        if (subscriptions.size === 0) {
          current = undefined;
          worker.postMessage({ type: "stop" }, []);
        }
      } else if (reply.type === "error") {
        fail(subscription, Object.assign(reply.error, { code: reply.code }));
      } else if (subscription.state === "opening") {
        subscription.state = "active";
        subscription.opened.resolve();
      }
    });
    return group;
  }

  return (root, listener) => {
    const { worker, subscriptions } = (current ??= spawn());
    const id = nextId++;
    const subscription: Subscription = {
      state: "opening",
      listener,
      opened: completion(),
      released: completion(),
      emitter: new EventEmitter(),
    };
    subscriptions.set(id, subscription);
    worker.postMessage({ type: "watch", id, root }, []);
    return {
      ready: subscription.opened.promise,
      on: (event, callback) => subscription.emitter.on(event, callback),
      close() {
        if (subscription.state !== "closing") {
          subscription.state = "closing";
          subscription.opened.resolve();
          worker.postMessage({ type: "close", id }, []);
        }
        return subscription.released.promise;
      },
    };
  };
}
