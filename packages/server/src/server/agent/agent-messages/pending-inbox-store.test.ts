import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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

  test("writes a private file in a private directory", () => {
    const nested = join(directory, "agent-messages");
    new PendingInboxStore(nested, vi.fn()).save([]);
    if (process.platform === "win32") return;
    expect(statSync(nested).mode & 0o777).toBe(0o700);
    expect(statSync(join(nested, "pending-inboxes.json")).mode & 0o777).toBe(0o600);
  });

  test("a failed rename throws and leaves no temporary file", () => {
    const store = new PendingInboxStore(directory, vi.fn());
    mkdirSync(file);
    expect(() => store.save([])).toThrow();
    expect(readdirSync(directory)).toEqual(["pending-inboxes.json"]);
  });

  test("moves an oversized file aside without reading it, then saves again", () => {
    const warn = vi.fn();
    const store = new PendingInboxStore(directory, warn, { fileBytes: 64 });
    writeFileSync(file, "x".repeat(65));
    expect(store.load()).toEqual([]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "PendingInboxBudgetError" }),
      "Ignoring oversized pending message file",
    );
    const rejected = join(directory, "pending-inboxes.rejected.json");
    expect(existsSync(file)).toBe(false);
    expect(statSync(rejected).size).toBe(65);
    store.save([]);
    expect(readFileSync(file, "utf8")).toBe("[]");
  });

  test("skips rows past the row budgets on load", () => {
    const row = (recipientId: string, messageId: string) => ({
      recipientId,
      messageId,
      prompt: "x",
      admittedAt: "2026-11-29T12:00:00.000Z",
    });
    writeFileSync(file, JSON.stringify([row("a", "1"), row("a", "2"), row("b", "3")]));
    const warn = vi.fn();
    const store = new PendingInboxStore(directory, warn, { rowsPerRecipient: 1 });
    expect(store.load().map(({ messageId }) => messageId)).toEqual(["1", "3"]);
    expect(warn).toHaveBeenCalledOnce();
  });

  test("replaces its own set-aside snapshot but keeps one left by an earlier run", () => {
    const stale = join(directory, "pending-inboxes.stale.json");
    const running = new PendingInboxStore(directory, vi.fn());
    running.save([]);
    expect(running.setAsideSnapshot()).toBe(true);
    running.save([]);
    expect(existsSync(stale)).toBe(false);

    expect(running.setAsideSnapshot()).toBe(true);
    const warn = vi.fn();
    const restarted = new PendingInboxStore(directory, warn);
    expect(restarted.load()).toEqual([]);
    restarted.save([]);
    expect(existsSync(stale)).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });
});
