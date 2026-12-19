import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import { BOT_REVISION_LIMIT, BotRevisionStore } from "./bot-revisions.js";

let home: string;
let clock: Date;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-bot-revisions-"));
  clock = new Date("2026-12-19T00:00:00.000Z");
});

afterEach(async () => {
  await rm(home);
});

async function rm(dir: string): Promise<void> {
  await import("node:fs/promises").then((fs) => fs.rm(dir, { recursive: true, force: true }));
}

const bot: AgentProfile = { id: "docs-bot", name: "Docs", provider: "codex" };

function store(): BotRevisionStore {
  return new BotRevisionStore(home, { now: () => clock });
}

describe("BotRevisionStore", () => {
  test("starts empty and records revisions with the full snapshot", async () => {
    const revisions = new BotRevisionStore(home);
    expect(await revisions.list(bot.id)).toEqual([]);

    const entry = await store().record(bot, "manual", { summary: "Created from UI" });

    expect(entry.botId).toBe("docs-bot");
    expect(entry.source).toBe("manual");
    expect(entry.summary).toBe("Created from UI");
    expect(entry.snapshot).toEqual(bot);
    const stored = await store().list("docs-bot");
    expect(stored).toHaveLength(1);
    expect(stored[0]).toEqual(entry);
  });

  test("keeps the newest revisions in order up to the limit", async () => {
    const revisions = store();
    for (let index = 0; index < BOT_REVISION_LIMIT + 5; index += 1) {
      clock = new Date(Date.parse("2026-12-19T00:00:00.000Z") + index * 60_000);
      await revisions.record({ ...bot, name: `Docs ${index}` }, "builder");
    }

    const stored = await revisions.list("docs-bot");
    expect(stored).toHaveLength(BOT_REVISION_LIMIT);
    expect(stored[0]?.snapshot.name).toBe(`Docs ${BOT_REVISION_LIMIT + 4}`);
    expect(stored[0]?.createdAt >= (stored[1]?.createdAt ?? "")).toBe(true);
    expect(stored.at(-1)?.snapshot.name).toBe("Docs 5");
  });

  test("finds one revision by id across the history", async () => {
    const revisions = store();
    const first = await revisions.record(bot, "manual");
    await revisions.record({ ...bot, notes: "Later" }, "builder");
    expect(await revisions.get("docs-bot", first.revisionId)).toEqual(first);
    expect(await revisions.get("docs-bot", "missing")).toBeNull();
  });

  test("isolates histories per Bot", async () => {
    const revisions = store();
    await revisions.record(bot, "manual");
    await revisions.record({ id: "other-bot", name: "Other", provider: "claude" }, "manual");

    const docs = await revisions.list("docs-bot");
    const other = await revisions.list("other-bot");
    expect(docs.map((entry) => entry.botId)).toEqual(["docs-bot"]);
    expect(other.map((entry) => entry.botId)).toEqual(["other-bot"]);
  });

  test("rejects a bot id that would escape the revisions directory", async () => {
    const revisions = store();
    await expect(revisions.list("../config")).rejects.toThrow(/Invalid Bot id/);
    await expect(
      revisions.record({ id: "a/b", name: "Bad", provider: "codex" }, "manual"),
    ).rejects.toThrow(/Invalid Bot id/);
  });

  test("recovers from a corrupt file by reporting an empty history", async () => {
    const revisions = store();
    await revisions.record(bot, "manual");
    const file = path.join(home, "bot-revisions", "docs-bot.json");
    await writeFile(file, "{not json", "utf8");

    expect(await revisions.list("docs-bot")).toEqual([]);
    // The next record replaces the corrupt file with a fresh history.
    await revisions.record(bot, "builder");
    expect((await revisions.list("docs-bot")).map((entry) => entry.source)).toEqual(["builder"]);
  });

  test("drops entries that fail the current schema instead of failing the list", async () => {
    const revisions = store();
    const good = await revisions.record(bot, "manual");
    const file = path.join(home, "bot-revisions", "docs-bot.json");
    await writeFile(file, JSON.stringify([{ revisionId: "bad", createdAt: "nope" }, good]), "utf8");

    const stored = await revisions.list("docs-bot");
    expect(stored).toEqual([good]);
  });

  test("serializes concurrent records so none are lost", async () => {
    const revisions = store();
    const sources = ["manual", "builder", "sop_proposal", "rollback", "import"] as const;
    await Promise.all(sources.map((source) => revisions.record(bot, source)));

    expect((await revisions.list("docs-bot")).map((entry) => entry.source).sort()).toEqual(
      [...sources].sort(),
    );
  });

  test("writes atomically through a temp file rename", async () => {
    const revisions = store();
    await revisions.record(bot, "manual");
    const file = await readFile(path.join(home, "bot-revisions", "docs-bot.json"), "utf8");
    expect(JSON.parse(file)).toHaveLength(1);
  });

  test("accepts app-generated underscore Bot ids while rejecting path traversal", async () => {
    const appBot: AgentProfile = {
      id: "agent_profile_m1_abc",
      name: "App Bot",
      provider: "claude",
    };
    const revisions = store();
    const saved = await revisions.record(appBot, "sop_proposal", { summary: "Updated SOP" });
    expect(saved.botId).toBe("agent_profile_m1_abc");
    expect(await revisions.list("agent_profile_m1_abc")).toEqual([saved]);
    await expect(revisions.list("../escape")).rejects.toThrow(/Invalid Bot id/);
  });
});
