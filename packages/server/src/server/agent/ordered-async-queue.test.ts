import { describe, expect, test } from "vitest";

import { OrderedAsyncQueue } from "./ordered-async-queue.js";

describe("OrderedAsyncQueue", () => {
  test("runs synchronous work immediately when idle and queues behind pending async work", async () => {
    const queue = new OrderedAsyncQueue();
    const log: string[] = [];
    const errors: unknown[] = [];
    const gate = Promise.withResolvers<void>();

    queue.runOrEnqueue(
      () => log.push("sync-1"),
      (err) => errors.push(err),
    );
    expect(log).toEqual(["sync-1"]);
    expect(queue.isPending).toBe(false);

    queue.enqueue(
      async () => {
        await gate.promise;
        log.push("async-1");
      },
      (err) => errors.push(err),
    );
    expect(queue.isPending).toBe(true);

    queue.runOrEnqueue(
      () => log.push("sync-2"),
      (err) => errors.push(err),
    );
    expect(log).toEqual(["sync-1"]);

    gate.resolve();
    await queue.drain();

    expect(log).toEqual(["sync-1", "async-1", "sync-2"]);
    expect(queue.isPending).toBe(false);
    expect(errors).toEqual([]);
  });

  test("continues processing queued items after an error and handles reentrant enqueues during drain", async () => {
    const queue = new OrderedAsyncQueue();
    const log: string[] = [];
    const errors: unknown[] = [];
    const boom = new Error("step failed");
    const recordError = (err: unknown) => errors.push(err);
    const pushReentrant = () => log.push("reentrant");

    queue.enqueue(async () => {
      throw boom;
    }, recordError);
    queue.enqueue(async () => {
      log.push("recovered");
      queue.runOrEnqueue(pushReentrant, recordError);
    }, recordError);

    await queue.drain();

    expect(errors).toEqual([boom]);
    expect(log).toEqual(["recovered", "reentrant"]);
    expect(queue.isPending).toBe(false);
  });
});
