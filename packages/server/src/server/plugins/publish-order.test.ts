import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { startInPublishOrder } from "./publish-order.js";

describe("startInPublishOrder", () => {
  it("lets the first item publish when what it waits for fails", async () => {
    const published: string[] = [];

    await startInPublishOrder({
      items: ["first"],
      after: Promise.reject(new Error("earlier group exploded")),
      start: async (item, publishTurn) => {
        await publishTurn;
        published.push(item);
      },
    });

    expect(published).toEqual(["first"]);
  });

  it("rejects with a failed start only after its siblings have settled", async () => {
    const events: string[] = [];
    const slow = Promise.withResolvers<void>();
    const starting = startInPublishOrder({
      items: ["failing", "slow"],
      start: async (item) => {
        if (item === "failing") throw new Error("failing exploded");
        await slow.promise;
        events.push("slow finished");
      },
    }).finally(() => events.push("group settled"));
    const rejected = expect(starting).rejects.toThrow("failing exploded");

    // Every reaction to the failure has run by now.
    await setImmediate();
    expect(events).toEqual([]);
    slow.resolve();

    await rejected;
    expect(events).toEqual(["slow finished", "group settled"]);
  });
});
