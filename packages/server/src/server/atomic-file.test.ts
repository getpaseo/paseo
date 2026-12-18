import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { renameWithWindowsRetry, writeFileAtomic, writeJsonFileAtomic } from "./atomic-file.js";

let directory: string;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-atomic-file-"));
});
afterEach(async () => {
  await fs.rm(directory, { recursive: true, force: true });
});

it.each(["EPERM", "EACCES", "EBUSY"])(
  "commits a completed receipt after transient Windows %s replace failures",
  async (code) => {
    const file = path.join(directory, "receipt.json");
    await writeJsonFileAtomic(file, { state: "pending" });
    let failures = 3;
    let elapsed = 0;
    await writeJsonFileAtomic(
      file,
      { state: "completed" },
      {
        platform: "win32",
        now: () => elapsed,
        sleep: async (milliseconds) => {
          elapsed += milliseconds;
        },
        rename: async (source, destination) => {
          if (failures-- > 0) {
            expect(JSON.parse(await fs.readFile(destination, "utf8"))).toEqual({
              state: "pending",
            });
            expect(JSON.parse(await fs.readFile(source, "utf8"))).toEqual({ state: "completed" });
            throw Object.assign(new Error("destination held open"), { code });
          }
          await fs.rename(source, destination);
        },
      },
    );
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ state: "completed" });
    expect(await fs.readdir(directory)).toEqual(["receipt.json"]);
    expect(elapsed).toBeGreaterThan(0);
  },
);

it.each(["EPERM", "EACCES", "EBUSY"])(
  "preserves the previous file and removes the temp file when Windows %s persists",
  async (code) => {
    const file = path.join(directory, "receipt.json");
    await writeJsonFileAtomic(file, { state: "pending" });
    const error = Object.assign(new Error("destination held open"), { code });
    const waits: number[] = [];
    let elapsed = 0;
    const attempts: number[] = [];
    await expect(
      writeJsonFileAtomic(
        file,
        { state: "completed" },
        {
          platform: "win32",
          now: () => elapsed,
          sleep: async (milliseconds) => {
            waits.push(milliseconds);
            elapsed += milliseconds;
          },
          rename: async () => {
            attempts.push(elapsed);
            throw error;
          },
        },
      ),
    ).rejects.toBe(error);
    expect(elapsed).toBe(1000);
    expect(waits.slice(0, 5)).toEqual([10, 20, 40, 80, 100]);
    expect(Math.max(...waits)).toBe(100);
    expect(attempts.every((time) => time < 1000)).toBe(true);
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ state: "pending" });
    expect(await fs.readdir(directory)).toEqual(["receipt.json"]);
  },
);

it.each([
  ["linux", "EPERM"],
  ["darwin", "EACCES"],
  ["linux", "EBUSY"],
  ["win32", "ENOENT"],
  ["win32", "ENOSPC"],
  ["win32", "EXDEV"],
] as const)("does not retry %s %s failures", async (platform, code) => {
  const file = path.join(directory, "receipt.json");
  await writeJsonFileAtomic(file, { state: "pending" });
  const error = Object.assign(new Error("rename failed"), { code });
  let attempts = 0;
  const waits: number[] = [];
  await expect(
    writeFileAtomic(file, "replacement", {
      platform,
      now: () => 0,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
      rename: async () => {
        attempts++;
        throw error;
      },
    }),
  ).rejects.toBe(error);
  expect(attempts).toBe(1);
  expect(waits).toEqual([]);
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ state: "pending" });
  expect(await fs.readdir(directory)).toEqual(["receipt.json"]);
});

it("does not retry after a rename consumes the Windows retry budget", async () => {
  const file = path.join(directory, "receipt.json");
  const error = Object.assign(new Error("slow rename failed"), { code: "EPERM" });
  let elapsed = 0;
  const waits: number[] = [];
  await expect(
    writeFileAtomic(file, "replacement", {
      platform: "win32",
      now: () => elapsed,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
      },
      rename: async () => {
        elapsed += 1000;
        throw error;
      },
    }),
  ).rejects.toBe(error);
  expect(waits).toEqual([]);
  expect(await fs.readdir(directory)).toEqual([]);
});

