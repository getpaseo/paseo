import { compare } from "bcryptjs";
import { DAEMON_PASSWORD_MAX_UTF8_BYTES, hashDaemonPasswordAsync } from "../auth.js";
import { PasswordAttemptLimiter, type PasswordVerifyResult } from "./password-attempt-limiter.js";

export type DaemonPasswordErrorCode =
  | "managed_by_env"
  | "current_password_required"
  | "incorrect_password"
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

export interface SetDaemonPasswordInput {
  password: string | null;
  currentPassword?: string;
  isLocalCredential: boolean;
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

export class DaemonPasswordStore {
  private passwordHash: string | undefined;
  private version = 0;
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

  async verify(candidate: string): Promise<PasswordVerifyResult> {
    const currentHash = this.passwordHash;
    if (!currentHash) {
      return { ok: true, throttled: false };
    }
    const versionBefore = this.version;
    const result = await this.limiter.run(() => this.comparePassword(candidate, currentHash));
    if (result.ok && this.version !== versionBefore) {
      return { ok: false, throttled: false };
    }
    return result;
  }

  setPassword(input: SetDaemonPasswordInput): Promise<SetDaemonPasswordResult> {
    const operation = this.mutationQueue.then(() => this.applySetPassword(input));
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

    this.passwordHash = normalized;
    this.version += 1;
    this.limiter.reset();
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

  private async applySetPassword(input: SetDaemonPasswordInput): Promise<SetDaemonPasswordResult> {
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

    const versionBefore = this.version;
    const previousConfigured = Boolean(this.passwordHash);
    if (previousConfigured && !input.isLocalCredential) {
      if (!input.currentPassword) {
        throw new DaemonPasswordError("current_password_required", "Current password is required");
      }
      const verified = await this.verify(input.currentPassword);
      if (!verified.ok) {
        throw new DaemonPasswordError("incorrect_password", "Current password is incorrect");
      }
    }

    if (input.password === null) {
      if (!previousConfigured) {
        return { changed: false, passwordConfigured: false };
      }
      if (this.version !== versionBefore) {
        throw new DaemonPasswordError(
          "incorrect_password",
          "Daemon password changed while request was in progress",
        );
      }
      if (!input.ensureSignInWithoutPassword?.()) {
        throw new DaemonPasswordError(
          "would_lock_out_caller",
          "Password not removed: this device signs in with the password alone. Removing it, even on the host machine, would lock this device out. If your Paseo app is out of date, update it, reconnect, then remove the password.",
        );
      }
      await this.persistHash?.(null);
      this.passwordHash = undefined;
      this.version += 1;
      this.limiter.reset();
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
    this.passwordHash = nextHash;
    this.version += 1;
    this.limiter.reset();
    const action = previousConfigured ? "changed" : "set";
    this.notify({ action, configured: true, previousConfigured, source: "mutation" });
    return { changed: true, passwordConfigured: true, action };
  }

  private notify(event: DaemonPasswordChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
