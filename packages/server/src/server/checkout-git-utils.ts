import {
  CheckoutConflictError,
  MergeConflictError,
  MergeFromBaseConflictError,
  NotGitRepoError,
} from "../utils/checkout-git.js";
import { gitOutputFromError } from "../utils/git-command-output.js";
import { runGitCommand } from "../utils/run-git-command.js";

export const READ_ONLY_GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
} as const;

export type CheckoutErrorCode = "NOT_GIT_REPO" | "NOT_ALLOWED" | "MERGE_CONFLICT" | "UNKNOWN";

export interface CheckoutErrorPayload {
  code: CheckoutErrorCode;
  message: string;
  output?: string;
}

export async function resolveCheckoutGitDir(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runGitCommand(["rev-parse", "--absolute-git-dir"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    });
    const gitDir = stdout.trim();
    return gitDir.length > 0 ? gitDir : null;
  } catch {
    return null;
  }
}

export function toCheckoutError(error: unknown): CheckoutErrorPayload {
  const output = gitOutputFromError(error);
  return {
    code: toCheckoutErrorCode(error),
    message: error instanceof Error ? error.message : String(error),
    ...(output ? { output } : {}),
  };
}

function toCheckoutErrorCode(error: unknown): CheckoutErrorCode {
  if (error instanceof NotGitRepoError) {
    return "NOT_GIT_REPO";
  }
  if (
    error instanceof CheckoutConflictError ||
    error instanceof MergeConflictError ||
    error instanceof MergeFromBaseConflictError
  ) {
    return "MERGE_CONFLICT";
  }
  return "UNKNOWN";
}