it("creates parent directories and replaces binary and JSON files through the default runtime", async () => {
  const file = path.join(directory, "nested", "file");
  const bytes = Buffer.from([0, 255, 128, 1]);
  await writeFileAtomic(file, bytes);
  expect(await fs.readFile(file)).toEqual(bytes);
  await writeJsonFileAtomic(file, { state: "completed" });
  expect(await fs.readFile(file, "utf8")).toBe('{\n  "state": "completed"\n}');
  expect(await fs.readdir(path.dirname(file))).toEqual(["file"]);
});

it("flushes and closes the temp file before renaming it into place", async () => {
  const file = path.join(directory, "agent.json");
  const events: string[] = [];

  await writeFileAtomic(file, '{"id":"agent-1"}', {
    open: async (tempPath, flags) => {
      expect(flags).toBe("w");
      events.push("open");
      const realHandle = await fs.open(tempPath, flags);
      return {
        writeFile: async (data, options) => {
          events.push("writeFile");
          await realHandle.writeFile(data, options);
        },
        sync: async () => {
          events.push("sync");
          await realHandle.sync();
        },
        close: async () => {
          events.push("close");
          await realHandle.close();
        },
      };
    },
    rename: async (source, destination) => {
      events.push("rename");
      await fs.rename(source, destination);
    },
  });

  expect(events).toEqual(["open", "writeFile", "sync", "close", "rename"]);
  expect(await fs.readFile(file, "utf8")).toBe('{"id":"agent-1"}');
  expect(await fs.readdir(directory)).toEqual(["agent.json"]);
});

it("writes string, Uint8Array, Buffer, and ArrayBufferView payloads cleanly", async () => {
  const stringFile = path.join(directory, "string.txt");
  await writeFileAtomic(stringFile, "hello utf8 ✓");
  expect(await fs.readFile(stringFile, "utf8")).toBe("hello utf8 ✓");

  const uint8File = path.join(directory, "uint8.bin");
  const uint8 = new Uint8Array([1, 2, 3, 4]);
  await writeFileAtomic(uint8File, uint8);
  expect(await fs.readFile(uint8File)).toEqual(Buffer.from([1, 2, 3, 4]));

  const bufferFile = path.join(directory, "buffer.bin");
  const buffer = Buffer.from([10, 20, 30, 40]);
  await writeFileAtomic(bufferFile, buffer);
  expect(await fs.readFile(bufferFile)).toEqual(buffer);

  const viewFile = path.join(directory, "view.bin");
  const backing = new Uint8Array([99, 7, 8, 9, 88]);
  const view = new DataView(backing.buffer, 1, 3);
  await writeFileAtomic(viewFile, view);
  expect(await fs.readFile(viewFile)).toEqual(Buffer.from([7, 8, 9]));
});

it("closes the handle before removing the temp file and skips rename when writeFile fails", async () => {
  const file = path.join(directory, "agent.json");
  await writeJsonFileAtomic(file, { status: "idle" });
  const writeError = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  const events: string[] = [];
  let openedTempPath = "";

  await expect(
    writeFileAtomic(file, '{"status":"running"}', {
      open: async (tempPath, flags) => {
        openedTempPath = tempPath;
        events.push("open");
        const realHandle = await fs.open(tempPath, flags);
        return {
          writeFile: async () => {
            events.push("writeFile");
            throw writeError;
          },
          sync: async () => {
            events.push("sync");
            await realHandle.sync();
          },
          close: async () => {
            events.push("close");
            await realHandle.close();
          },
        };
      },
      rename: async () => {
        events.push("rename");
      },
      rm: async (target, options) => {
        expect(target).toBe(openedTempPath);
        events.push("rm");
        await fs.rm(target, options);
      },
    }),
  ).rejects.toBe(writeError);

  expect(events).toEqual(["open", "writeFile", "close", "rm"]);
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ status: "idle" });
  expect(await fs.readdir(directory)).toEqual(["agent.json"]);
});

