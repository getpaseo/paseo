import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { fingerprintRequest, MessageReceipts } from "./index.js";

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

test("legacyRequests preserve deduplication and pending ambiguity across daemon upgrades", async () => {
  const { requests, directory } = await fixture();
  let deliveries = 0;

  await requests.send({
    agentId: "agent",
    messageId: "legacy-done",
    request: { prompt: [{ type: "text", text: "hello" }], activeTurnBehavior: "steer" },
    send: async (beforeDispatch) => {
      await beforeDispatch();
      deliveries++;
    },
  });

  await new MessageReceipts(directory).send({
    agentId: "agent",
    messageId: "legacy-done",
    request: { prompt: [{ type: "text", text: "hello" }] },
    legacyRequests: [
      { prompt: [{ type: "text", text: "hello" }], activeTurnBehavior: "interrupt" },
      { prompt: [{ type: "text", text: "hello" }], activeTurnBehavior: "steer" },
      { prompt: [{ type: "text", text: "hello" }], activeTurnBehavior: "queue" },
    ],
    send: async (beforeDispatch) => {
      await beforeDispatch();
      deliveries++;
    },
  });
  expect(deliveries).toBe(1);

  await expect(
    requests.send({
      agentId: "agent",
      messageId: "legacy-pending",
      request: { prompt: [{ type: "text", text: "pending" }], activeTurnBehavior: "interrupt" },
      send: async (beforeDispatch) => {
        await beforeDispatch();
        throw new Error("connection lost");
      },
    }),
  ).rejects.toThrow("connection lost");

  await expect(
    new MessageReceipts(directory).send({
      agentId: "agent",
      messageId: "legacy-pending",
      request: { prompt: [{ type: "text", text: "pending" }] },
      legacyRequests: [
        { prompt: [{ type: "text", text: "pending" }], activeTurnBehavior: "interrupt" },
      ],
      send: async () => {},
    }),
  ).rejects.toThrow("agent_request_outcome_unknown");

  await expect(
    new MessageReceipts(directory).send({
      agentId: "agent",
      messageId: "legacy-done",
      request: { prompt: [{ type: "text", text: "changed" }] },
      legacyRequests: [
        { prompt: [{ type: "text", text: "changed" }], activeTurnBehavior: "steer" },
      ],
      send: async () => {},
    }),
  ).rejects.toThrow("agent_request_key_conflict");
});

test("reconcilePending promotes a pending receipt to completed when history confirms delivery", async () => {
  const { requests, directory } = await fixture();
  let deliveries = 0;
  let deliveredInHistory = false;
  const input = {
    agentId: "agent",
    messageId: "pending-reconcile",
    request: { text: "recover me" },
    reconcilePending: async () => deliveredInHistory,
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

  deliveredInHistory = true;
  await new MessageReceipts(directory).send(input);
  expect(deliveries).toBe(1);

  // Subsequent retries read the promoted completed receipt directly without needing reconcilePending.
  await new MessageReceipts(directory).send({
    ...input,
    reconcilePending: async () => false,
  });
  expect(deliveries).toBe(1);
});
