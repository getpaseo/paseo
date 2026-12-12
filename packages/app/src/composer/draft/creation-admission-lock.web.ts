import { withLocalCreationAdmissionLock } from "./creation-admission-lock.local";

/** Web Locks serialize the shared admission record across tabs and desktop windows. */
export function withCreationAdmissionLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  if (!navigator.locks) {
    return Promise.reject(
      new Error("Safe creation retries require an updated browser over HTTPS."),
    );
  }
  return navigator.locks.request(key, run);
}

/** Ordinary composer edits must survive reload on HTTP origins without Web Locks. */
export function withDraftPersistenceLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  return navigator.locks
    ? navigator.locks.request(key, run)
    : withLocalCreationAdmissionLock(key, run);
}
