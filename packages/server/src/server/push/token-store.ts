import type pino from "pino";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  normalizeNotificationPreferences,
  type NotificationPreferences,
  type NotificationPreferencesInput,
} from "@getpaseo/protocol/notification-preferences";

import { ensurePrivateFile, writePrivateFileAtomicSync } from "../private-files.js";
import { PushSubscriptionAuthSchema, type PushSubscriptionAuth } from "./subscription-auth.js";

export interface PushTokenSubscription {
  token: string;
  expiresAt: number;
  /** Null for a token stored by a daemon that did not record who registered it. */
  auth: PushSubscriptionAuth | null;
  revision: number;
  preferences?: NotificationPreferences;
}

export interface PushTokenRenewal {
  token: string;
  auth: PushSubscriptionAuth;
  preferences?: NotificationPreferencesInput;
}

interface PersistedSubscriptionEntry {
  expiresAt: number;
  auth: PushSubscriptionAuth | null;
  preferences?: NotificationPreferences;
}

interface StoredSubscriptionEntry extends PersistedSubscriptionEntry {
  /** Identifies this `auth` on this token, and is never reused. Lives as long as the process. */
  revision: number;
}

// COMPAT(pushNotificationHidePreviews): added in v0.22.0, remove after 2027-06-18. A client that does
// not know the setting does not turn it off.
function mergePreferences(
  current: NotificationPreferences | undefined,
  next: NotificationPreferencesInput,
): NotificationPreferences {
  const hidePreviews = next.hidePreviews ?? current?.hidePreviews;
  return normalizeNotificationPreferences({
    ...next,
    ...(hidePreviews !== undefined ? { hidePreviews } : {}),
  });
}

function areNotificationPreferencesEqual(
  left: NotificationPreferences | undefined,
  right: NotificationPreferences | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.enabled !== right.enabled) return false;
  if (left.hidePreviews !== right.hidePreviews) return false;
  if (
    left.events.agentPermission !== right.events.agentPermission ||
    left.events.agentError !== right.events.agentError ||
    left.events.agentFinished !== right.events.agentFinished ||
    left.events.terminalNeedsInput !== right.events.terminalNeedsInput ||
    left.events.terminalFinished !== right.events.terminalFinished
  ) {
    return false;
  }
  if (left.plugins.enabled !== right.plugins.enabled) return false;
  if (left.plugins.muted.length !== right.plugins.muted.length) return false;
  return left.plugins.muted.every((pluginId, index) => pluginId === right.plugins.muted[index]);
}

/** Returns null for a subscription that must not be used, including one whose `auth` is unreadable. */
function parsePersistedSubscription(value: unknown): [string, PersistedSubscriptionEntry] | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as {
    token?: unknown;
    expiresAt?: unknown;
    auth?: unknown;
    preferences?: unknown;
  };
  if (typeof candidate.token !== "string" || typeof candidate.expiresAt !== "string") {
    return null;
  }
  const token = candidate.token.trim();
  const expiresAt = Date.parse(candidate.expiresAt);
  if (!token || !Number.isFinite(expiresAt)) {
    return null;
  }
  let auth: PushSubscriptionAuth | null = null;
  if (candidate.auth !== undefined) {
    const parsedAuth = PushSubscriptionAuthSchema.safeParse(candidate.auth);
    if (!parsedAuth.success) return null;
    auth = parsedAuth.data;
  }
  const preferences =
    candidate.preferences && typeof candidate.preferences === "object"
      ? normalizeNotificationPreferences(candidate.preferences)
      : undefined;
  return [
    token,
    {
      expiresAt,
      auth,
      ...(preferences !== undefined ? { preferences } : {}),
    },
  ];
}

/** Thrown after a change that is in effect, but that a restart undoes unless a later write succeeds. */
export class PushChangeNotSavedError extends Error {
  constructor(cause: unknown) {
    super("The change to the push tokens is in effect but could not be saved", { cause });
    this.name = "PushChangeNotSavedError";
  }
}

/**
 * Store for Expo push tokens.
 *
 * Tokens are persisted to disk so pushes still work after daemon restarts.
 */
export class PushTokenStore {
  private readonly logger: pino.Logger;
  private subscriptions = new Map<string, StoredSubscriptionEntry>();
  private lastRevision = 0;
  /** Whether a failed write left the file with more than `subscriptions` allows. */
  private unsaved = false;
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly write: typeof writePrivateFileAtomicSync;

  constructor(
    logger: pino.Logger,
    filePath: string,
    now: () => number,
    leaseMs: number,
    write: typeof writePrivateFileAtomicSync = writePrivateFileAtomicSync,
  ) {
    this.logger = logger.child({ component: "token-store" });
    this.filePath = filePath;
    this.now = now;
    this.leaseMs = leaseMs;
    this.write = write;
    this.loadFromDisk();
  }

  renewToken({ token, auth, preferences }: PushTokenRenewal): void {
    const normalized = token.trim();
    if (!normalized) return;
    const now = this.now();
    const current = this.subscriptions.get(normalized);
    const normalizedPreferences =
      preferences && mergePreferences(current?.preferences, preferences);
    const nextPreferences = normalizedPreferences ?? current?.preferences;
    const preferencesChanged =
      normalizedPreferences !== undefined &&
      !areNotificationPreferencesEqual(current?.preferences, normalizedPreferences);
    const authChanged = !isDeepStrictEqual(current?.auth, auth);

    if (
      current !== undefined &&
      current.expiresAt - now > this.leaseMs / 2 &&
      !preferencesChanged &&
      !authChanged
    ) {
      return;
    }
    const next = new Map(this.subscriptions);
    next.set(normalized, {
      expiresAt: now + this.leaseMs,
      auth,
      revision: current && !authChanged ? current.revision : this.nextRevision(),
      ...(nextPreferences !== undefined ? { preferences: nextPreferences } : {}),
    });
    if (current && authChanged) {
      // If the write below fails, the phone belongs to nobody rather than to the previous login.
      const withoutToken = new Map(this.subscriptions);
      withoutToken.delete(normalized);
      this.subscriptions = withoutToken;
      this.unsaved = true;
    }
    this.persist(next);
    this.subscriptions = next;
    this.logger.debug({ total: this.subscriptions.size }, "Renewed token");
  }

