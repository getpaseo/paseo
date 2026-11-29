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
  const asideFiles = (kind: "stale" | "rejected") =>
    readdirSync(directory)
      .filter((name) => name.startsWith(`pending-inboxes.${kind}.`))
      .sort()
      .map((name) => join(directory, name));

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

  test("restores each prompt block with the fields that set attachments apart", () => {
    const prompt = [
      { type: "text" as const, text: "typed" },
      { type: "image" as const, data: "aGk=", mimeType: "image/png" },
      {
        type: "text" as const,
        mimeType: "text/plain" as const,
        contextKind: "chat_history",
        title: "Earlier chat",
        text: "attached body",
        externalResource: {
          provider: "tracker",
          providerLabel: "Tracker",
          resourceType: "ticket",
          id: "1",
          identifier: "T-1",
          title: "Ticket",
          url: "https://example.com/T-1",
        },
      },
    ];
    new PendingInboxStore(directory, vi.fn()).save([
      {
        recipientId: "parent",
        messageId: "first",
        prompt,
        activeTurnBehavior: "queue",
        held: false,
        admittedAt: "2026-11-29T12:00:00.000Z",
      },
    ]);
    const [restored] = new PendingInboxStore(directory, vi.fn()).load();
    expect(restored!.prompt).toStrictEqual(prompt);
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
    expect(existsSync(file)).toBe(false);
    const [rejected] = asideFiles("rejected");
    expect(statSync(rejected!).size).toBe(65);

    writeFileSync(file, "y".repeat(66));
    expect(store.load()).toEqual([]);
    expect(asideFiles("rejected").map((path) => statSync(path).size)).toEqual([65, 66]);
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
    const running = new PendingInboxStore(directory, vi.fn());
    running.save([]);
    expect(running.setAsideSnapshot()).toBe(true);
    running.save([]);
    expect(asideFiles("stale")).toEqual([]);

    expect(running.setAsideSnapshot()).toBe(true);
    const warn = vi.fn();
    const restarted = new PendingInboxStore(directory, warn);
    expect(restarted.load()).toEqual([]);
    restarted.save([]);
    expect(asideFiles("stale")).toHaveLength(1);
    expect(warn).toHaveBeenCalledOnce();
  });

  test("a later run's failed write and recovery leave an earlier run's stale file alone", () => {
    // The same millisecond for both set-asides: the names must still differ.
    vi.useFakeTimers({ now: new Date("2026-11-29T12:00:00.000Z") });
    try {
      const row = (messageId: string) => ({
        recipientId: "parent",
        messageId,
        prompt: "x",
        activeTurnBehavior: "queue" as const,
        held: false,
        admittedAt: "2026-11-29T12:00:00.000Z",
      });
      const first = new PendingInboxStore(directory, vi.fn());
      first.save([row("first-run")]);
      first.setAsideSnapshot();
      const [earlier] = asideFiles("stale");
      const kept = readFileSync(earlier!, "utf8");

      const second = new PendingInboxStore(directory, vi.fn());
      second.save([row("second-run")]);
      expect(second.setAsideSnapshot()).toBe(true);
      expect(asideFiles("stale")).toHaveLength(2);
      expect(readFileSync(earlier!, "utf8")).toBe(kept);

      second.save([]);
      expect(asideFiles("stale")).toEqual([earlier]);
      expect(readFileSync(earlier!, "utf8")).toBe(kept);
    } finally {
      vi.useRealTimers();
    }
  });

  test("drops the oldest quarantined rows until the file fits", () => {
    const row = (messageId: string) => ({
      recipientId: "parent",
      messageId,
      prompt: "é".repeat(50),
      activeTurnBehavior: "queue" as const,
      held: false,
      admittedAt: "2026-11-29T12:00:00.000Z",
    });
    const rows = [row("1"), row("2"), row("3")];
    const fileBytes = Buffer.byteLength(JSON.stringify(rows.slice(1)));
    const path = join(directory, "pending-inboxes.quarantine.json");
    new PendingInboxStore(directory, vi.fn(), { fileBytes }).quarantine(rows);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(rows.slice(1)));
    new PendingInboxStore(directory, vi.fn(), { fileBytes: fileBytes - 1 }).quarantine(rows);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(rows.slice(2)));
  });
});
