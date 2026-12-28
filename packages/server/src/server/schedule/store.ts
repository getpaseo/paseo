import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Logger } from "pino";
import {
  StoredScheduleSchema,
  type ScheduleSummary,
  type ScheduleTarget,
  type StoredSchedule,
} from "@getpaseo/protocol/schedule/types";

/** Projects a persisted schedule to the wire summary shared across list, sync, and MCP. */
export function toScheduleSummary(schedule: StoredSchedule): ScheduleSummary {
  const { runs: _runs, ...summary } = schedule;
  return summary;
}
import { isPathInsideRoot } from "../../utils/path.js";
import { writeJsonFileAtomic } from "../atomic-file.js";

const SCHEDULE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

export class InvalidScheduleIdError extends Error {
  constructor(id: string) {
    super(`Invalid schedule id: ${JSON.stringify(id)}`);
    this.name = "InvalidScheduleIdError";
  }
}

export function isValidScheduleId(id: string): boolean {
  return typeof id === "string" && SCHEDULE_ID_PATTERN.test(id);
}

function generateScheduleId(): string {
  return randomBytes(4).toString("hex");
}

type ScheduleUpdater = (schedule: StoredSchedule) => StoredSchedule | Promise<StoredSchedule>;

interface ScheduleNameTargetUpsert {
  create: () => Omit<StoredSchedule, "id"> | Promise<Omit<StoredSchedule, "id">>;
  update: ScheduleUpdater;
}

function compareCodeUnits(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeJsonPrimitive(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    return null;
  }
  return value;
}

function jsonObjectsEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  skipKey?: string,
): boolean {
  let leftCount = 0;
  for (const key in left) {
    if (
      key === skipKey ||
      !Object.prototype.hasOwnProperty.call(left, key) ||
      left[key] === undefined
    ) {
      continue;
    }
    leftCount += 1;
    if (!Object.prototype.hasOwnProperty.call(right, key) || right[key] === undefined) {
      return false;
    }
    if (!jsonValuesEqual(left[key], right[key])) {
      return false;
    }
  }
  let rightCount = 0;
  for (const key in right) {
    if (
      key === skipKey ||
      !Object.prototype.hasOwnProperty.call(right, key) ||
      right[key] === undefined
    ) {
      continue;
    }
    rightCount += 1;
    if (rightCount > leftCount) {
      return false;
    }
  }
  return rightCount === leftCount;
}

function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let i = 0; i < left.length; i += 1) {
      if (!jsonValuesEqual(left[i], right[i])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    return jsonObjectsEqual(left, right);
  }
  return normalizeJsonPrimitive(left) === normalizeJsonPrimitive(right);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source)
        .sort()
        .map((key) => [key, canonicalize(source[key])]),
    );
  }
  return value;
}

function normalizeScheduleName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error("Schedule name is required");
  }
  return trimmed;
}

function normalizeOptionalScheduleName(name: string | null): string | null {
  if (name === null) {
    return null;
  }
  const trimmed = name.trim();
  return trimmed ? trimmed : null;
}

function targetIdentity(target: ScheduleTarget): unknown {
  if (target.type === "agent") {
    return {
      type: target.type,
      agentId: target.agentId,
    };
  }

  // Archive on finish decides what happens after a run, not what runs, so a
  // repeated create that only changes it refreshes the existing schedule.
  const { archiveOnFinish: _archiveOnFinish, ...config } = target.config;
  return {
    type: target.type,
    config,
  };
}

function nameTargetIdentityKey(name: string, target: ScheduleTarget): string {
  return JSON.stringify(
    canonicalize({
      name: normalizeScheduleName(name),
      target: targetIdentity(target),
    }),
  );
}

function isSameTarget(left: ScheduleTarget, right: ScheduleTarget): boolean {
  return jsonValuesEqual(left, right);
}

function isSameTargetIdentity(left: ScheduleTarget, right: ScheduleTarget): boolean {
  if (left.type !== right.type) {
    return false;
  }
  if (left.type === "agent" && right.type === "agent") {
    return left.agentId === right.agentId;
  }
  if (left.type !== "agent" && right.type !== "agent") {
    // Archive on finish decides what happens after a run, not what runs, so a
    // repeated create that only changes it refreshes the existing schedule.
    return jsonObjectsEqual(left.config, right.config, "archiveOnFinish");
  }
  return false;
}

function matchesNameAndTarget(
  schedule: StoredSchedule,
  name: string,
  target: ScheduleTarget,
): boolean {
  const scheduleName = normalizeOptionalScheduleName(schedule.name);
  return (
    schedule.status !== "completed" &&
    scheduleName !== null &&
    scheduleName === normalizeScheduleName(name) &&
    isSameTargetIdentity(schedule.target, target)
  );
}

