import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { compare } from "bcryptjs";
import {
  DAEMON_PASSWORD_MAX_UTF8_BYTES,
  hashDaemonPassword,
  hashDaemonPasswordAsync,
} from "../auth.js";
import { PasswordAttemptLimiter, type PasswordVerifyResult } from "./password-attempt-limiter.js";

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

/**
 * Opaque immutable credential derived from `PASEO_PASSWORD` at config load time.
 * Keeps its ephemeral HMAC verification material private inside this module so
 * configuration objects hold no mutable verification state or runtime limiters.
 */
export interface EnvironmentPasswordSeed {
  readonly hash: string;
}

interface SeedVerificationMaterial {
  readonly hmacKey: Buffer;
  readonly verifiedDigest: Buffer;
}

const SEED_MATERIAL = new WeakMap<EnvironmentPasswordSeed, SeedVerificationMaterial>();

export interface DaemonPasswordStoreOptions {
  initialHash?: string;
  managedByEnv?: boolean;
  envSeed?: EnvironmentPasswordSeed;
  limiter?: PasswordAttemptLimiter;
  persistHash?: (hash: string | null) => Promise<void>;
  hashPassword?: (password: string) => Promise<string>;
  comparePassword?: (candidate: string, hash: string) => Promise<boolean>;
}

export interface VerifyDaemonPasswordOptions {
  sourceKey?: string;
}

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

