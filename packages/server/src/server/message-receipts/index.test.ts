import { MessageDeliveryError } from "./outcome.js";
import { createHash } from "node:crypto";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import type { RecordedQuery } from "../test-utils/database.js";
import {
  closeAfterTest,
  createTestMessageReceipts,
  openTestReceiptDatabase,
  planFor,
  recordQueries,
} from "../test-utils/receipt-stores.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { fingerprintRequest, MessageReceipts } from "./index.js";

afterEach(() => {
  vi.useRealTimers();
});

test("status reconciles a host queue entry and completed receipt without dispatch", async () => {
  const directory = await createTempDir("status-recovery-");
  const { requests, shutDown } = startDaemon(directory);
  const request = { prompt: "queued" };
  const fingerprint = fingerprintRequest(request);
  let queued: string | undefined;
  const input = {
    agentId: "agent",
    messageId: "status",
    request,
    queuedFingerprint: async () => queued,
  };
  expect(await requests.getStatus(input)).toEqual({ status: "unknown" });
  queued = "different";
  await expect(requests.getStatus(input)).rejects.toThrow("agent_request_key_conflict");
  queued = fingerprint;
  expect(await requests.getStatus(input)).toEqual({ status: "accepted", deliveryStatus: "queued" });
  queued = undefined;
  expect(await requests.getStatus(input)).toEqual({ status: "unknown" });
  await requests.complete({ ...input, fingerprint });
  shutDown();
  expect(
    await startDaemon(directory).requests.getStatus({
      ...input,
      queuedFingerprint: async () => {
        throw Error("must not inspect queue");
      },
    }),
  ).toEqual({ status: "accepted" });
});
async function fixture() {
  const directory = await createTempDir("agent-requests-");
  return { directory, requests: createTestMessageReceipts(directory) };
}

/** Receipts in a database file, which `shutDown` closes so the next call reads it from disk. */
function startDaemon(directory: string) {
  const database = openTestReceiptDatabase(path.join(directory, "paseo.db"));
  const requests = closeAfterTest(
    new MessageReceipts({
      database,
      legacyDirectory: path.join(directory, "agent-requests"),
      logger: createTestLogger(),
    }),
  );
  function shutDown(): void {
    requests.close();
    database.close();
  }
  return { requests, shutDown };
}

test("message retries survive a restart without submitting twice", async () => {
  const directory = await createTempDir("agent-requests-");
  const daemon = startDaemon(directory);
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
  await Promise.all([daemon.requests.send(input), daemon.requests.send(input)]);
  daemon.shutDown();
  const restarted = startDaemon(directory);
  await restarted.requests.send(input);
  expect(deliveries).toBe(1);
  await restarted.requests.send({ ...input, agentId: "another" });
  expect(deliveries).toBe(2);
});

test("ambiguous provider delivery is never blindly replayed after restart", async () => {
  const directory = await createTempDir("agent-requests-");
  const daemon = startDaemon(directory);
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
  await expect(daemon.requests.send(input)).rejects.toThrow("connection lost");
  daemon.shutDown();
  await expect(startDaemon(directory).requests.send(input)).rejects.toThrow(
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
  expect(planFor(database, queries, "SELECT", "message_receipts")).toMatch(
    /SEARCH message_receipts USING/,
  );
  expect(planFor(database, queries, "DELETE", "message_receipts")).toContain(
    "idx_message_receipts_prune",
  );
});

test("a refused start remains retryable after restart and newer evidence takes precedence", async () => {
  const directory = await createTempDir("refused-start-");
  const first = startDaemon(directory);
  const input = {
    agentId: "agent",
    messageId: "refused",
    request: { prompt: "first" },
    queuedFingerprint: async () => undefined,
  };
  await expect(
    first.requests.send({
      ...input,
      send: async () => {
        throw new MessageDeliveryError({ outcome: "not_submitted", message: "Not ready" });
      },
    }),
  ).rejects.toThrow("Not ready");
  first.shutDown();
  const second = startDaemon(directory);
  expect(await second.requests.getStatus(input)).toMatchObject({
    status: "rejected",
    failure: { outcome: "not_submitted" },
  });
  await expect(
    second.requests.getStatus({ ...input, request: { prompt: "different" } }),
  ).rejects.toThrow("agent_request_key_conflict");
  await second.requests.send({
    ...input,
    send: async (before) => {
      await before();
    },
  });
  expect(await second.requests.getStatus(input)).toEqual({ status: "accepted" });
});

test("status rechecks the identity of any receipt stored during a queue lookup", async () => {
  const { requests } = await fixture();
  const input = { agentId: "agent", messageId: "concurrent", request: { prompt: "first" } };
  await expect(
    requests.getStatus({
      ...input,
      queuedFingerprint: async () => {
        await requests.complete({ ...input, fingerprint: "different" });
        return undefined;
      },
    }),
  ).rejects.toThrow("agent_request_key_conflict");
});

test("late provider admission confirms the original request across a restart", async () => {
  const directory = await createTempDir("late-start-");
  const first = startDaemon(directory);
  const input = {
    agentId: "agent",
    messageId: "late",
    request: { prompt: "first" },
    queuedFingerprint: async () => undefined,
  };
  let accepted!: () => void;
  await expect(
    first.requests.send({
      ...input,
      send: async (before, confirm) => {
        await before();
        accepted = confirm;
        throw new Error("disconnected");
      },
    }),
  ).rejects.toThrow("disconnected");
  expect(await first.requests.getStatus(input)).toEqual({ status: "unknown" });
  accepted();
  first.shutDown();
  const second = startDaemon(directory);
  expect(await second.requests.getStatus(input)).toEqual({ status: "accepted" });
  await second.requests.send({
    ...input,
    send: async () => {
      throw new Error("duplicate");
    },
  });
});

test("a refused attempt cannot acknowledge a later pending retry", async () => {
  const { requests } = await fixture();
  const input = {
    agentId: "agent",
    messageId: "same-id",
    request: { prompt: "first" },
    queuedFingerprint: async () => undefined,
  };
  let stale!: () => void;
  await expect(
    requests.send({
      ...input,
      send: async (before, confirm) => {
        await before();
        stale = confirm;
        throw new MessageDeliveryError({ outcome: "not_submitted", message: "Refused" });
      },
    }),
  ).rejects.toThrow("Refused");
  await expect(
    requests.send({
      ...input,
      send: async (before) => {
        await before();
        throw new Error("disconnected");
      },
    }),
  ).rejects.toThrow("disconnected");
  stale();
  expect(await requests.getStatus(input)).toEqual({ status: "unknown" });
});
