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

const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ETIMEDOUT",
  "ERR_SOCKET_CLOSED",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_DESTROYED",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function isRetryableHttpStatus(status: number | undefined): boolean {
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

/** True when an OpenCode request failed due to a transient transport or server error. */
export function isRetryableOpenCodeError(error: unknown): boolean {
  const httpError = getOpenCodeHttpError(error);
  if (httpError) {
    return !httpError.html && isRetryableHttpStatus(httpError.status);
  }

  let current: unknown = error;
  let sawTransport = false;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    if (current instanceof Error && current.name === "AbortError") {
      return false;
    }
    if (typeof current === "object") {
      const record = current as Record<string, unknown>;
      if (record.reason === "MalformedResponse") return false;
      if (record.reason === "UnexpectedStatus") {
        const status =
          typeof record.cause === "object" &&
          record.cause !== null &&
          typeof (record.cause as Record<string, unknown>).status === "number"
            ? ((record.cause as Record<string, unknown>).status as number)
            : undefined;
        return isRetryableHttpStatus(status);
      }
      if (record.reason === "Transport") sawTransport = true;
      if (typeof record.code === "string") {
        if (record.code === "UND_ERR_ABORTED") return false;
        if (RETRYABLE_NETWORK_CODES.has(record.code)) return true;
        if (record.code.startsWith("UND_ERR_")) return false;
      }
      current = record.cause;
      continue;
    }
    break;
  }

  return sawTransport;
}

function getOpenCodeHttpError(error: unknown): OpenCodeHttpError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    if (current instanceof OpenCodeHttpError) return current;
    if (typeof current !== "object") break;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}
