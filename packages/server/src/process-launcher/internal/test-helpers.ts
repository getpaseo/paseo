import fs from "node:fs";

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number,
  description: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description}`);
}

export function isProcessGoneOrZombie(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
  if (process.platform === "linux") {
    try {
      // Test-only procfs check verifying exited processes are gone or zombied.
      // oxlint-disable-next-line paseo/no-sync-io
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen !== -1) {
        const state = stat.slice(closeParen + 2, closeParen + 3);
        return state === "Z" || state === "X";
      }
    } catch {
      return true;
    }
  }
  return false;
}
