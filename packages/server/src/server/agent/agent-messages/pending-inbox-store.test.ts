import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createAgentMessageDelivery } from "./delivery.js";
import { PendingInboxStore } from "./pending-inbox-store.js";

describe("pending inbox store", () => {
  let directory: string;
  let file: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "paseo-pending-inbox-"));
    file = join(directory, "pending-inboxes.json");
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  test.each([undefined, "{invalid JSON"])(
    "starts with an empty inbox when the file contains %s",
    async (content) => {
      if (content !== undefined) writeFileSync(file, content);
      const warn = vi.fn();
      const dispatch = vi.fn(async () => "steered" as const);
      const store = new PendingInboxStore(directory, warn);
      const delivery = createAgentMessageDelivery({
        pendingInboxStore: store,
        dispatch,
        onError: vi.fn(),
      });
      expect(delivery.hasPending("parent")).toBe(false);
      expect(warn).toHaveBeenCalledTimes(content === undefined ? 0 : 1);
      await delivery.enqueue({ recipientId: "parent", prompt: "new message" }).dispatched;
      expect(dispatch).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
      await delivery.close();
    },
  );

  test("skips invalid rows and reads older entries with default fields", () => {
    const warn = vi.fn();
    const store = new PendingInboxStore(directory, warn);
    const entry = {
      recipientId: "parent",
      messageId: "first",
      prompt: "first message",
      admittedAt: "2026-11-29T12:00:00.000Z",
    };
    writeFileSync(
      file,
      JSON.stringify([
        { ...entry, unknownField: "ignored" },
        { ...entry, prompt: [{ type: "unsupported" }] },
        { ...entry, messageId: "second", held: true },
      ]),
    );
    expect(store.load()).toEqual([
      { ...entry, held: false, activeTurnBehavior: "queue" },
      { ...entry, messageId: "second", held: true, activeTurnBehavior: "queue" },
    ]);
    expect(warn).toHaveBeenCalledOnce();
  });
});