function parseStoredSchedule(
  content: string,
): { success: true; data: StoredSchedule } | { success: false; error: unknown } {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch (error) {
    return { success: false, error };
  }
  const parsed = StoredScheduleSchema.safeParse(json);
  if (!parsed.success) {
    return parsed;
  }
  if (!isValidScheduleId(parsed.data.id)) {
    return { success: false, error: new InvalidScheduleIdError(parsed.data.id) };
  }
  return parsed;
}

async function readScheduleFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export class ScheduleStore {
  private readonly resolvedDir: string;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private readonly schedules = new Map<string, StoredSchedule>();
  private readonly activeIds = new Set<string>();
  private readonly scheduleMutations = new Map<string, Promise<unknown>>();
  private readonly identityMutations = new Map<string, Promise<unknown>>();

  constructor(
    private readonly dir: string,
    private readonly logger: Logger,
    private readonly onChange?: (schedule: StoredSchedule, change: "write" | "delete") => void,
  ) {
    this.resolvedDir = resolve(dir);
  }

  private filePath(id: string): string {
    if (!isValidScheduleId(id)) {
      throw new InvalidScheduleIdError(id);
    }
    const resolvedPath = resolve(this.resolvedDir, `${id}.json`);
    if (
      !isPathInsideRoot(this.resolvedDir, resolvedPath) ||
      dirname(resolvedPath) !== this.resolvedDir ||
      basename(resolvedPath) !== `${id}.json`
    ) {
      throw new InvalidScheduleIdError(id);
    }
    return resolvedPath;
  }

  private trackSchedule(schedule: StoredSchedule): void {
    this.schedules.set(schedule.id, schedule);
    if (schedule.status === "active") {
      this.activeIds.add(schedule.id);
    } else {
      this.activeIds.delete(schedule.id);
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }
    // A failed initial load is retried by the next caller.
    this.loading ??= this.loadFromDisk().finally(() => {
      this.loading = null;
    });
    await this.loading;
  }

  private async loadFromDisk(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const entries = await readdir(this.dir, { withFileTypes: true });
    const files = await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map(async (entry) => {
          const filePath = join(this.dir, entry.name);
          const content = await readScheduleFile(filePath);
          return content === null
            ? null
            : { fileName: entry.name, filePath, parsed: parseStoredSchedule(content) };
        }),
    );

    const schedules = new Map<string, StoredSchedule>();
    for (const file of files) {
      if (!file) {
        continue;
      }
      if (!file.parsed.success) {
        this.logger.error(
          { err: file.parsed.error, filePath: file.filePath },
          "Skipping invalid schedule file",
        );
        continue;
      }
      const expectedFileName = `${file.parsed.data.id}.json`;
      if (file.fileName !== expectedFileName) {
        this.logger.error(
          {
            filePath: file.filePath,
            scheduleId: file.parsed.data.id,
            expectedFileName,
          },
          "Skipping schedule file whose name does not match its id",
        );
        continue;
      }
      schedules.set(file.parsed.data.id, file.parsed.data);
    }

    this.schedules.clear();
    this.activeIds.clear();
    for (const schedule of schedules.values()) {
      this.trackSchedule(schedule);
    }
    this.loaded = true;
  }

  async list(): Promise<StoredSchedule[]> {
    await this.ensureLoaded();
    const schedules: StoredSchedule[] = [];
    for (const schedule of this.schedules.values()) {
      schedules.push(structuredClone(schedule));
    }
    return schedules.sort((left, right) => compareCodeUnits(left.createdAt, right.createdAt));
  }

  async listActive(): Promise<StoredSchedule[]> {
    await this.ensureLoaded();
    const schedules: StoredSchedule[] = [];
    for (const id of this.activeIds) {
      const schedule = this.schedules.get(id);
      if (schedule) {
        schedules.push(structuredClone(schedule));
      }
    }
    return schedules.sort((left, right) => compareCodeUnits(left.createdAt, right.createdAt));
  }

  /** Lists live (`active` and `paused`) agent heartbeats without cloning completed history or runs. */
  async listLiveAgentHeartbeats(): Promise<ScheduleSummary[]> {
    await this.ensureLoaded();
    const heartbeats: ScheduleSummary[] = [];
    for (const schedule of this.schedules.values()) {
      if (schedule.target.type === "agent" && schedule.status !== "completed") {
        heartbeats.push(structuredClone(toScheduleSummary(schedule)));
      }
    }
    return heartbeats;
  }

  async get(id: string): Promise<StoredSchedule | null> {
    this.filePath(id);
    await this.ensureLoaded();
    const schedule = this.schedules.get(id);
    return schedule ? structuredClone(schedule) : null;
  }

  async create(schedule: Omit<StoredSchedule, "id">): Promise<StoredSchedule> {
    const created = StoredScheduleSchema.parse({ ...schedule, id: generateScheduleId() });
    return this.serializeScheduleMutation(created.id, async () => {
      await this.ensureLoaded();
      await this.write(created);
      return structuredClone(created);
    });
  }

  async update(id: string, updater: ScheduleUpdater): Promise<StoredSchedule | null> {
    this.filePath(id);
    return this.serializeScheduleMutation(id, async () => {
      await this.ensureLoaded();
      const existing = this.schedules.get(id);
      if (!existing) {
        return null;
      }
      const current = structuredClone(existing);
      const next = await updater(current);
      if (next === current) {
        return current;
      }
      if (next.id !== id) {
        throw new Error(`Schedule update cannot change id: ${id}`);
      }
      const updated = StoredScheduleSchema.parse(next);
      await this.write(updated);
      return structuredClone(updated);
    });
  }

  async upsertByNameAndTarget(
    name: string,
    target: ScheduleTarget,
    options: ScheduleNameTargetUpsert,
  ): Promise<StoredSchedule> {
    const identity = nameTargetIdentityKey(name, target);
    return this.serializeIdentityMutation(identity, async () => {
      while (true) {
        const matches = (await this.list()).filter((schedule) =>
          matchesNameAndTarget(schedule, name, target),
        );
        const existing =
          matches.find((schedule) => isSameTarget(schedule.target, target)) ?? matches[0];
        if (!existing) {
          const created = StoredScheduleSchema.parse({
            ...(await options.create()),
            id: generateScheduleId(),
          });
          if (!matchesNameAndTarget(created, name, target)) {
            throw new Error("Created schedule does not match requested identity");
          }
          return this.serializeScheduleMutation(created.id, async () => {
            await this.ensureLoaded();
            await this.write(created);
            return structuredClone(created);
          });
        }

        const updated = await this.updateMatchedSchedule(existing.id, name, target, options.update);
        if (updated) {
          return updated;
        }
      }
    });
  }

  private async write(schedule: StoredSchedule): Promise<void> {
    const filePath = this.filePath(schedule.id);
    const persisted = structuredClone(schedule);
    await writeJsonFileAtomic(filePath, persisted);
    this.trackSchedule(persisted);
    this.onChange?.(structuredClone(persisted), "write");
  }

  async delete(
    id: string,
    assertDeletable?: (schedule: StoredSchedule | null) => void,
  ): Promise<void> {
    const filePath = this.filePath(id);
    await this.serializeScheduleMutation(id, async () => {
      await this.ensureLoaded();
      const existing = this.schedules.get(id);
      const schedule = existing ? structuredClone(existing) : null;
      assertDeletable?.(schedule);
      await rm(filePath, { force: true });
      this.schedules.delete(id);
      this.activeIds.delete(id);
      if (schedule) {
        this.onChange?.(structuredClone(schedule), "delete");
      }
    });
  }

  private async serializeScheduleMutation<T>(
    scheduleId: string,
    mutation: () => Promise<T>,
  ): Promise<T> {
    return this.serializeMutation(this.scheduleMutations, scheduleId, mutation);
  }

  private async serializeIdentityMutation<T>(
    identity: string,
    mutation: () => Promise<T>,
  ): Promise<T> {
    return this.serializeMutation(this.identityMutations, identity, mutation);
  }

  private async serializeMutation<T>(
    promises: Map<string, Promise<unknown>>,
    key: string,
    mutation: () => Promise<T>,
  ): Promise<T> {
    const previous = promises.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(mutation);
    promises.set(key, next);
    try {
      return await next;
    } finally {
      if (promises.get(key) === next) {
        promises.delete(key);
      }
    }
  }

  private async updateMatchedSchedule(
    id: string,
    name: string,
    target: ScheduleTarget,
    updater: ScheduleUpdater,
  ): Promise<StoredSchedule | null> {
    return this.serializeScheduleMutation(id, async () => {
      await this.ensureLoaded();
      const existing = this.schedules.get(id);
      if (!existing || !matchesNameAndTarget(existing, name, target)) {
        return null;
      }
      const current = structuredClone(existing);
      const next = await updater(current);
      if (next.id !== id) {
        throw new Error(`Schedule update cannot change id: ${id}`);
      }
      const updated = StoredScheduleSchema.parse(next);
      if (!matchesNameAndTarget(updated, name, target)) {
        throw new Error("Updated schedule does not match requested identity");
      }
      await this.write(updated);
      return structuredClone(updated);
    });
  }
}
