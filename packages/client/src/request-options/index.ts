import type { DaemonRequestOptions } from "../daemon-client.js";

/** Request controls for one call to the host. */
export interface PaseoRequestOptions {
  requestId?: string;
  /** How long to wait for the host to answer. */
  timeoutMs?: number;
}

export function toRequestOptions(options: PaseoRequestOptions | undefined): DaemonRequestOptions {
  return { requestId: options?.requestId, timeout: options?.timeoutMs };
}

export function toRequestAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error && signal.reason.name === "AbortError") {
    return signal.reason;
  }
  const message =
    typeof signal.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : "The operation was aborted";
  return Object.assign(new Error(message), { name: "AbortError" });
}
