import { expect, test, vi } from "vitest";
import { createGptVoiceDelegationHandler } from "./gpt-live.js";

function delegation(id: string, text: string) {
  return {
    type: "delegation.created",
    item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text }] },
  };
}

test("serializes distinct delegations and ignores repeats", async () => {
  let finishFirst!: (text: string) => void;
  const firstResult = new Promise<string>((resolve) => {
    finishFirst = resolve;
  });
  const delegate = vi.fn().mockReturnValueOnce(firstResult).mockResolvedValueOnce("second result");
  const send = vi.fn();
  const { receive } = createGptVoiceDelegationHandler(delegate, send);
  const first = receive(delegation("1", "first request"));
  const second = receive(delegation("2", "second request"));
  receive(delegation("1", "first request"));
  await Promise.resolve();
  expect(delegate).toHaveBeenCalledTimes(1);
  finishFirst("first result");
  await Promise.all([first, second]);
  expect(delegate).toHaveBeenCalledTimes(2);
  const messages = send.mock.calls.map(([message]) => JSON.parse(message));
  expect(
    messages
      .filter((message) => message.channel === "speakable")
      .map((message) => message.delegation_item_id),
  ).toEqual(["1", "2"]);
});

test("does not dispatch queued work after the call is aborted", async () => {
  let finishFirst!: (text: string) => void;
  const firstResult = new Promise<string>((resolve) => {
    finishFirst = resolve;
  });
  const delegate = vi.fn().mockReturnValue(firstResult);
  const controller = new AbortController();
  const { receive } = createGptVoiceDelegationHandler(delegate, vi.fn(), controller.signal);
  const first = receive(delegation("1", "first request"));
  const second = receive(delegation("2", "second request"));
  await Promise.resolve();
  expect(delegate).toHaveBeenCalledTimes(1);
  controller.abort();
  finishFirst("done");
  await Promise.all([first, second]);
  expect(delegate).toHaveBeenCalledTimes(1);
});

test("a confirmed cancellation releases fresh work before the old result reader settles", async () => {
  const { promise: oldResult, resolve: finishOld } = Promise.withResolvers<string>();
  const { promise: interrupted, resolve: confirmInterrupt } = Promise.withResolvers<void>();
  const interrupt = vi.fn(() => interrupted);
  const delegate = vi.fn().mockReturnValueOnce(oldResult).mockResolvedValueOnce("next result");
  const send = vi.fn();
  const { receive, cancelPendingWork } = createGptVoiceDelegationHandler(delegate, send);
  const first = receive(delegation("active", "active work"));
  const queued = receive(delegation("old", "queued work"));
  await Promise.resolve();

  const canceled = cancelPendingWork(interrupt);
  const next = receive(delegation("next", "new work"));
  expect(cancelPendingWork(interrupt)).toBe(canceled);
  await Promise.resolve();
  expect(interrupt).toHaveBeenCalledTimes(1);
  expect(delegate).toHaveBeenCalledTimes(1);
  expect(delegate.mock.calls[0][2].aborted).toBe(true);
  confirmInterrupt();
  await next;

  finishOld("stale result");
  await Promise.all([first, queued]);
  expect(delegate.mock.calls.map(([prompt]) => prompt)).toEqual(["active work", "new work"]);
  const messages = send.mock.calls.map(([message]) => JSON.parse(message));
  expect(
    messages
      .filter(({ content }) => content[0].text === "This request was canceled.")
      .map(({ delegation_item_id }) => delegation_item_id),
  ).toEqual(["active", "old"]);
  expect(messages.filter(({ delegation_item_id }) => delegation_item_id === "next")).toEqual([
    expect.objectContaining({
      channel: "speakable",
      content: [{ type: "input_text", text: "next result" }],
    }),
  ]);
  expect(messages.filter(({ channel }) => channel === "speakable")).toHaveLength(1);
});

test("a refused cancellation does not start new work on an agent that is still busy", async () => {
  const { promise: oldResult, resolve: finishOld } = Promise.withResolvers<string>();
  const delegate = vi.fn().mockReturnValueOnce(oldResult).mockResolvedValueOnce("next result");
  const send = vi.fn();
  const { receive, cancelPendingWork } = createGptVoiceDelegationHandler(delegate, send);
  const first = receive(delegation("active", "active work"));
  await Promise.resolve();

  await expect(
    cancelPendingWork(async () => {
      throw new Error("refused");
    }),
  ).rejects.toThrow("refused");
  const next = receive(delegation("next", "new work"));
  await Promise.resolve();
  expect(delegate).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toContain("could not confirm");

  finishOld("stale result");
  await Promise.all([first, next]);
  expect(delegate.mock.calls.map(([prompt]) => prompt)).toEqual(["active work", "new work"]);
  expect(send.mock.calls.some(([message]) => message.includes("stale result"))).toBe(false);
});
