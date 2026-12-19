import { DaemonRpcError } from "@getpaseo/client";
import { toErrorMessage } from "@/utils/error-messages";

/** The host's own words: a daemon error's `message` also carries the request type and code. */
export function toArchiveErrorMessage(error: unknown): string {
  return error instanceof DaemonRpcError ? error.userMessage : toErrorMessage(error);
}
