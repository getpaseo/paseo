import { toWireError, type WireError } from "./wire-error.js";

interface WorktreeRequestErrorOptions {
  error: WireError;
  cause?: unknown;
}

export class WorktreeRequestError extends Error {
  readonly code: string;

  constructor({ error, cause }: WorktreeRequestErrorOptions) {
    super(error.message, { cause });
    this.name = "WorktreeRequestError";
    this.code = error.code;
  }
}

export function toWorktreeRequestError(error: unknown): WorktreeRequestError {
  return new WorktreeRequestError({ error: toWireError(error), cause: error });
}
