import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

export function ownerEndpoint(home: string): string {
  const directory = resolve(home);
  const socket = join(directory, "owner.sock");
  // sockaddr_un has room for only 103 pathname bytes on macOS.
  if (process.platform !== "win32" && Buffer.byteLength(socket) <= 103) return socket;
  const id = createHash("sha256").update(directory).digest("hex").slice(0, 32);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\paseo-owner-${id}`
    : join("/tmp", `paseo-${process.getuid?.()}-${id}`, "home", "owner.sock");
}
