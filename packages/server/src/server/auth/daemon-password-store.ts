import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { compare } from "bcryptjs";
import {
  DAEMON_PASSWORD_MAX_UTF8_BYTES,
  hashDaemonPassword,
  hashDaemonPasswordAsync,
} from "../auth.js";
import {
  PasswordAttemptLimiter,
  type PasswordAttemptRunOptions,
  type PasswordVerifyResult,
} from "./password-attempt-limiter.js";

export type DaemonPasswordErrorCode =
  | "managed_by_env"
  | "current_password_required"
  | "incorrect_password"
  | "too_many_attempts"
  | "invalid_password"
  | "would_lock_out_caller";

export class DaemonPasswordError extends Error {
  readonly code: DaemonPasswordErrorCode;

  constructor(code: DaemonPasswordErrorCode, message: string) {
    super(message);
    this.name = "DaemonPasswordError";
    this.code = code;
  }
}

export interface DaemonPasswordStatus {
  configured: boolean;
  managedByEnv: boolean;
}

export interface DaemonPasswordChangeEvent {
  action: "set" | "changed" | "removed";
  configured: boolean;
  previousConfigured: boolean;
  source: "mutation" | "reload";
}

export interface DaemonPasswordStoreOptions {
  initialHash?: string;
  managedByEnv?: boolean;
  limiter?: PasswordAttemptLimiter;
  persistHash?: (hash: string | null) => Promise<void>;
  hashPassword?: (password: string) => Promise<string>;
  comparePassword?: (candidate: string, hash: string) => Promise<boolean>;
}

export type VerifyDaemonPasswordOptions = PasswordAttemptRunOptions;

export interface SetDaemonPasswordInput {
  password: string | null;
  currentPassword?: string;
  isLocalCredential: boolean;
  sourceKey?: string;
  /**
   * Gives the caller a way back in that does not use the password, and says whether it has one.
   * Asked as the password is about to be removed; unless it answers true, the removal is refused.
   */
  ensureSignInWithoutPassword?: () => boolean;
}

export type SetDaemonPasswordResult =
  | { changed: false; passwordConfigured: false }
  | { changed: true; passwordConfigured: boolean; action: DaemonPasswordChangeEvent["action"] };

type ChangeListener = (event: DaemonPasswordChangeEvent) => void;

interface PendingColdVerification {
  version: number;
  promise: Promise<PasswordVerifyResult>;
}

const VERIFIED_HMAC_KEY_BYTES = 32;

