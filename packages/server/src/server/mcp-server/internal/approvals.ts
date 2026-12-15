import { createHash, randomBytes, randomInt } from "node:crypto";
import type { DaemonPermission, McpServerApproval } from "@getpaseo/protocol/messages";
import type { AuthorizationRequest } from "./oauth.js";

const APPROVAL_TTL_MS = 3 * 60_000;
const MAX_PENDING_APPROVALS = 20;
const APPROVAL_CODE_TTL_MS = 10 * 60_000;
const MAX_APPROVAL_CODES = 10;
// Crockford base32 without I, L, O and U, so a code read aloud or retyped stays unambiguous.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 10;

export type ApprovalState =
  | { state: "pending" }
  | { state: "approved"; permissions: DaemonPermission[] }
  | { state: "denied" };

export interface BrowserApproval {
  request: AuthorizationRequest;
  approval: McpServerApproval;
  outcome: ApprovalState;
}

interface PendingApproval {
  approval: McpServerApproval;
  browserKey: string;
  request: AuthorizationRequest;
  outcome: ApprovalState;
  timer: ReturnType<typeof setTimeout>;
}

interface ApprovalCode {
  permissions: DaemonPermission[];
  expiresAtMs: number;
}

export class ApprovalLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalLimitError";
  }
}

function verificationCode(): string {
  const digits = String(randomInt(0, 1_000_000)).padStart(6, "0");
  return `${digits.slice(0, 3)}-${digits.slice(3)}`;
}

function newApprovalCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let code = "";
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

function normalizeApprovalCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/gu, "").replace(/[IL]/gu, "1").replace(/O/gu, "0");
}

function hashCode(normalized: string): string {
  return createHash("sha256").update(normalized).digest("hex");
}

/** One authorization attempt: the same client with the same PKCE challenge. */
function attemptKey(request: AuthorizationRequest): string {
  return `${request.client.clientId}\n${request.codeChallenge}`;
}

/**
 * Sign-ins waiting for the owner, and owner-minted approval codes. Both live only in memory and
 * expire quickly. A browser holds a secret key to its sign-in; Paseo clients see only the public ID.
 *
 * Waiting sign-ins are capped, so anyone who can reach the listener can fill them. Approval codes
 * therefore never need a waiting slot: a code approves an authorization request directly.
 */
export class Approvals {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly byBrowserKey = new Map<string, string>();
  private readonly codes = new Map<string, ApprovalCode>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly now: () => Date) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Approvals the owner can still decide. */
  list(): McpServerApproval[] {
    return [...this.pending.values()]
      .filter((entry) => entry.outcome.state === "pending")
      .map((entry) => structuredClone(entry.approval));
  }

  /**
   * Starts waiting for the owner, or returns the sign-in already waiting for this attempt, so a
   * reloaded authorize page does not ask the owner twice.
   */
  open(request: AuthorizationRequest): { browserKey: string; approval: McpServerApproval } {
    const waiting = this.entryForAttempt(request);
    if (waiting) return { browserKey: waiting.browserKey, approval: { ...waiting.approval } };
    if (this.pending.size >= MAX_PENDING_APPROVALS) {
      throw new ApprovalLimitError("Too many sign-ins are waiting. Try again in a few minutes.");
    }
    const id = randomBytes(12).toString("base64url");
    const browserKey = randomBytes(32).toString("base64url");
    const createdAt = this.now();
    const approval: McpServerApproval = {
      id,
      clientName: request.client.name,
      redirectHost: new URL(request.redirectUri).host,
      verificationCode: verificationCode(),
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + APPROVAL_TTL_MS).toISOString(),
    };
    const timer = setTimeout(() => this.remove(id), APPROVAL_TTL_MS);
    timer.unref?.();
    this.pending.set(id, {
      approval,
      browserKey,
      request,
      outcome: { state: "pending" },
      timer,
    });
    this.byBrowserKey.set(browserKey, id);
    this.changed();
    return { browserKey, approval: { ...approval } };
  }

  /** The sign-in a browser key belongs to, or null once it expired or finished. */
  find(browserKey: string): BrowserApproval | null {
    const entry = this.entryForBrowser(browserKey);
    if (!entry) return null;
    return { request: entry.request, approval: { ...entry.approval }, outcome: entry.outcome };
  }

  /** Returns false when the approval expired, finished, or was already decided. */
  decide(
    approvalId: string,
    decision: { kind: "approve"; permissions: DaemonPermission[] } | { kind: "deny" },
  ): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry || this.expired(entry) || entry.outcome.state !== "pending") return false;
    entry.outcome =
      decision.kind === "approve"
        ? { state: "approved", permissions: [...decision.permissions] }
        : { state: "denied" };
    this.changed();
    return true;
  }

  /**
   * Spends a valid approval code on `request` and returns the permissions it grants, or null when
   * the code is wrong or expired. A sign-in waiting for the same attempt is settled with it.
   * Codes carry 50 random bits and at most ten are open, so guessing one is not practical.
   */
  redeemCode(request: AuthorizationRequest, input: string): DaemonPermission[] | null {
    const normalized = normalizeApprovalCode(input);
    if (normalized.length !== CODE_LENGTH) return null;
    const key = hashCode(normalized);
    const code = this.codes.get(key);
    if (!code || code.expiresAtMs <= this.now().getTime()) return null;
    this.codes.delete(key);
    const waiting = this.entryForAttempt(request);
    if (waiting) this.remove(waiting.approval.id);
    return [...code.permissions];
  }

  createCode(permissions: readonly DaemonPermission[]): { code: string; expiresAt: string } {
    const nowMs = this.now().getTime();
    for (const [key, code] of this.codes) {
      if (code.expiresAtMs <= nowMs) this.codes.delete(key);
    }
    if (this.codes.size >= MAX_APPROVAL_CODES) {
      throw new ApprovalLimitError(
        `At most ${MAX_APPROVAL_CODES} approval codes can be open. Wait for one to expire.`,
      );
    }
    const code = newApprovalCode();
    const expiresAtMs = nowMs + APPROVAL_CODE_TTL_MS;
    this.codes.set(hashCode(normalizeApprovalCode(code)), {
      permissions: [...permissions],
      expiresAtMs,
    });
    return { code, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  /** Forgets a sign-in after its browser was sent back to the app. */
  finish(browserKey: string): void {
    const id = this.byBrowserKey.get(browserKey);
    if (id) this.remove(id);
  }

  /** Forgets every waiting sign-in and approval code, as when sign-in is turned off. */
  clear(): void {
    const hadPending = this.pending.size > 0;
    for (const entry of this.pending.values()) clearTimeout(entry.timer);
    this.pending.clear();
    this.byBrowserKey.clear();
    this.codes.clear();
    if (hadPending) this.changed();
  }

  private entryForBrowser(browserKey: string): PendingApproval | null {
    const id = this.byBrowserKey.get(browserKey);
    const entry = id ? this.pending.get(id) : undefined;
    if (!entry) return null;
    if (this.expired(entry)) {
      this.remove(entry.approval.id);
      return null;
    }
    return entry;
  }

  private entryForAttempt(request: AuthorizationRequest): PendingApproval | null {
    const key = attemptKey(request);
    for (const entry of this.pending.values()) {
      if (attemptKey(entry.request) !== key) continue;
      if (entry.outcome.state === "pending" && !this.expired(entry)) return entry;
    }
    return null;
  }

  private expired(entry: PendingApproval): boolean {
    return Date.parse(entry.approval.expiresAt) <= this.now().getTime();
  }

  private remove(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    this.byBrowserKey.delete(entry.browserKey);
    this.changed();
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
