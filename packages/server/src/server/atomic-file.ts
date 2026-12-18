import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export interface AtomicFileHandle {
  writeFile: (data: string | Uint8Array, options?: BufferEncoding | null) => Promise<void>;
  sync: () => Promise<void>;
  close: () => Promise<void>;
}

export interface AtomicFileRuntime {
  platform: NodeJS.Platform;
  open: (filePath: string, flags: string) => Promise<AtomicFileHandle>;
  rename: (source: string, destination: string) => Promise<void>;
  rm: (filePath: string, options: { force: boolean }) => Promise<void>;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
}

const runtime: AtomicFileRuntime = {
  platform: process.platform,
  open: fs.open,
  rename: fs.rename,
  rm: fs.rm,
  now: () => performance.now(),
  sleep,
};

type FilePayload = string | NodeJS.ArrayBufferView | AsyncIterable<string>;

async function writeHandlePayload(handle: AtomicFileHandle, data: FilePayload): Promise<void> {
  if (typeof data === "string") {
    await handle.writeFile(data, "utf8");
    return;
  }
  if (Symbol.asyncIterator in data) {
    for await (const chunk of data) await handle.writeFile(chunk, "utf8");
    return;
  }
  const bytes =
    data instanceof Uint8Array
      ? data
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  await handle.writeFile(bytes);
}

export async function writeFileAtomic(
  filePath: string,
  data: FilePayload,
  operations: Partial<AtomicFileRuntime> = runtime,
): Promise<void> {
  const resolved: AtomicFileRuntime =
    operations === runtime ? runtime : { ...runtime, ...operations };
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`,
  );
  let handle: AtomicFileHandle | null = null;
  let flushed = false;
  try {
    try {
      handle = await resolved.open(tempPath, "w");
      await writeHandlePayload(handle, data);
      await handle.sync();
      flushed = true;
    } finally {
      if (handle) {
        if (flushed) {
          await handle.close();
        } else {
          await handle.close().catch(() => undefined);
        }
      }
    }
    await replaceFile(tempPath, filePath, resolved);
  } catch (error) {
    await resolved.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export type WindowsRenameRuntime = Pick<AtomicFileRuntime, "platform" | "rename" | "now" | "sleep">;

export async function renameWithWindowsRetry(
  source: string,
  destination: string,
  operations: Partial<WindowsRenameRuntime> = runtime,
): Promise<void> {
  const resolved: WindowsRenameRuntime =
    operations === runtime ? runtime : { ...runtime, ...operations };
  await replaceFile(source, destination, resolved);
}

async function replaceFile(
  source: string,
  destination: string,
  operations: WindowsRenameRuntime,
): Promise<void> {
  // Windows readers/scanners can briefly deny replacement. Yield with backoff,
  // but keep interactive persistence failures bounded to a one-second retry budget.
  const deadline = operations.now() + 1000;
  let delay = 10;
  for (;;) {
    try {
      await operations.rename(source, destination);
      return;
    } catch (error) {
      if (
        operations.platform !== "win32" ||
        !(error instanceof Error) ||
        !("code" in error) ||
        !["EPERM", "EACCES", "EBUSY"].includes(String(error.code))
      ) {
        throw error;
      }
      const remaining = deadline - operations.now();
      if (remaining <= 0) throw error;
      await operations.sleep(Math.min(delay, remaining));
      if (operations.now() >= deadline) throw error;
      delay = Math.min(delay * 2, 100);
    }
  }
}

export async function writeJsonFileAtomic(
  filePath: string,
  value: unknown,
  operations: Partial<AtomicFileRuntime> = runtime,
): Promise<void> {
  await writeFileAtomic(filePath, JSON.stringify(value, null, 2), operations);
}