  revokeToken(token: string): void {
    const normalized = token.trim();
    if (!normalized) return;
    if (!this.subscriptions.has(normalized)) return;
    const next = new Map(this.subscriptions);
    next.delete(normalized);
    this.persist(next);
    this.subscriptions = next;
    this.logger.debug({ total: this.subscriptions.size }, "Revoked token");
  }

  /**
   * Drops every subscription `matches` accepts. Unlike `revokeToken`, it holds in this process even
   * when the file cannot be written, which throws `PushChangeNotSavedError`. Later reads and changes
   * write it again.
   */
  revokeWhere(matches: (auth: PushSubscriptionAuth | null) => boolean): void {
    const next = new Map(this.subscriptions);
    for (const [token, entry] of this.subscriptions) {
      if (matches(entry.auth)) next.delete(token);
    }
    if (next.size !== this.subscriptions.size || this.unsaved) this.applyNow(next);
  }

  /** Replaces the `auth` of each bound subscription `update` changes. Holds like `revokeWhere`. */
  updateAuth(update: (auth: PushSubscriptionAuth) => PushSubscriptionAuth): void {
    const next = new Map(this.subscriptions);
    let changed = this.unsaved;
    for (const [token, entry] of this.subscriptions) {
      if (entry.auth === null) continue;
      const auth = update(entry.auth);
      if (isDeepStrictEqual(auth, entry.auth)) continue;
      next.set(token, { ...entry, auth, revision: this.nextRevision() });
      changed = true;
    }
    if (changed) this.applyNow(next);
  }

  private nextRevision(): number {
    this.lastRevision += 1;
    return this.lastRevision;
  }

  private applyNow(next: Map<string, StoredSubscriptionEntry>): void {
    this.subscriptions = next;
    this.unsaved = true;
    try {
      this.persist(next);
    } catch (error) {
      throw new PushChangeNotSavedError(error);
    }
  }

  getActiveSubscriptions(): PushTokenSubscription[] {
    const now = this.now();
    const active = new Map(this.subscriptions);
    for (const [token, entry] of this.subscriptions) {
      if (entry.expiresAt <= now) {
        active.delete(token);
      }
    }
    if (active.size !== this.subscriptions.size || this.unsaved) {
      try {
        this.persist(active);
        this.subscriptions = active;
      } catch {
        // Keep the previous state so a later send retries pruning. Expired tokens
        // are still excluded from this delivery.
      }
    }
    return Array.from(active, ([token, entry]) => ({
      token,
      expiresAt: entry.expiresAt,
      auth: entry.auth,
      revision: entry.revision,
      ...(entry.preferences !== undefined ? { preferences: entry.preferences } : {}),
    }));
  }

  getActiveTokens(): string[] {
    return this.getActiveSubscriptions().map((entry) => entry.token);
  }

  private loadFromDisk(): void {
    try {
      if (!existsSync(this.filePath)) {
        return;
      }
      ensurePrivateFile(this.filePath);
      const raw = readFileSync(this.filePath, "utf-8");
      const parsed = JSON.parse(raw) as { subscriptions?: unknown; tokens?: unknown };
      const loaded = new Map<string, StoredSubscriptionEntry>();
      const subscriptions = Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [];
      for (const value of subscriptions) {
        const parsedEntry = parsePersistedSubscription(value);
        if (parsedEntry) {
          const [token, entry] = parsedEntry;
          loaded.set(token, { ...entry, revision: this.nextRevision() });
        } else {
          this.logger.warn("Dropped an unreadable push subscription");
        }
      }
      this.subscriptions = loaded;

      const legacyTokens = Array.isArray(parsed.tokens)
        ? parsed.tokens.filter((token): token is string => typeof token === "string")
        : [];
      if (legacyTokens.length > 0) {
        const migrated = new Map(loaded);
        const expiresAt = this.now() + this.leaseMs;
        for (const token of legacyTokens) {
          const normalized = token.trim();
          if (normalized) {
            const existing = migrated.get(normalized);
            migrated.set(normalized, {
              expiresAt,
              auth: existing?.auth ?? null,
              revision: existing?.revision ?? this.nextRevision(),
              ...(existing?.preferences !== undefined ? { preferences: existing.preferences } : {}),
            });
          }
        }
        this.persist(migrated);
        this.subscriptions = migrated;
      }
      this.logger.info({ total: this.subscriptions.size }, "Loaded push tokens");
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn({ err }, "Failed to load push tokens");
    }
  }

  private persist(subscriptions: ReadonlyMap<string, StoredSubscriptionEntry>): void {
    try {
      const payload =
        JSON.stringify(
          {
            subscriptions: Array.from(subscriptions, ([token, entry]) => ({
              token,
              expiresAt: new Date(entry.expiresAt).toISOString(),
              ...(entry.auth !== null ? { auth: entry.auth } : {}),
              ...(entry.preferences !== undefined ? { preferences: entry.preferences } : {}),
            })),
          },
          null,
          2,
        ) + "\n";
      this.write(this.filePath, payload);
      this.unsaved = false;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.warn({ err }, "Failed to persist push tokens");
      throw err;
    }
  }
}
