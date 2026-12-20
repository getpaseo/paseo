import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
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

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "agent-requests-"));
  directories.push(directory);
  return { directory, requests: new MessageReceipts(directory) };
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
  await new MessageReceipts(directory).send(input);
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
  await expect(new MessageReceipts(directory).send(input)).rejects.toThrow(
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
  await new MessageReceipts(directory).send(input);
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
  await new MessageReceipts(directory).send(input);
  expect(attempts).toBe(2);

  // Once the queue completes delivery, retries observe the completed receipt.
  await requests.complete({
    agentId: "agent",
    messageId: "deferred",
    fingerprint: fingerprintRequest(request),
  });
  await new MessageReceipts(directory).send(input);
  expect(attempts).toBe(2);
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
