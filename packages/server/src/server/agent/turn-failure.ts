export const SYSTEM_ERROR_PREFIX = "[System Error]";

// The provider can wrap the same rejection in a transport error or an HTTP response body.
export function requestImageLimit(error: string): string | undefined {
  return /\bExceeded maximum number of images \(([1-9]\d*)\) allowed in the request\b/i.exec(
    error,
  )?.[1];
}
