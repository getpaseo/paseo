import { once } from "node:events";
import { readdirSync, readlinkSync, realpathSync } from "node:fs";
import { get, type IncomingMessage } from "node:http";
import { expect } from "vitest";

// Linux exposes the real open descriptors without replacing file or HTTP methods.
export function openFileDescriptors(filePath: string): string[] {
  const realFilePath = realpathSync(filePath);
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === realFilePath;
    } catch (error) {
      // A descriptor can close between listing it and reading its link.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  });
}

export async function expectFileDescriptorsClosed(
  filePath: string,
  timeout = 10_000,
): Promise<void> {
  await expect.poll(() => openFileDescriptors(filePath), { timeout }).toEqual([]);
}

export async function cancelHttpDownloadAfterFirstChunk(
  url: string,
  fileSize: number,
): Promise<void> {
  const request = get(url, { agent: false });
  try {
    const [response] = (await once(request, "response")) as [IncomingMessage];
    expect(response.statusCode).toBe(200);
    const [chunk] = (await once(response, "data")) as [Buffer];
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.length).toBeLessThan(fileSize);
    const closed = once(response, "close");
    request.on("error", () => {});
    response.destroy();
    request.destroy();
    await closed;
  } finally {
    request.destroy();
  }
}