function normalizeHash(hash: string | undefined): string | undefined {
  if (!hash) return undefined;
  const trimmed = hash.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function computePasswordDigest(hmacKey: Buffer, candidate: string): Buffer {
  return createHmac("sha256", hmacKey).update(candidate, "utf8").digest();
}

export function createEnvironmentPasswordSeed(plaintext: string): EnvironmentPasswordSeed {
  const hash = hashDaemonPassword(plaintext);
  const hmacKey = randomBytes(32);
  const verifiedDigest = computePasswordDigest(hmacKey, plaintext);
  const seed: EnvironmentPasswordSeed = Object.freeze({ hash });
  SEED_MATERIAL.set(seed, { hmacKey, verifiedDigest });
  return seed;
}

export function resolveDaemonPasswordStore(
  auth:
    | {
        password?: string;
        managedByEnv?: boolean;
        envSeed?: EnvironmentPasswordSeed;
        passwordStore?: DaemonPasswordStore;
      }
    | undefined,
  persistHash: (hash: string | null) => Promise<void>,
): DaemonPasswordStore {
  if (auth?.passwordStore) {
    return auth.passwordStore;
  }
  if (auth?.envSeed) {
    return new DaemonPasswordStore({ envSeed: auth.envSeed, persistHash });
  }
  return new DaemonPasswordStore({
    initialHash: auth?.password,
    managedByEnv: auth?.managedByEnv === true,
    persistHash,
  });
}

export class DaemonPasswordStore {
  private passwordHash: string | undefined;
  private version = 0;
  private hmacKey: Buffer;
  private verifiedDigest: Buffer | null;
  private readonly managedByEnv: boolean;
  private readonly limiter: PasswordAttemptLimiter;
  private readonly persistHash: ((hash: string | null) => Promise<void>) | undefined;
  private readonly hashPassword: (password: string) => Promise<string>;
  private readonly comparePassword: (candidate: string, hash: string) => Promise<boolean>;
  private readonly listeners = new Set<ChangeListener>();
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(options: DaemonPasswordStoreOptions = {}) {
    const seed = options.envSeed;
    if (seed) {
      this.passwordHash = normalizeHash(seed.hash);
      this.managedByEnv = true;
      const seedMaterial = SEED_MATERIAL.get(seed);
      if (seedMaterial) {
        this.hmacKey = Buffer.from(seedMaterial.hmacKey);
        this.verifiedDigest = Buffer.from(seedMaterial.verifiedDigest);
      } else {
        this.hmacKey = randomBytes(32);
        this.verifiedDigest = null;
      }
    } else {
      this.passwordHash = normalizeHash(options.initialHash);
      this.managedByEnv = options.managedByEnv === true;
      this.hmacKey = randomBytes(32);
      this.verifiedDigest = null;
    }
    this.limiter = options.limiter ?? new PasswordAttemptLimiter();
    this.persistHash = options.persistHash;
    this.hashPassword = options.hashPassword ?? hashDaemonPasswordAsync;
    this.comparePassword =
      options.comparePassword ?? ((candidate, hash) => compare(candidate, hash));
  }

  getPasswordHash(): string | undefined {
    return this.passwordHash;
  }

  getVersion(): number {
    return this.version;
  }

  /**
   * Names the password in force, so a stored login can tell whether it changed since, even across
   * restarts. Safe to store: it is a digest of the salted hash. Null when no password is set.
   * `PASEO_PASSWORD` is hashed afresh at every start, so its epoch changes with every start.
   */
  getEpoch(): string | null {
    if (!this.passwordHash) return null;
    return createHash("sha256")
      .update(`paseo-password-epoch:${this.passwordHash}`, "utf8")
      .digest("base64url")
      .slice(0, 22);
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
    const candidateDigest = computePasswordDigest(this.hmacKey, candidate);
    if (this.verifiedDigest !== null && timingSafeEqual(candidateDigest, this.verifiedDigest)) {
      return { ok: true, throttled: false };
    }

    const result = await this.limiter.run(() => this.comparePassword(candidate, currentHash), {
      sourceKey: options?.sourceKey,
      coalesceKey: candidateDigest.toString("base64"),
    });
    if (result.ok) {
      if (this.version !== versionBefore) {
        return { ok: false, throttled: false };
      }
      if (this.verifiedDigest === null) {
        this.verifiedDigest = candidateDigest;
      }
    }
    return result;
  }

  async setPassword(input: SetDaemonPasswordInput): Promise<SetDaemonPasswordResult> {
    this.assertMutableAndValidNewPassword(input.password);

    const runQueued = (verifiedVersion: number | undefined) => {
      const operation = this.mutationQueue.then(() =>
        this.applySetPassword(input, verifiedVersion),
      );
      this.mutationQueue = operation.catch(() => undefined);
      return operation;
    };

    const verifyIfConfigured = async (): Promise<number | undefined> => {
      if (input.isLocalCredential || !this.passwordHash || !input.currentPassword) {
        return undefined;
      }
      const versionBefore = this.version;
      await this.verifyCurrentPassword(input.currentPassword, input.sourceKey);
      return versionBefore;
    };

    const firstOutcome = await runQueued(await verifyIfConfigured());
    if (firstOutcome.kind === "done") {
      return firstOutcome.result;
    }

    // Store transitioned from empty to configured while queued: verify outside mutationQueue once.
    const verifiedVersion = await verifyIfConfigured();
    const secondOutcome = await runQueued(verifiedVersion);
    if (secondOutcome.kind === "done") {
      return secondOutcome.result;
    }
    throw new DaemonPasswordError(
      "incorrect_password",
      "Host password changed while request was in progress",
    );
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

  private commitPasswordHash(nextHash: string | undefined, verifiedPlaintext?: string): void {
    this.passwordHash = nextHash;
    this.version += 1;
    this.hmacKey = randomBytes(32);
    this.verifiedDigest =
      nextHash !== undefined && verifiedPlaintext !== undefined
        ? computePasswordDigest(this.hmacKey, verifiedPlaintext)
        : null;
    this.limiter.reset();
  }

  private assertMutableAndValidNewPassword(password: string | null): void {
    if (this.managedByEnv) {
      throw new DaemonPasswordError(
        "managed_by_env",
        "Host password is controlled by PASEO_PASSWORD",
      );
    }

    if (password !== null) {
      const byteLength = Buffer.byteLength(password, "utf8");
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

  private async verifyCurrentPassword(
    currentPassword: string,
    sourceKey: string | undefined,
  ): Promise<void> {
    const verified = await this.verify(currentPassword, { sourceKey });
    if (!verified.ok) {
      if (verified.throttled) {
        throw new DaemonPasswordError("too_many_attempts", "Too many password attempts");
      }
      throw new DaemonPasswordError("incorrect_password", "Current password is incorrect");
    }
  }

  private async applySetPassword(
    input: SetDaemonPasswordInput,
    verifiedVersion: number | undefined,
  ): Promise<{ kind: "done"; result: SetDaemonPasswordResult } | { kind: "needs_verification" }> {
    this.assertMutableAndValidNewPassword(input.password);

    const versionBefore = verifiedVersion ?? this.version;
    const previousConfigured = Boolean(this.passwordHash);
    if (verifiedVersion !== undefined && this.version !== verifiedVersion) {
      if (input.password === null && !previousConfigured) {
        return { kind: "done", result: { changed: false, passwordConfigured: false } };
      }
      throw new DaemonPasswordError(
        "incorrect_password",
        "Host password changed while request was in progress",
      );
    }

    if (previousConfigured && !input.isLocalCredential) {
      if (!input.currentPassword) {
        throw new DaemonPasswordError("current_password_required", "Current password is required");
      }
      if (verifiedVersion === undefined) {
        return { kind: "needs_verification" };
      }
    }

    if (input.password === null) {
      if (!previousConfigured) {
        return { kind: "done", result: { changed: false, passwordConfigured: false } };
      }
      if (this.version !== versionBefore) {
        throw new DaemonPasswordError(
          "incorrect_password",
          "Host password changed while request was in progress",
        );
      }
      if (!input.ensureSignInWithoutPassword?.()) {
        throw new DaemonPasswordError(
          "would_lock_out_caller",
          "Host password not removed: this device signs in with the host password alone. Removing it, even on the host machine, would lock this device out. If your Paseo app is out of date, update it, reconnect, then remove the host password.",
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
      return {
        kind: "done",
        result: { changed: true, passwordConfigured: false, action: "removed" },
      };
    }

    const nextHash = await this.hashPassword(input.password);
    if (this.version !== versionBefore) {
      throw new DaemonPasswordError(
        "incorrect_password",
        "Host password changed while request was in progress",
      );
    }
    await this.persistHash?.(nextHash);
    this.commitPasswordHash(nextHash, input.password);
    const action = previousConfigured ? "changed" : "set";
    this.notify({ action, configured: true, previousConfigured, source: "mutation" });
    return { kind: "done", result: { changed: true, passwordConfigured: true, action } };
  }

  private notify(event: DaemonPasswordChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
