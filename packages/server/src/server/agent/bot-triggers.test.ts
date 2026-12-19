import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import pino from "pino";
import type { BotTriggerInput } from "@getpaseo/protocol/messages";
import {
  BotTriggerService,
  matchesTriggerGlob,
  renderTriggerPrompt,
  type BotTriggerFireTarget,
} from "./bot-triggers.js";

let home: string;
let watchDir: string;
const fired: BotTriggerFireTarget[] = [];
const fireErrors: Error[] = [];
const activeServices: BotTriggerService[] = [];

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "paseo-bot-triggers-"));
  watchDir = await mkdtemp(path.join(tmpdir(), "paseo-bot-watch-"));
  fired.length = 0;
  fireErrors.length = 0;
  activeServices.length = 0;
});

afterEach(async () => {
  // A failed assertion can skip the test's own dispose; stop every watch before teardown.
  await Promise.allSettled(activeServices.map((triggers) => triggers.dispose()));
  const { rm } = await import("node:fs/promises");
  await rm(home, { recursive: true, force: true });
  await rm(watchDir, { recursive: true, force: true });
});

function service(): BotTriggerService {
  const triggers = new BotTriggerService({
    paseoHome: home,
    logger: pino({ level: "silent" }),
    fire: async (target) => {
      const error = fireErrors.shift();
      if (error) throw error;
      fired.push(target);
    },
  });
  activeServices.push(triggers);
  return triggers;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error("Timed out waiting for trigger fire");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Built fresh in each test because watchDir only exists after beforeEach. */
function triggerInput(): BotTriggerInput {
  return {
    botId: "docs-bot",
    watchPath: watchDir,
    promptTemplate: "Review the change at {{path}}",
  };
}

describe("matchesTriggerGlob", () => {
  test("matches every file without a glob", () => {
    expect(matchesTriggerGlob("notes/todo.md", undefined)).toBe(true);
    expect(matchesTriggerGlob("notes/todo.md", "")).toBe(true);
  });

  test("matches simple segment patterns", () => {
    expect(matchesTriggerGlob("report.md", "*.md")).toBe(true);
    expect(matchesTriggerGlob("notes/report.md", "*.md")).toBe(false);
    expect(matchesTriggerGlob("notes/report.md", "**/*.md")).toBe(true);
    expect(matchesTriggerGlob("notes/deep/report.md", "notes/**/*.md")).toBe(true);
    expect(matchesTriggerGlob("notes/deep/report.md", "notes/*.md")).toBe(false);
    expect(matchesTriggerGlob("in/report.txt", "in/report.txt")).toBe(true);
    expect(matchesTriggerGlob("in/report.txt", "other/report.txt")).toBe(false);
    expect(matchesTriggerGlob("video-final.mp4", "video-*.mp4")).toBe(true);
    expect(matchesTriggerGlob("video-draft.mp4", "video-final*.mp4")).toBe(false);
  });
});

describe("renderTriggerPrompt", () => {
  test("substitutes path, file, and name", () => {
    expect(renderTriggerPrompt("Check {{path}}", "reports/summary.md")).toBe(
      "Check reports/summary.md",
    );
    expect(renderTriggerPrompt("File {{file}} and {{name}}", "reports/summary.md")).toBe(
      "File summary.md and summary.md",
    );
  });
});

describe("BotTriggerService", () => {
  test("upsert persists a trigger and returns it with an id", async () => {
    const triggers = service();
    await triggers.start();
    const trigger = await triggers.upsert(triggerInput());

    expect(trigger.id).toMatch(/^trg_/);
    expect(trigger.botId).toBe("docs-bot");
    expect(trigger.watchPath).toBe(watchDir);
    expect(trigger.enabled).toBe(true);
    expect((await triggers.list()).map((entry) => entry.id)).toEqual([trigger.id]);
  });

  test("restores triggers from disk on start", async () => {
    const first = service();
    await first.start();
    const created = await first.upsert({ ...triggerInput(), glob: "*.log" });
    await first.dispose();

    const second = service();
    await second.start();
    expect((await second.list()).map((entry) => entry.id)).toEqual([created.id]);
    expect((await second.list())[0]?.glob).toBe("*.log");
    await second.dispose();
  });

  test("fires the bound Bot with the templated prompt when a matching file changes", async () => {
    const triggers = service();
    await triggers.start();
    await triggers.upsert({ ...triggerInput(), debounceMs: 50, glob: "*.log" });

    await writeFile(path.join(watchDir, "deploy.log"), "changed", "utf8");
    await waitFor(() => fired.length > 0);

    expect(fired[0]).toEqual({
      botId: "docs-bot",
      prompt: "Review the change at deploy.log",
      cwd: watchDir,
    });
    const trigger = (await triggers.list())[0];
    expect(trigger?.lastTriggeredAt).toBeTruthy();
    expect(trigger?.lastError).toBeNull();
    await triggers.dispose();
  });

  test("does not fire for files that do not match the glob", async () => {
    const triggers = service();
    await triggers.start();
    await triggers.upsert({ ...triggerInput(), debounceMs: 50, glob: "*.log" });

    await writeFile(path.join(watchDir, "notes.txt"), "changed", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(fired).toEqual([]);
    expect((await triggers.list())[0]?.lastTriggeredAt).toBeUndefined();
    await triggers.dispose();
  });

  test("records the failure on the trigger when firing throws", async () => {
    const triggers = service();
    await triggers.start();
    await triggers.upsert({ ...triggerInput(), debounceMs: 50 });
    fireErrors.push(new Error("Bot launch failed"));

    await writeFile(path.join(watchDir, "deploy.log"), "changed", "utf8");
    await waitFor(async () => (await triggers.list())[0]?.lastError !== undefined);

    expect(fired).toEqual([]);
    expect((await triggers.list())[0]?.lastError).toBe("Bot launch failed");
    expect((await triggers.list())[0]?.lastTriggeredAt).toBeUndefined();
    await triggers.dispose();
  });

  test("stops watching a deleted trigger", async () => {
    const triggers = service();
    await triggers.start();
    const created = await triggers.upsert({ ...triggerInput(), debounceMs: 50 });

    expect(await triggers.delete(created.id)).toBe(true);
    expect(await triggers.delete(created.id)).toBe(false);

    await writeFile(path.join(watchDir, "deploy.log"), "changed", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fired).toEqual([]);
    await triggers.dispose();
  });

  test("disables a watch when the trigger is upserted disabled", async () => {
    const triggers = service();
    await triggers.start();
    const created = await triggers.upsert({ ...triggerInput(), debounceMs: 50 });
    await triggers.upsert({ ...created, enabled: false });

    await writeFile(path.join(watchDir, "deploy.log"), "changed", "utf8");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(fired).toEqual([]);
    await triggers.dispose();
  });

  test("an enabled watch fires repeatedly for separate changes", async () => {
    const triggers = service();
    await triggers.start();
    await triggers.upsert({ ...triggerInput(), debounceMs: 50 });

    await writeFile(path.join(watchDir, "one.log"), "1", "utf8");
    await waitFor(() => fired.length >= 1);
    await writeFile(path.join(watchDir, "two.log"), "2", "utf8");
    await waitFor(() => fired.length >= 2);

    expect(fired.map((target) => target.prompt)).toEqual([
      "Review the change at one.log",
      "Review the change at two.log",
    ]);
    await triggers.dispose();
  });

  test("watching a missing directory records the error without crashing start", async () => {
    const triggers = service();
    await triggers.start();
    const created = await triggers.upsert({
      ...triggerInput(),
      watchPath: path.join(home, "missing-dir"),
      enabled: true,
    });
    await triggers.dispose();

    expect(created.id).toMatch(/^trg_/);
    const second = service();
    await second.start();
    const restored = (await second.list())[0];
    expect(restored?.lastError).toContain("Cannot watch");
    await second.dispose();
  });
});
