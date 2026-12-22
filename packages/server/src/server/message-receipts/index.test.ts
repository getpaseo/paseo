import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  createTestMessageReceipts,
  openTestReceiptDatabase,
  planFor,
  recordQueries,
} from "../test-utils/receipt-stores.js";
import type { RecordedQuery } from "../test-utils/workspace-registry.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { fingerprintRequest, MessageReceipts } from "./index.js";

const directories: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-requests-"));
  directories.push(directory);
  return { directory, requests: createTestMessageReceipts(directory) };
}

test("message retries survive reconstruction without submitting twice", async () => {
  const { requests, directory } = await fixture();
  let deliveries = 0;
  const input = {
    agentId: "agent",
    messageId: "arrival",
    request: { text: "hello" },
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      deliveries++;
    },
  };
  await Promise.all([requests.send(input), requests.send(input)]);
  await createTestMessageReceipts(directory).send(input);
  expect(deliveries).toBe(1);
  await requests.send({ ...input, agentId: "another" });
  expect(deliveries).toBe(2);
});

test("ambiguous provider delivery is never blindly replayed after restart", async () => {
  const { requests, directory } = await fixture();
  let deliveries = 0;
  const input = {
    agentId: "agent",
    messageId: "arrival",
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      deliveries++;
      throw new Error("connection lost");
    },
  };
  await expect(requests.send(input)).rejects.toThrow("connection lost");
  await expect(createTestMessageReceipts(directory).send(input)).rejects.toThrow(
    "agent_request_outcome_unknown",
  );
  expect(deliveries).toBe(1);
});

test("a send that fails before beforeDispatch can be retried with the same message", async () => {
  const { requests, directory } = await fixture();
  let available = false;
  let sends = 0;
  const input = {
    agentId: "agent",
    messageId: "message",
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      if (!available) throw new Error("mode change failed");
      await beforeDispatch();
      sends++;
    },
  };
  await expect(requests.send(input)).rejects.toThrow("mode change failed");
  available = true;
  await createTestMessageReceipts(directory).send(input);
  available = false;
  await requests.send(input);
  expect(sends).toBe(1);
});

test("a send that defers to the queue does not write a completed receipt until complete is called", async () => {
  const { requests, directory } = await fixture();
  let attempts = 0;
  const request = { prompt: "edit" };
  const input = {
    agentId: "agent",
    messageId: "deferred",
    request,
    send: async () => {
      attempts++;
      return "queued" as const;
    },
  };
  await requests.send(input);
  // Retrying before delivery completes is not suppressed by a premature completed receipt.
  await createTestMessageReceipts(directory).send(input);
  expect(attempts).toBe(2);

  // Once the queue completes delivery, retries observe the completed receipt.
  await requests.complete({
    agentId: "agent",
    messageId: "deferred",
    fingerprint: fingerprintRequest(request),
  });
  await createTestMessageReceipts(directory).send(input);
  expect(attempts).toBe(2);
});

const DAY_MS = 24 * 60 * 60 * 1000;

function deliveringInput(messageId: string, deliveries: string[]) {
  return {
    agentId: "agent",
    messageId,
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      deliveries.push(messageId);
    },
  };
}

function lostInput(messageId: string) {
  return {
    agentId: "agent",
    messageId,
    request: {},
    send: async (beforeDispatch: () => Promise<void>) => {
      await beforeDispatch();
      throw new Error("connection lost");
    },
  };
}

test("completed receipts are pruned after 14 days, pending ones never", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const { requests } = await fixture();
  const deliveries: string[] = [];
  await requests.send(deliveringInput("done", deliveries));
  await expect(requests.send(lostInput("lost"))).rejects.toThrow("connection lost");

  await vi.advanceTimersByTimeAsync(13 * DAY_MS);
  await requests.send(deliveringInput("done", deliveries));
  expect(deliveries).toEqual(["done"]);

  await vi.advanceTimersByTimeAsync(2 * DAY_MS);
  await requests.send(deliveringInput("done", deliveries));
  expect(deliveries).toEqual(["done", "done"]);
  await expect(requests.send(lostInput("lost"))).rejects.toThrow("agent_request_outcome_unknown");
  requests.close();
  expect(vi.getTimerCount()).toBe(0);
});

test("imports the JSON receipts, keeping every pending one and recent completed ones", async () => {
  const { requests, directory } = await fixture();
  const legacy = path.join(directory, "agent-requests");
  await mkdir(legacy);
  const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  async function writeReceipt(messageId: string, state: string, ageDays: number) {
    const file = path.join(legacy, `${hash(["send", "agent", messageId])}.json`);
    const receipt = { fingerprint: fingerprintRequest({}), agentId: "agent", state };
    await writeFile(file, JSON.stringify(receipt));
    const modified = new Date(Date.now() - ageDays * DAY_MS);
    await utimes(file, modified, modified);
  }
  await writeReceipt("done", "completed", 1);
  await writeReceipt("expired", "completed", 15);
  await writeReceipt("lost", "pending", 90);
  await writeFile(path.join(legacy, `${hash("corrupt")}.json`), "{");

  const deliveries: string[] = [];
  await requests.send(deliveringInput("done", deliveries));
  await requests.send(deliveringInput("expired", deliveries));
  await expect(requests.send(lostInput("lost"))).rejects.toThrow("agent_request_outcome_unknown");

  expect(deliveries).toEqual(["expired"]);
  expect(await readdir(directory)).toEqual(["agent-requests.migrated"]);
});

test("receipt lookups and pruning use their indexes", async () => {
  const { directory } = await fixture();
  const database = openTestReceiptDatabase();
  const queries: RecordedQuery[] = [];
  const requests = new MessageReceipts({
    database: recordQueries(database, queries),
    legacyDirectory: path.join(directory, "agent-requests"),
    logger: createTestLogger(),
  });
  await requests.send(deliveringInput("done", []));
  requests.close();
  expect(planFor(database, queries, "SELECT", "message_receipts")).toContain(
    "sqlite_autoindex_message_receipts_1 (receipt_key=?)",
  );
  expect(planFor(database, queries, "DELETE", "message_receipts")).toContain(
    "idx_message_receipts_prune",
  );
});
