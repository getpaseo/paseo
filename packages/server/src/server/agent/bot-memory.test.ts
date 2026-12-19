import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { BotMemoryStore, formatMemoryContent, NO_PROJECT_MEMORY_KEY } from "./bot-memory.js";

let home: string;
let clock: Date;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-bot-memory-"));
  clock = new Date("2026-12-19T00:00:00.000Z");
});

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await rm(home, { recursive: true, force: true });
});

function store(): BotMemoryStore {
  return new BotMemoryStore(home, { now: () => clock });
}

describe("BotMemoryStore", () => {
  test("reads empty for a Bot and project that never wrote memory", async () => {
    expect(await store().read("docs-bot", "prj_1")).toEqual({ content: "", updatedAt: null });
  });

  test("persists markdown per (botId, projectId) under the paseo home", async () => {
    const memory = store();
    const updatedAt = await memory.write("docs-bot", "prj_1", "# Style\nShort sentences.");
    const record = await memory.read("docs-bot", "prj_1");

    expect(updatedAt).toEqual(clock);
    expect(record.content).toContain("# Style\nShort sentences.");
    expect(record.updatedAt).toBe(clock.toISOString());

    const file = path.join(home, "bot-memory", "docs-bot", "prj_1.md");
    expect((await readFile(file, "utf8")).startsWith("<!-- paseo-updated-at:")).toBe(true);
  });

  test("keys a Bot without a project under no-project", async () => {
    const memory = store();
    await memory.write("docs-bot", undefined, "Host-wide notes.");

    const record = await memory.read("docs-bot");
    expect(record.content).toContain("Host-wide notes.");
    await expect(
      readFile(path.join(home, "bot-memory", "docs-bot", `${NO_PROJECT_MEMORY_KEY}.md`), "utf8"),
    ).resolves.toContain("Host-wide notes.");
  });

  test("isolates memory between Bots and between projects", async () => {
    const memory = store();
    await memory.write("docs-bot", "prj_1", "Docs one.");
    await memory.write("docs-bot", "prj_2", "Docs two.");
    await memory.write("review-bot", "prj_1", "Review one.");

    expect((await memory.read("docs-bot", "prj_1")).content).toContain("Docs one.");
    expect((await memory.read("docs-bot", "prj_2")).content).toContain("Docs two.");
    expect((await memory.read("review-bot", "prj_1")).content).toContain("Review one.");
  });

  test("rejects ids that would escape the memory directory", async () => {
    const memory = store();
    await expect(memory.read("../config", "prj_1")).rejects.toThrow(/Invalid memory key/);
    await expect(memory.write("docs-bot", "../../config", "x")).rejects.toThrow(
      /Invalid memory key/,
    );
  });

  test("overwrites prior memory and refreshes the timestamp", async () => {
    const memory = store();
    await memory.write("docs-bot", "prj_1", "First");
    clock = new Date("2026-12-20T00:00:00.000Z");
    await memory.write("docs-bot", "prj_1", "Second");

    const record = await memory.read("docs-bot", "prj_1");
    expect(record.content).toContain("Second");
    expect(record.updatedAt).toBe("2026-12-20T00:00:00.000Z");
  });
});

describe("formatMemoryContent", () => {
  test("stamps the content and replaces an existing stamp line", () => {
    const stamped = formatMemoryContent("Body.", new Date("2026-12-19T00:00:00.000Z"));
    expect(stamped).toBe("<!-- paseo-updated-at:2026-12-19T00:00:00.000Z -->\nBody.");

    const restamped = formatMemoryContent(stamped, new Date("2026-12-20T00:00:00.000Z"));
    expect(restamped).toBe("<!-- paseo-updated-at:2026-12-20T00:00:00.000Z -->\nBody.");
  });
});