it("closes the handle before removing the temp file and skips rename when sync fails", async () => {
  const file = path.join(directory, "agent.json");
  await writeJsonFileAtomic(file, { status: "idle" });
  const syncError = Object.assign(new Error("I/O failure during fsync"), { code: "EIO" });
  const events: string[] = [];
  let openedTempPath = "";

  await expect(
    writeFileAtomic(file, '{"status":"running"}', {
      open: async (tempPath, flags) => {
        openedTempPath = tempPath;
        events.push("open");
        const realHandle = await fs.open(tempPath, flags);
        return {
          writeFile: async (data, options) => {
            events.push("writeFile");
            await realHandle.writeFile(data, options);
          },
          sync: async () => {
            events.push("sync");
            throw syncError;
          },
          close: async () => {
            events.push("close");
            await realHandle.close();
          },
        };
      },
      rename: async () => {
        events.push("rename");
      },
      rm: async (target, options) => {
        expect(target).toBe(openedTempPath);
        events.push("rm");
        await fs.rm(target, options);
      },
    }),
  ).rejects.toBe(syncError);

  expect(events).toEqual(["open", "writeFile", "sync", "close", "rm"]);
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ status: "idle" });
  expect(await fs.readdir(directory)).toEqual(["agent.json"]);
});

it("removes the temp file and skips rename when close fails after sync", async () => {
  const file = path.join(directory, "agent.json");
  await writeJsonFileAtomic(file, { status: "idle" });
  const closeError = Object.assign(new Error("close failed"), { code: "EIO" });
  const events: string[] = [];

  await expect(
    writeFileAtomic(file, '{"status":"running"}', {
      open: async (tempPath, flags) => {
        events.push("open");
        const realHandle = await fs.open(tempPath, flags);
        return {
          writeFile: async (data, options) => {
            events.push("writeFile");
            await realHandle.writeFile(data, options);
          },
          sync: async () => {
            events.push("sync");
            await realHandle.sync();
          },
          close: async () => {
            events.push("close");
            await realHandle.close();
            throw closeError;
          },
        };
      },
      rename: async () => {
        events.push("rename");
      },
      rm: async (target, options) => {
        events.push("rm");
        await fs.rm(target, options);
      },
    }),
  ).rejects.toBe(closeError);

  expect(events).toEqual(["open", "writeFile", "sync", "close", "rm"]);
  expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ status: "idle" });
  expect(await fs.readdir(directory)).toEqual(["agent.json"]);
});

it("retries transient Windows lock errors when renaming a directory and fails immediately on POSIX", async () => {
  const staged = path.join(directory, "staged");
  const live = path.join(directory, "live");
  await fs.mkdir(staged);
  await fs.writeFile(path.join(staged, "plugin.json"), "{}");

  let failures = 2;
  let elapsed = 0;
  await renameWithWindowsRetry(staged, live, {
    platform: "win32",
    now: () => elapsed,
    sleep: async (milliseconds) => {
      elapsed += milliseconds;
    },
    rename: async (source, destination) => {
      if (failures > 0) {
        failures -= 1;
        throw Object.assign(new Error("directory locked"), {
          code: failures === 1 ? "EPERM" : "EBUSY",
        });
      }
      await fs.rename(source, destination);
    },
  });
  expect(await fs.readdir(live)).toEqual(["plugin.json"]);
  expect(elapsed).toBeGreaterThan(0);

  const posixError = Object.assign(new Error("permission denied"), { code: "EACCES" });
  let posixAttempts = 0;
  await expect(
    renameWithWindowsRetry(live, staged, {
      platform: "linux",
      rename: async () => {
        posixAttempts += 1;
        throw posixError;
      },
    }),
  ).rejects.toBe(posixError);
  expect(posixAttempts).toBe(1);
});
