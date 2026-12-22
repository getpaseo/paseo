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

function baselineDigest(value: unknown): string {
  return createHash("sha256")
    .update(
      JSON.stringify(value, (_key, candidate: unknown) => {
        if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
          return Object.fromEntries(
            Object.entries(candidate).sort(([a], [b]) => a.localeCompare(b)),
          );
        }
        return candidate;
      }),
    )
    .digest("hex");
}

afterEach(() => {
  vi.useRealTimers();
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

test("fingerprintRequest matches baseline SHA-256 digest across primitives, null, undefined, and arrays", () => {
  const sparse: unknown[] = [];
  sparse[2] = "two";
  const arrayWithProp = Object.assign([1, 2], { extra: "ignored" });

  const cases: unknown[] = [
    null,
    true,
    false,
    0,
    -0,
    42,
    -12.345,
    1e21,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "",
    "plain ascii",
    'quotes " and \\ slashes \n\t\r\b\f \u0000\u001f',
    "unicode café 🚀 日本語 \uD800 lone surrogate",
    [],
    [1, "two", true, null, undefined, () => {}, Symbol("s")],
    sparse,
    arrayWithProp,
    [{ z: 1, a: 2 }, [{ b: undefined, a: 1 }, {}]],
    {},
    { only: 1 },
    { a: 1, b: 2, c: 3 },
    { c: 3, a: 1, b: 2 },
    { a: undefined, b: () => {}, c: Symbol("x") },
    { a: undefined, b: 1, c: undefined, d: 2, e: undefined },
  ];

  for (const payload of cases) {
    expect(fingerprintRequest(payload)).toBe(baselineDigest(payload));
  }

  // Key insertion order independence
  expect(fingerprintRequest({ z: { b: 2, a: 1 }, a: [{ y: 2, x: 1 }] })).toBe(
    fingerprintRequest({ a: [{ x: 1, y: 2 }], z: { a: 1, b: 2 } }),
  );
});

test("fingerprintRequest matches baseline SHA-256 digest for toJSON, Unicode keys, array-index keys, and special objects", () => {
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
    z: 1,
    a: 2,
    m: undefined,
  });

  const arrayWithToJSON = Object.assign([1, 2], {
    toJSON(key: string) {
      return { z: key, a: 99 };
    },
  });

  const nestedToJSON = {
    toJSON(key: string) {
      return {
        b: key,
        a: 1,
        toJSON() {
          return "must-not-run-twice";
        },
      };
    },
  };

  const cases: unknown[] = [
    new Date("2026-01-02T03:04:05.678Z"),
    {
      ts: new Date("2026-01-02T03:04:05.678Z"),
      omitMe: { toJSON: () => undefined },
      keepMe: {
        val: 7,
        toJSON(key: string) {
          return { z: this.val, a: key };
        },
      },
      nested: nestedToJSON,
      arr: [
        { toJSON: () => undefined },
        {
          toJSON(key: string) {
            return { idx: key, ok: true };
          },
        },
        arrayWithToJSON,
      ],
    },
    {
      // Unicode keys, case variants, accents, CJK, emoji, and special characters
      é: 1,
      e: 2,
      ä: 3,
      a: 4,
      A: 5,
      B: 6,
      b: 7,
      z: 8,
      ß: 9,
      日本語: 10,
      "🚀": 11,
      'key"with\\quote\n': 12,
      "e\u0301": 13,
    },
    {
      // Array-index keys mixed with non-index numeric-looking and symbolic keys
      "2": "two",
      "10": "ten",
      "1": "one",
      "0": "zero",
      "4294967294": "max-index",
      "4294967295": "not-index",
      "01": "leading-zero",
      "-1": "negative",
      "!": "bang",
      z: "last",
      a: "first-alpha",
    },
    nullProto,
    new Uint8Array([3, 1, 2]),
    new RegExp("abc"),
    new Map([["a", 1]]),
    new Set([1, 2]),
  ];

  for (const payload of cases) {
    expect(fingerprintRequest(payload)).toBe(baselineDigest(payload));
  }
});

test("fingerprintRequest matches baseline error behavior for top-level undefined and BigInt", () => {
  expect(() => fingerprintRequest(undefined)).toThrow();
  expect(() => fingerprintRequest(1n)).toThrow(TypeError);
});
