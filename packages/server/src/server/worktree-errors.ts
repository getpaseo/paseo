import { toWireError, type WireError } from "./wire-error.js";

export class WorktreeRequestError extends Error {
  readonly code: string;

  constructor(error: WireError, cause?: unknown) {
    super(error.message, { cause });
    this.name = "WorktreeRequestError";
    this.code = error.code;
  }
}

export function toWorktreeRequestError(error: unknown): WorktreeRequestError {
  return new WorktreeRequestError(toWireError(error), error);
}
