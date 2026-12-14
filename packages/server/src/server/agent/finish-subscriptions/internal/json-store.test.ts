import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createJsonFinishSubscriptionStore } from "../index.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
async function temporaryHome() {
  const result = await mkdtemp(join(tmpdir(), "finish-subscriptions-"));
  homes.push(result);
  return result;
}
const subscription = {
  id: "subscription",
  callerAgentId: "parent",
  childAgentId: "child",
  serverId: "remote",
};

test("acknowledged concurrent writes survive reopening and removal", async () => {
  const directory = await temporaryHome();
  const store = createJsonFinishSubscriptionStore(directory);
  await Promise.all([store.put(subscription), store.put({ ...subscription, id: "second" })]);
  const restarted = createJsonFinishSubscriptionStore(directory);
  expect(await restarted.list()).toEqual([subscription, { ...subscription, id: "second" }]);
  await restarted.remove(subscription.id);
  expect(await createJsonFinishSubscriptionStore(directory).list()).toEqual([
    { ...subscription, id: "second" },
  ]);
});

test("write failure rejects registration and does not publish an unwritten record", async () => {
  const directory = await temporaryHome();
  const store = createJsonFinishSubscriptionStore(directory);
  expect(await store.list()).toEqual([]);
  await mkdir(join(directory, "finish-subscriptions.json"));
  await expect(store.put(subscription)).rejects.toThrow();
  expect(await store.list()).toEqual([]);
});

test("invalid persisted records fail visibly", async () => {
  const directory = await temporaryHome();
  await writeFile(
    join(directory, "finish-subscriptions.json"),
    JSON.stringify([{ callerAgentId: 42 }]),
  );
  await expect(createJsonFinishSubscriptionStore(directory).list()).rejects.toThrow();
});

test("undeliveredReason survives persistence and rejects unknown values", async () => {
  const directory = await temporaryHome();
  const store = createJsonFinishSubscriptionStore(directory);
  const archived = {
    ...subscription,
    id: "undelivered-archived",
    messageId: "msg-1",
    undeliveredReason: "archived" as const,
  };
  const deleted = {
    ...subscription,
    id: "undelivered-deleted",
    messageId: "msg-2",
    undeliveredReason: "deleted" as const,
  };
  await store.put(archived);
  await store.put(deleted);
  expect(await createJsonFinishSubscriptionStore(directory).list()).toEqual([archived, deleted]);

  const badDir = await temporaryHome();
  await writeFile(
    join(badDir, "finish-subscriptions.json"),
    JSON.stringify([{ ...subscription, undeliveredReason: "withdrawn" }]),
  );
  await expect(createJsonFinishSubscriptionStore(badDir).list()).rejects.toThrow();
});
