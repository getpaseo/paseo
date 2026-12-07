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
  const receive = createGptVoiceDelegationHandler(delegate, send);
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
  const receive = createGptVoiceDelegationHandler(delegate, vi.fn(), controller.signal);
  const first = receive(delegation("1", "first request"));
  const second = receive(delegation("2", "second request"));
  await Promise.resolve();
  expect(delegate).toHaveBeenCalledTimes(1);
  controller.abort();
  finishFirst("done");
  await Promise.all([first, second]);
  expect(delegate).toHaveBeenCalledTimes(1);
});
