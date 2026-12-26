import { DaemonRpcError } from "@getpaseo/client";

/** What the host said, never a request type or a code. */
export function messageOf(error: unknown): string {
  if (error instanceof DaemonRpcError) return error.userMessage || error.message;
  return error instanceof Error ? error.message : String(error);
}
