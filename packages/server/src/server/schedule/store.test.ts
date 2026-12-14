import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { ScheduleStore } from "./store.js";

describe("ScheduleStore", () => {
  let tempDir: string;
  let store: ScheduleStore;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "schedule-store-test-"));
    store = new ScheduleStore(tempDir, createTestLogger());
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test("creates and reloads schedules from disk", async () => {
    const created = await store.create({
      name: "Morning summary",
      prompt: "Summarize new commits",
      cadence: { type: "every", everyMs: 60_000 },
      target: {
        type: "new-agent",
        config: {
          provider: "claude",
          cwd: tempDir,
        },
      },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:01:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    });

    const reloaded = new ScheduleStore(tempDir, createTestLogger());
    const listed = await reloaded.list();

    expect(created.id).toHaveLength(8);
    expect(listed).toEqual([created]);
  });

  test("reports an invalid schedule file once while it stays invalid, by name, and lists the rest", async () => {
    const created = await store.create({
      name: "Morning summary",
      prompt: "Summarize new commits",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "new-agent", config: { provider: "claude", cwd: tempDir } },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:01:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    });
    await writeFile(join(tempDir, "notes.json"), JSON.stringify({ hello: "world" }));
    const logLines: Array<{ msg: string; filePath?: string }> = [];
    const logger = pino(
      { level: "error" },
      new Writable({
        write(chunk, _encoding, callback) {
          logLines.push(JSON.parse(chunk.toString("utf8")));
          callback();
        },
      }),
    );
    const reloaded = new ScheduleStore(tempDir, logger);

    expect(await reloaded.list()).toEqual([created]);
    expect(await reloaded.list()).toEqual([created]);
    await rm(join(tempDir, "notes.json"));
    expect(await reloaded.list()).toEqual([created]);
    await writeFile(join(tempDir, "notes.json"), "{ not json");
    expect(await reloaded.list()).toEqual([created]);

    const skipped = {
      msg: "Skipping invalid schedule file",
      filePath: join(tempDir, "notes.json"),
    };
    expect(logLines.map(({ msg, filePath }) => ({ msg, filePath }))).toEqual([skipped, skipped]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails the listing when a schedule file cannot be read",
    async () => {
      await writeFile(join(tempDir, "unreadable.json"), "{}");
      await chmod(join(tempDir, "unreadable.json"), 0o000);

      await expect(store.list()).rejects.toMatchObject({ code: "EACCES" });
    },
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "lists an unchanged schedule file without reading it again",
    async () => {
      const created = await store.create({
        name: "Finished one-shot",
        prompt: "Summarize new commits",
        cadence: { type: "every", everyMs: 60_000 },
        target: { type: "new-agent", config: { provider: "claude", cwd: tempDir } },
        status: "completed",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        nextRunAt: null,
        lastRunAt: "2026-01-01T00:01:00.000Z",
        pausedAt: null,
        expiresAt: null,
        maxRuns: 1,
        runs: [],
      });
      expect(await store.list()).toEqual([created]);

      await chmod(join(tempDir, `${created.id}.json`), 0o000);

      expect(await store.list()).toEqual([created]);
    },
  );

  test("lists the new content of a schedule file that was rewritten or removed", async () => {
    const created = await store.create({
      name: "before",
      prompt: "before",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "new-agent", config: { provider: "claude", cwd: tempDir } },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:01:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    });
    expect(await store.list()).toEqual([created]);

    const other = new ScheduleStore(tempDir, createTestLogger());
    const updated = await other.update(created.id, (schedule) => ({ ...schedule, name: "after" }));
    expect(await store.list()).toEqual([updated]);

    await other.delete(created.id);
    expect(await store.list()).toEqual([]);
  });

  test("lists copies, so callers cannot change what the next listing returns", async () => {
    const created = await store.create({
      name: "Morning summary",
      prompt: "Summarize new commits",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "new-agent", config: { provider: "claude", cwd: tempDir } },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:01:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    });

    const [first] = await store.list();
    first.name = "mutated";
    first.runs.push({ id: "x" } as never);

    expect(await store.list()).toEqual([created]);
  });

  test("update round-trips an updated schedule to disk", async () => {
    const created = await store.create({
      name: "before",
      prompt: "before",
      cadence: { type: "every", everyMs: 60_000 },
      target: {
        type: "new-agent",
        config: { provider: "claude", cwd: tempDir },
      },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:01:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    });

    const updated = {
      ...created,
      name: "after",
      prompt: "after",
      cadence: { type: "cron" as const, expression: "0 9 * * *" },
      target: {
        type: "new-agent" as const,
        config: { provider: "codex", cwd: "/elsewhere", modeId: "full-access" },
      },
      nextRunAt: "2026-01-01T09:00:00.000Z",
      updatedAt: "2026-01-01T00:00:30.000Z",
    };
    await store.update(created.id, () => updated);

    const reloaded = await new ScheduleStore(tempDir, createTestLogger()).get(created.id);
    expect(reloaded).toEqual(updated);
  });

  test("deletes schedules from disk", async () => {
    const created = await store.create({
      name: null,
      prompt: "Check status",
      cadence: { type: "every", everyMs: 30_000 },
      target: {
        type: "new-agent",
        config: {
          provider: "claude",
          cwd: tempDir,
        },
      },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:00:30.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    });

    await store.delete(created.id);

    expect(await store.get(created.id)).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  test("serializes concurrent updates on one schedule without losing writes", async () => {
    const created = await store.create({
      name: "before",
      prompt: "before",
      cadence: { type: "every", everyMs: 60_000 },
      target: {
        type: "new-agent",
        config: { provider: "claude", cwd: tempDir },
      },
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:01:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    });

    let releaseFirstUpdate: (() => void) | null = null;
    const firstUpdateBlocked = new Promise<void>((resolve) => {
      releaseFirstUpdate = resolve;
    });
    let firstUpdaterEntered: (() => void) | null = null;
    const firstUpdaterStarted = new Promise<void>((resolve) => {
      firstUpdaterEntered = resolve;
    });
    let secondSawRunCount = -1;

    const firstUpdate = store.update(created.id, async (schedule) => {
      firstUpdaterEntered?.();
      await firstUpdateBlocked;
      return {
        ...schedule,
        runs: [
          ...schedule.runs,
          {
            id: "run-1",
            scheduledFor: "2026-01-01T00:01:00.000Z",
            startedAt: "2026-01-01T00:01:00.000Z",
            endedAt: null,
            status: "running" as const,
            agentId: null,
            output: null,
            error: null,
          },
        ],
      };
    });
    await firstUpdaterStarted;

    const secondUpdate = store.update(created.id, (schedule) => {
      secondSawRunCount = schedule.runs.length;
      return {
        ...schedule,
        prompt: "after",
      };
    });

    releaseFirstUpdate?.();
    const [, second] = await Promise.all([firstUpdate, secondUpdate]);

    expect(secondSawRunCount).toBe(1);
    expect(second).toMatchObject({
      prompt: "after",
      runs: [{ id: "run-1" }],
    });
    await expect(
      new ScheduleStore(tempDir, createTestLogger()).get(created.id),
    ).resolves.toMatchObject({
      prompt: "after",
      runs: [{ id: "run-1" }],
    });
  });

  test("revalidates a named target match after waiting for the schedule update queue", async () => {
    class GatedListScheduleStore extends ScheduleStore {
      private listGate: {
        entered: () => void;
        release: Promise<void>;
      } | null = null;

      gateNextList(gate: { entered: () => void; release: Promise<void> }): void {
        this.listGate = gate;
      }

      override async list() {
        const schedules = await super.list();
        const gate = this.listGate;
        if (gate) {
          this.listGate = null;
          gate.entered();
          await gate.release;
        }
        return schedules;
      }
    }

    const gatedStore = new GatedListScheduleStore(tempDir, createTestLogger());
    const target = {
      type: "new-agent" as const,
      config: { provider: "claude" as const, cwd: tempDir },
    };
    const created = await gatedStore.create({
      name: "race",
      prompt: "before",
      cadence: { type: "every", everyMs: 60_000 },
      target,
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:01:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    });

    let releaseCompletion: (() => void) | null = null;
    const completionBlocked = new Promise<void>((resolve) => {
      releaseCompletion = resolve;
    });
    let completionEntered: (() => void) | null = null;
    const completionStarted = new Promise<void>((resolve) => {
      completionEntered = resolve;
    });
    const completeOriginal = gatedStore.update(created.id, async (schedule) => {
      completionEntered?.();
      await completionBlocked;
      return {
        ...schedule,
        status: "completed" as const,
        nextRunAt: null,
        updatedAt: "2026-01-01T00:00:30.000Z",
      };
    });
    await completionStarted;

    let releaseUpsertList: (() => void) | null = null;
    const upsertListBlocked = new Promise<void>((resolve) => {
      releaseUpsertList = resolve;
    });
    let upsertListEntered: (() => void) | null = null;
    const upsertListed = new Promise<void>((resolve) => {
      upsertListEntered = resolve;
    });
    gatedStore.gateNextList({
      entered: () => upsertListEntered?.(),
      release: upsertListBlocked,
    });

    const upsert = gatedStore.upsertByNameAndTarget("race", target, {
      create: () => ({
        name: "race",
        prompt: "after",
        cadence: { type: "every", everyMs: 60_000 },
        target,
        status: "active",
        createdAt: "2026-01-01T00:01:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
        nextRunAt: "2026-01-01T00:02:00.000Z",
        lastRunAt: null,
        pausedAt: null,
        expiresAt: null,
        maxRuns: null,
        runs: [],
      }),
      update: () => {
        throw new Error("stale identity match should not update");
      },
    });

    await upsertListed;
    releaseCompletion?.();
    await completeOriginal;
    releaseUpsertList?.();

    const upserted = await upsert;
    expect(upserted.id).not.toBe(created.id);
    expect(upserted).toMatchObject({
      name: "race",
      prompt: "after",
      status: "active",
    });
    await expect(gatedStore.get(created.id)).resolves.toMatchObject({
      status: "completed",
      prompt: "before",
    });
    expect(await gatedStore.list()).toHaveLength(2);
  });

  test.each(["../sibling", "../config", "a/b", "a\\b", ".", "..", "", "abc\0def", "foo.bar"])(
    "rejects invalid schedule id %j across get, update, and delete without touching parent files",
    async (invalidId) => {
      const schedulesDir = join(tempDir, "schedules");
      const scopedStore = new ScheduleStore(schedulesDir, createTestLogger());
      const configPath = join(tempDir, "config.json");
      const siblingPath = join(tempDir, "sibling.json");
      const configContent = JSON.stringify({ port: 6767 });
      const siblingContent = JSON.stringify({
        id: "../sibling",
        name: "outside",
        prompt: "do not touch",
        cadence: { type: "every", everyMs: 60_000 },
        target: { type: "new-agent", config: { provider: "claude", cwd: tempDir } },
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        nextRunAt: "2026-01-01T00:01:00.000Z",
        lastRunAt: null,
        pausedAt: null,
        expiresAt: null,
        maxRuns: null,
        runs: [],
      });
      await writeFile(configPath, configContent);
      await writeFile(siblingPath, siblingContent);

      await expect(scopedStore.get(invalidId)).rejects.toThrow(/invalid schedule id/i);
      await expect(
        scopedStore.update(invalidId, (schedule) => ({ ...schedule, prompt: "mutated" })),
      ).rejects.toThrow(/invalid schedule id/i);
      await expect(scopedStore.delete(invalidId)).rejects.toThrow(/invalid schedule id/i);

      expect(await readFile(configPath, "utf-8")).toBe(configContent);
      expect(await readFile(siblingPath, "utf-8")).toBe(siblingContent);
    },
  );

  test("ignores persisted schedule files with invalid ids during list and upsertByNameAndTarget", async () => {
    const schedulesDir = join(tempDir, "schedules");
    const scopedStore = new ScheduleStore(schedulesDir, createTestLogger());
    const siblingPath = join(tempDir, "sibling.json");
    const siblingContent = JSON.stringify({ hello: "outside" });
    await writeFile(siblingPath, siblingContent);

    const target = {
      type: "new-agent" as const,
      config: { provider: "claude" as const, cwd: tempDir },
    };
    const scheduleWithInvalidId = {
      id: "../sibling",
      name: "poisoned",
      prompt: "before",
      cadence: { type: "every" as const, everyMs: 60_000 },
      target,
      status: "active" as const,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-01T00:01:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    };
    await scopedStore.list();
    await writeFile(join(schedulesDir, "poisoned.json"), JSON.stringify(scheduleWithInvalidId));

    expect(await scopedStore.list()).toEqual([]);

    const upserted = await scopedStore.upsertByNameAndTarget("poisoned", target, {
      create: () => ({
        name: "poisoned",
        prompt: "safe",
        cadence: { type: "every", everyMs: 60_000 },
        target,
        status: "active",
        createdAt: "2026-01-01T00:02:00.000Z",
        updatedAt: "2026-01-01T00:02:00.000Z",
        nextRunAt: "2026-01-01T00:03:00.000Z",
        lastRunAt: null,
        pausedAt: null,
        expiresAt: null,
        maxRuns: null,
        runs: [],
      }),
      update: () => {
        throw new Error("should not update schedule with invalid id");
      },
    });

    expect(upserted.id).toMatch(/^[0-9a-f]{8}$/);
    expect(await readFile(siblingPath, "utf-8")).toBe(siblingContent);
  });

  test.each(["deadbeef", "schedule-1", "my_schedule_2", "00000000-0000-0000-0000-000000000322"])(
    "allows legitimate schedule id format %s across get, update, and delete",
    async (validId) => {
      const schedulesDir = join(tempDir, "schedules");
      const scopedStore = new ScheduleStore(schedulesDir, createTestLogger());
      await scopedStore.list();
      const record = {
        id: validId,
        name: "legacy",
        prompt: "before",
        cadence: { type: "every" as const, everyMs: 60_000 },
        target: {
          type: "new-agent" as const,
          config: { provider: "claude" as const, cwd: tempDir },
        },
        status: "active" as const,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        nextRunAt: "2026-01-01T00:01:00.000Z",
        lastRunAt: null,
        pausedAt: null,
        expiresAt: null,
        maxRuns: null,
        runs: [],
      };
      await writeFile(join(schedulesDir, `${validId}.json`), JSON.stringify(record));

      expect(await scopedStore.get(validId)).toEqual(record);
      const updated = await scopedStore.update(validId, (current) => ({
        ...current,
        prompt: "after",
      }));
      expect(updated?.prompt).toBe("after");
      await scopedStore.delete(validId);
      expect(await scopedStore.get(validId)).toBeNull();
    },
  );
});
