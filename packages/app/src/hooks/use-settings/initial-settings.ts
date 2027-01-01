import type { AppSettings } from "./storage";

/**
 * Synchronously hydrated app settings when the platform storage adapter supports synchronous
 * startup reads (GPUI). Returns `null` on platforms that load settings asynchronously.
 */
export function getInitialAppSettings(): AppSettings | null {
  return null;
}
