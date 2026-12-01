import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { writeJsonFileAtomic } from "../../../atomic-file.js";
import type { FinishSubscription, FinishSubscriptionStore } from "../index.js";

const turnSchema = z.object({ sessionId: z.string(), turnId: z.string() });

const recordsSchema = z.array(
  z.object({
    id: z.string().min(1),
    callerAgentId: z.string().min(1),
    childAgentId: z.string().min(1),
    serverId: z.string().min(1).optional(),
    requireParentOwnership: z.boolean().optional(),
    followingSince: z.iso.datetime().optional(),
    messageId: z.string().min(1).optional(),
    trackAdmission: z.boolean().optional(),
    turn: turnSchema.optional(),
    links: z.array(z.object({ assignmentId: z.string(), path: z.array(z.string()) })).optional(),
    returns: z.record(z.string(), turnSchema).optional(),
    reported: z.array(z.string()).optional(),
    retired: z.boolean().optional(),
    outbox: z
      .object({
        id: z.string(),
        text: z.string(),
        title: z.string(),
        result: z.boolean().optional(),
        done: z.boolean().optional(),
        event: z.enum(["finished", "permission-required", "errored", "closed"]),
      })
      .optional(),
  }),
);

export function createJsonFinishSubscriptionStore(paseoHome: string): FinishSubscriptionStore {
  const file = join(paseoHome, "finish-subscriptions.json");
  let records: FinishSubscription[] | undefined;
  let pending = Promise.resolve();
  async function load(): Promise<FinishSubscription[]> {
    if (records) return records;
    try {
      records = recordsSchema.parse(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      records = [];
    }
    return records;
  }
  function serialized<T>(action: () => Promise<T>): Promise<T> {
    const result = pending.then(action);
    pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  async function mutate(
    update: (current: FinishSubscription[]) => FinishSubscription[],
  ): Promise<void> {
    const next = update(await load());
    await writeJsonFileAtomic(file, next);
    records = next;
  }
  return {
    list: () => serialized(async () => (await load()).map((record) => Object.assign({}, record))),
    put: (subscription) =>
      serialized(() =>
        mutate((current) => [
          ...current.filter((record) => record.id !== subscription.id),
          { ...subscription },
        ]),
      ),
    remove: (id) =>
      serialized(() => mutate((current) => current.filter((record) => record.id !== id))),
  };
}
