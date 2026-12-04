export class OpenCodeHttpError extends Error {
  readonly name = "OpenCodeHttpError";

  readonly operation: string;
  readonly status: number | undefined;
  readonly html: boolean;
  readonly errorTag: string | undefined;

  constructor({
    operation,
    status,
    html,
    errorTag,
  }: {
    operation: string;
    status: number | undefined;
    html: boolean;
    errorTag?: string;
  }) {
    const statusLabel = status === undefined ? "" : ` (HTTP ${status})`;
    super(
      html
        ? `OpenCode ${operation} returned HTML instead of JSON; incompatible OpenCode API${statusLabel}`
        : `OpenCode ${operation} failed${statusLabel}`,
    );
    this.operation = operation;
    this.status = status;
    this.html = html;
    this.errorTag = errorTag;
  }
}

/** True when OpenCode answered 404, directly or as the cause of the client's transport error. */
export function isOpenCodeNotFound(error: unknown): boolean {
  return getOpenCodeHttpError(error)?.status === 404;
}

export function isOpenCodeLocationNotFound(error: unknown): boolean {
  const failure = getOpenCodeHttpError(error);
  return failure?.status === 404 && failure.errorTag === "LocationNotFoundError";
}

function getOpenCodeHttpError(error: unknown): OpenCodeHttpError | undefined {
  const failure = error instanceof OpenCodeHttpError ? error : (error as Error | null)?.cause;
  return failure instanceof OpenCodeHttpError ? failure : undefined;
}