function normalizeHash(hash: string | undefined): string | undefined {
  if (!hash) return undefined;
  const trimmed = hash.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export class DaemonPasswordStore {
  private passwordHash: string | undefined;
  private version = 0;
  private hmacKey: Buffer = randomBytes(VERIFIED_HMAC_KEY_BYTES);
  private verifiedDigest: Buffer | null = null;
  // Bounded by the limiter's active + queued capacity: entries live only while cold verification is pending.
  private readonly inFlightColdVerifications = new Map<string, PendingColdVerification>();
  private readonly managedByEnv: boolean;
  private readonly limiter: PasswordAttemptLimiter;
  private readonly persistHash: ((hash: string | null) => Promise<void>) | undefined;
  private readonly hashPassword: (password: string) => Promise<string>;
  private readonly comparePassword: (candidate: string, hash: string) => Promise<boolean>;
  private readonly listeners = new Set<ChangeListener>();
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(options: DaemonPasswordStoreOptions = {}) {
    this.passwordHash = normalizeHash(options.initialHash);
    this.managedByEnv = options.managedByEnv === true;
    this.limiter = options.limiter ?? new PasswordAttemptLimiter();
    this.persistHash = options.persistHash;
    this.hashPassword = options.hashPassword ?? hashDaemonPasswordAsync;
    this.comparePassword =
      options.comparePassword ?? ((candidate, hash) => compare(candidate, hash));
  }

  /**
   * Constructs an env-managed store from a single `PASEO_PASSWORD` secret, deriving both the
   * bcrypt hash and the RAM-only fast-path digest from that one source of truth.
   */
  static fromEnvironmentPassword(
    password: string,
    options: Omit<DaemonPasswordStoreOptions, "initialHash" | "managedByEnv"> = {},
  ): DaemonPasswordStore {
    const store = new DaemonPasswordStore({
      ...options,
      initialHash: hashDaemonPassword(password),
      managedByEnv: true,
    });
    store.recordVerifiedPassword(password);
    return store;
  }

  getPasswordHash(): string | undefined {
    return this.passwordHash;
  }

  getVersion(): number {
    return this.version;
  }

  getStatus(): DaemonPasswordStatus {
    return {
      configured: Boolean(this.passwordHash),
      managedByEnv: this.managedByEnv,
    };
  }

  async verify(
    candidate: string,
    options?: VerifyDaemonPasswordOptions,
  ): Promise<PasswordVerifyResult> {
    const currentHash = this.passwordHash;
    if (!currentHash) {
      return { ok: true, throttled: false };
    }

    const versionBefore = this.version;
    const candidateDigest = this.digestIfWithinMaxBytes(candidate);
    if (
      candidateDigest &&
      this.verifiedDigest !== null &&
      timingSafeEqual(candidateDigest, this.verifiedDigest)
    ) {
      return { ok: true, throttled: false };
    }

    const coldKey = this.resolveColdCoalesceKey(candidateDigest, options?.sourceKey);
    if (coldKey !== undefined) {
      const pending = this.inFlightColdVerifications.get(coldKey);
      if (pending && pending.version === versionBefore) {
        const shared = await pending.promise;
        return shared.ok && this.version !== versionBefore
          ? { ok: false, throttled: false }
          : shared;
      }
    }

    return this.verifyViaLimiter({
      candidate,
      currentHash,
      versionBefore,
      withinMaxBytes: candidateDigest !== undefined,
      coldKey,
      options,
    });
  }

  private async verifyViaLimiter(input: {
    candidate: string;
    currentHash: string;
    versionBefore: number;
    withinMaxBytes: boolean;
    coldKey: string | undefined;
    options: VerifyDaemonPasswordOptions | undefined;
  }): Promise<PasswordVerifyResult> {
    const { candidate, currentHash, versionBefore, withinMaxBytes, coldKey, options } = input;
    const shouldShare = coldKey !== undefined && this.limiter.hasCapacity();
    const runPromise = this.limiter.run(
      () => this.comparePassword(candidate, currentHash),
      options,
    );
    if (shouldShare) {
      this.inFlightColdVerifications.set(coldKey, { version: versionBefore, promise: runPromise });
    }

    try {
      const result = await runPromise;
      if (!result.ok) {
        return result;
      }
      if (this.version !== versionBefore) {
        return { ok: false, throttled: false };
      }
      if (withinMaxBytes) {
        this.recordVerifiedPassword(candidate);
      }
      return result;
    } finally {
      if (shouldShare) {
        const entry = this.inFlightColdVerifications.get(coldKey);
        if (entry?.promise === runPromise) {
          this.inFlightColdVerifications.delete(coldKey);
        }
      }
    }
  }

  private digestIfWithinMaxBytes(candidate: string): Buffer | undefined {
    if (Buffer.byteLength(candidate, "utf8") > DAEMON_PASSWORD_MAX_UTF8_BYTES) {
      return undefined;
    }
    return this.digestPassword(candidate);
  }

  private resolveColdCoalesceKey(
    candidateDigest: Buffer | undefined,
    sourceKey: string | undefined,
  ): string | undefined {
    if (
      this.verifiedDigest !== null ||
      candidateDigest === undefined ||
      this.limiter.isInBackoff(sourceKey)
    ) {
      return undefined;
    }
    return candidateDigest.toString("hex");
  }

  async setPassword(input: SetDaemonPasswordInput): Promise<SetDaemonPasswordResult> {
    this.validateSetPasswordInput(input);

    // Run current-password verification outside `mutationQueue` so one session's backoff
    // never blocks other owners from changing or removing the password.
    let verifiedVersion: number | undefined;
    if (!input.isLocalCredential) {
      const versionBeforeVerify = this.version;
      if (this.passwordHash) {
        if (!input.currentPassword) {
          throw new DaemonPasswordError(
            "current_password_required",
            "Current password is required",
          );
        }
        const verified = await this.verify(
          input.currentPassword,
          input.sourceKey ? { sourceKey: input.sourceKey } : undefined,
        );
        if (!verified.ok) {
          if (verified.throttled) {
            throw new DaemonPasswordError("too_many_attempts", "Too many password attempts");
          }
          throw new DaemonPasswordError("incorrect_password", "Current password is incorrect");
        }
      }
      verifiedVersion = versionBeforeVerify;
    }

    const operation = this.mutationQueue.then(() => this.commitSetPassword(input, verifiedVersion));
    this.mutationQueue = operation.catch(() => undefined);
    return operation;
  }

  reloadFromPersisted(persistedHash: string | undefined): {
    changed: boolean;
    previousConfigured: boolean;
    configured: boolean;
  } {
    const previousConfigured = Boolean(this.passwordHash);
    if (this.managedByEnv) {
      return {
        changed: false,
        previousConfigured,
        configured: previousConfigured,
      };
    }

    const normalized = normalizeHash(persistedHash);
    if (normalized === this.passwordHash) {
      return {
        changed: false,
        previousConfigured,
        configured: previousConfigured,
      };
    }

    this.commitPasswordHash(normalized);
    const configured = Boolean(normalized);
    let action: DaemonPasswordChangeEvent["action"];
    if (!configured) {
      action = "removed";
    } else if (previousConfigured) {
      action = "changed";
    } else {
      action = "set";
    }
    this.notify({ action, configured, previousConfigured, source: "reload" });
    return { changed: true, previousConfigured, configured };
  }

  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private validateSetPasswordInput(input: SetDaemonPasswordInput): void {
    if (this.managedByEnv) {
      throw new DaemonPasswordError(
        "managed_by_env",
        "Daemon password is controlled by PASEO_PASSWORD",
      );
    }

    if (input.password !== null) {
      const byteLength = Buffer.byteLength(input.password, "utf8");
      if (byteLength < 1) {
        throw new DaemonPasswordError("invalid_password", "Password cannot be empty");
      }
      if (byteLength > DAEMON_PASSWORD_MAX_UTF8_BYTES) {
        throw new DaemonPasswordError(
          "invalid_password",
          `Password must be ${DAEMON_PASSWORD_MAX_UTF8_BYTES} bytes or fewer`,
        );
      }
    }
  }

  private async commitSetPassword(
    input: SetDaemonPasswordInput,
    verifiedVersion: number | undefined,
  ): Promise<SetDaemonPasswordResult> {
    if (verifiedVersion !== undefined && this.version !== verifiedVersion) {
      throw new DaemonPasswordError(
        "incorrect_password",
        "Daemon password changed while request was in progress",
      );
    }

    const versionBefore = this.version;
    const previousConfigured = Boolean(this.passwordHash);

    if (input.password === null) {
      if (!previousConfigured) {
        return { changed: false, passwordConfigured: false };
      }
      if (!input.ensureSignInWithoutPassword?.()) {
        throw new DaemonPasswordError(
          "would_lock_out_caller",
          "Password not removed: this device signs in with the password alone. Removing it, even on the host machine, would lock this device out. If your Paseo app is out of date, update it, reconnect, then remove the password.",
        );
      }
      await this.persistHash?.(null);
      this.commitPasswordHash(undefined);
      this.notify({
        action: "removed",
        configured: false,
        previousConfigured: true,
        source: "mutation",
      });
      return { changed: true, passwordConfigured: false, action: "removed" };
    }

    const nextHash = await this.hashPassword(input.password);
    if (this.version !== versionBefore) {
      throw new DaemonPasswordError(
        "incorrect_password",
        "Daemon password changed while request was in progress",
      );
    }
    await this.persistHash?.(nextHash);
    this.commitPasswordHash(nextHash, input.password);
    const action = previousConfigured ? "changed" : "set";
    this.notify({ action, configured: true, previousConfigured, source: "mutation" });
    return { changed: true, passwordConfigured: true, action };
  }

  /**
   * Single state transition for every password change, removal, or reload so version bump,
   * cache/key invalidation, optional warming, and limiter reset can never drift out of sync.
   */
  private commitPasswordHash(nextHash: string | undefined, verifiedPlaintext?: string): void {
    this.passwordHash = nextHash;
    this.version += 1;
    this.verifiedDigest = null;
    this.inFlightColdVerifications.clear();
    this.hmacKey = randomBytes(VERIFIED_HMAC_KEY_BYTES);
    if (nextHash !== undefined && verifiedPlaintext !== undefined) {
      this.recordVerifiedPassword(verifiedPlaintext);
    }
    this.limiter.reset();
  }

  private digestPassword(candidate: string): Buffer {
    return createHmac("sha256", this.hmacKey).update(candidate, "utf8").digest();
  }

  private recordVerifiedPassword(candidate: string): void {
    if (Buffer.byteLength(candidate, "utf8") <= DAEMON_PASSWORD_MAX_UTF8_BYTES) {
      this.verifiedDigest = this.digestPassword(candidate);
    }
  }

  private notify(event: DaemonPasswordChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
