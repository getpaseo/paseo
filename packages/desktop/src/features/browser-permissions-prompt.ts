import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_BROWSER_PROFILE_SLUG,
  isNamedBrowserProfileSlug,
  parseBrowserPartition,
} from "./browser-partition.js";
import { extractOrigin } from "./session-permissions.js";

/**
 * Permissions a page in the embedded browser may ask the user about. Everything
 * else stays denied without a prompt, including device permissions
 * (USB/serial/Bluetooth/HID), which this slice never exposes.
 */
export const PROMPTABLE_BROWSER_PERMISSIONS = [
  "media",
  "geolocation",
  "notifications",
  "clipboard-read",
] as const;

export type PromptableBrowserPermission = (typeof PROMPTABLE_BROWSER_PERMISSIONS)[number];

export type BrowserPermissionDecision = "allow-once" | "allow-always" | "block";

/**
 * How long a permission prompt stays on screen before it resolves as block.
 * 60s is long enough to read the origin and decide, and bounds how long a
 * hostile page can hold its permission callback (and future prompts behind
 * the per-origin queue) open by doing nothing.
 */
export const BROWSER_PERMISSION_PROMPT_TIMEOUT_MS = 60_000;

/** Host-renderer event carrying a permission prompt from main to the owning window. */
export const BROWSER_PERMISSION_PROMPT_EVENT = "paseo:event:browser-permission-request";

const GRANTS_FILENAME = "browser-permission-grants.json";
const MAX_REQUEST_ID_LENGTH = 128;

const promptablePermissionSet = new Set<string>(PROMPTABLE_BROWSER_PERMISSIONS);
const decisionSet = new Set<string>(["allow-once", "allow-always", "block"]);

export function isPromptableBrowserPermission(
  value: unknown,
): value is PromptableBrowserPermission {
  return typeof value === "string" && promptablePermissionSet.has(value);
}

function isBrowserPermissionDecision(value: unknown): value is BrowserPermissionDecision {
  return typeof value === "string" && decisionSet.has(value);
}

/**
 * Normalizes a requesting origin for grant keys. Only http/https origins can
 * hold a grant: the embedded browser only navigates those, and opaque origins
 * (`null`, `data:`, `javascript:`, unparseable input) fail closed here.
 */
export function normalizeBrowserPermissionOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const origin = extractOrigin(raw);
  if (origin === null) {
    return null;
  }
  return origin.startsWith("https://") || origin.startsWith("http://") ? origin : null;
}

export interface BrowserPermissionPromptRequest {
  requestId: string;
  partition: string;
  browserId: string | null;
  hostWebContentsId: number | null;
  origin: string;
  permission: PromptableBrowserPermission;
  mediaTypes: string[];
}

export type BrowserPermissionPromptFn = (
  request: BrowserPermissionPromptRequest,
) => Promise<BrowserPermissionDecision>;

export interface BrowserPermissionGrant {
  partition: string;
  origin: string;
  permission: PromptableBrowserPermission;
}

export interface BrowserPermissionGrantSnapshot extends BrowserPermissionGrant {
  profileSlug: string;
}

export interface BrowserPermissionRequestInput {
  partition: string;
  origin: string;
  permission: string;
  browserId?: string | null;
  hostWebContentsId?: number | null;
  mediaTypes?: readonly string[];
}

export interface BrowserPermissionGrantInput {
  partition: string;
  origin: string;
  permission: string;
}

export interface BrowserPermissionServiceError {
  kind: "load-failed" | "persist-failed";
  partition?: string;
  origin?: string;
  permission?: string;
}

export interface BrowserPermissionService {
  /** Resolved once initial load finished (loading itself is synchronous, see factory). */
  ready: Promise<void>;
  hasGrant(input: BrowserPermissionGrantInput): boolean;
  listGrants(): BrowserPermissionGrantSnapshot[];
  revokeGrant(input: BrowserPermissionGrantInput): Promise<boolean>;
  revokeGrantsForProfile(slug: string): Promise<number>;
  requestPermission(input: BrowserPermissionRequestInput): Promise<boolean>;
}

export interface TimerPort {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const globalTimerPort: TimerPort = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

interface PendingPrompt {
  hostWebContentsId: number;
  resolve(decision: BrowserPermissionDecision): void;
  timer: unknown;
}

export interface BrowserPermissionPromptTransport {
  ask(request: BrowserPermissionPromptRequest): Promise<BrowserPermissionDecision>;
  resolveReply(
    reply: { requestId: string; decision: BrowserPermissionDecision },
    senderHostWebContentsId: number,
  ): boolean;
}

/**
 * Correlates prompts shown by a host window with the reply that comes back
 * over IPC. A reply is only accepted from the exact host window the prompt
 * was sent to; expiry resolves as block and late replies are ignored.
 */
export function createBrowserPermissionPromptTransport(options: {
  sendPrompt(hostWebContentsId: number, request: BrowserPermissionPromptRequest): void;
  timeoutMs?: number;
  timers?: TimerPort;
}): BrowserPermissionPromptTransport {
  const timers = options.timers ?? globalTimerPort;
  const timeoutMs = options.timeoutMs ?? BROWSER_PERMISSION_PROMPT_TIMEOUT_MS;
  const pending = new Map<string, PendingPrompt>();

  function settle(requestId: string, entry: PendingPrompt, decision: BrowserPermissionDecision) {
    if (pending.get(requestId) !== entry) {
      return;
    }
    pending.delete(requestId);
    timers.clearTimeout(entry.timer);
    entry.resolve(decision);
  }

  return {
    ask(request) {
      if (request.hostWebContentsId === null) {
        return Promise.resolve("block");
      }
      const hostWebContentsId = request.hostWebContentsId;
      return new Promise<BrowserPermissionDecision>((resolve) => {
        const existing = pending.get(request.requestId);
        if (existing) {
          settle(request.requestId, existing, "block");
        }
        const entry: PendingPrompt = { hostWebContentsId, resolve, timer: null };
        entry.timer = timers.setTimeout(() => {
          settle(request.requestId, entry, "block");
        }, timeoutMs);
        pending.set(request.requestId, entry);
        try {
          options.sendPrompt(hostWebContentsId, request);
        } catch {
          settle(request.requestId, entry, "block");
        }
      });
    },
    resolveReply(reply, senderHostWebContentsId) {
      const entry = pending.get(reply.requestId);
      if (!entry || entry.hostWebContentsId !== senderHostWebContentsId) {
        return false;
      }
      settle(reply.requestId, entry, reply.decision);
      return true;
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function grantKey(grant: BrowserPermissionGrant): string {
  return `${grant.partition}\n${grant.origin}\n${grant.permission}`;
}

function coerceStoredGrant(value: unknown): BrowserPermissionGrant | null {
  if (!isRecord(value)) {
    return null;
  }
  const partition = value.partition;
  if (typeof partition !== "string" || parseBrowserPartition(partition) === null) {
    return null;
  }
  if (!isPromptableBrowserPermission(value.permission)) {
    return null;
  }
  const origin = normalizeBrowserPermissionOrigin(value.origin);
  // Stored origins must already be normalized; anything else is dropped.
  if (origin === null || origin !== value.origin) {
    return null;
  }
  return { partition, origin, permission: value.permission };
}

function coerceGrantInput(input: {
  partition: unknown;
  origin: unknown;
  permission: unknown;
}): BrowserPermissionGrant | null {
  if (typeof input.partition !== "string" || parseBrowserPartition(input.partition) === null) {
    return null;
  }
  if (!isPromptableBrowserPermission(input.permission)) {
    return null;
  }
  const origin = normalizeBrowserPermissionOrigin(input.origin);
  if (origin === null) {
    return null;
  }
  return { partition: input.partition, origin, permission: input.permission };
}

interface PersistedGrantsDocument {
  version: 1;
  grants: BrowserPermissionGrant[];
}

/** Validates an IPC permission reply; every payload from the renderer is untrusted. */
export function parseBrowserPermissionReply(
  input: unknown,
): { requestId: string; decision: BrowserPermissionDecision } | null {
  if (!isRecord(input) || typeof input.requestId !== "string") {
    return null;
  }
  const requestId = input.requestId.trim();
  if (requestId.length === 0 || requestId.length > MAX_REQUEST_ID_LENGTH) {
    return null;
  }
  if (!isBrowserPermissionDecision(input.decision)) {
    return null;
  }
  return { requestId, decision: input.decision };
}

/** Validates an IPC revoke payload against the same closed allowlists as grants. */
export function parseBrowserPermissionRevokeInput(input: unknown): BrowserPermissionGrant | null {
  if (!isRecord(input)) {
    return null;
  }
  return coerceGrantInput({
    partition: input.partition,
    origin: input.origin,
    permission: input.permission,
  });
}

/** Reads a profile slug from an IPC payload given either as a string or `{ slug }`. */
export function parseBrowserPermissionProfileSlug(input: unknown): string | null {
  let slug: unknown;
  if (typeof input === "string") {
    slug = input;
  } else if (isRecord(input)) {
    slug = input.slug;
  }
  if (typeof slug !== "string") {
    return null;
  }
  return slug === DEFAULT_BROWSER_PROFILE_SLUG || isNamedBrowserProfileSlug(slug) ? slug : null;
}

export function createBrowserPermissionService(options: {
  userDataPath: string;
  prompt: BrowserPermissionPromptFn;
  onError?: (error: BrowserPermissionServiceError) => void;
}): BrowserPermissionService {
  const filePath = path.join(options.userDataPath, GRANTS_FILENAME);
  const grants = new Map<string, BrowserPermissionGrant>();
  let persistQueue: Promise<void> = Promise.resolve();

  function loadSync(): void {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      options.onError?.({ kind: "load-failed" });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      options.onError?.({ kind: "load-failed" });
      return;
    }
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.grants)) {
      options.onError?.({ kind: "load-failed" });
      return;
    }
    for (const entry of parsed.grants) {
      const grant = coerceStoredGrant(entry);
      if (grant) {
        grants.set(grantKey(grant), grant);
      }
    }
  }

  // The permission check handler is synchronous, so the (tiny) grants file is
  // read once up front instead of gating every check on an async load.
  loadSync();

  function persist(context: BrowserPermissionGrant): Promise<void> {
    async function write(): Promise<void> {
      await mkdir(options.userDataPath, { recursive: true });
      // Serialize inside write(), after the first await: a queued write must
      // reflect the map as it stands when it runs, so a rollback of an
      // earlier failed write (grants.set/delete in the caller, which runs as
      // microtasks before this mkdir continuation) is not overwritten by a
      // snapshot captured at persist() call time.
      const document: PersistedGrantsDocument = {
        version: 1,
        grants: [...grants.values()].sort((a, b) => grantKey(a).localeCompare(grantKey(b))),
      };
      const contents = `${JSON.stringify(document, null, 2)}\n`;
      const tempPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
      try {
        await writeFile(tempPath, contents, "utf8");
        await rename(tempPath, filePath);
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
    }
    const queued = persistQueue.then(write, write);
    persistQueue = queued.catch(() => undefined);
    return queued.catch((error: unknown) => {
      options.onError?.({
        kind: "persist-failed",
        partition: context.partition,
        origin: context.origin,
        permission: context.permission,
      });
      throw error;
    });
  }

  function hasGrant(input: BrowserPermissionGrantInput): boolean {
    const grant = coerceGrantInput(input);
    return grant !== null && grants.has(grantKey(grant));
  }

  const pendingByKey = new Map<string, Promise<boolean>>();
  const queueTailByOrigin = new Map<string, Promise<void>>();

  async function requestPermission(input: BrowserPermissionRequestInput): Promise<boolean> {
    const grant = coerceGrantInput(input);
    if (grant === null) {
      return false;
    }
    if (grants.has(grantKey(grant))) {
      return true;
    }
    const key = grantKey(grant);
    const pending = pendingByKey.get(key);
    if (pending) {
      return pending;
    }

    const originKey = `${grant.partition}\n${grant.origin}`;
    const previous = queueTailByOrigin.get(originKey) ?? Promise.resolve();
    const mediaTypes = (input.mediaTypes ?? []).filter(
      (type) => type === "audio" || type === "video",
    );

    const execute = async (): Promise<boolean> => {
      // A prompt queued ahead of this one may have granted the same permission.
      if (grants.has(key)) {
        return true;
      }
      let decision: unknown;
      try {
        decision = await options.prompt({
          requestId: randomUUID(),
          partition: grant.partition,
          browserId: input.browserId ?? null,
          hostWebContentsId: input.hostWebContentsId ?? null,
          origin: grant.origin,
          permission: grant.permission,
          mediaTypes,
        });
      } catch {
        return false;
      }
      if (decision === "allow-always") {
        grants.set(key, grant);
        try {
          await persist(grant);
        } catch {
          // Fail closed: a grant that cannot be persisted is not kept.
          grants.delete(key);
          return false;
        }
        return true;
      }
      return decision === "allow-once";
    };

    // Start immediately when this origin has no prompt in flight so the first
    // prompt is delivered synchronously; queue behind the tail otherwise.
    const queued: Promise<boolean> = queueTailByOrigin.has(originKey)
      ? previous.then(execute, execute)
      : execute();
    pendingByKey.set(key, queued);
    const tail: Promise<void> = queued.then(
      () => undefined,
      () => undefined,
    );
    queueTailByOrigin.set(originKey, tail);
    try {
      return await queued;
    } finally {
      if (pendingByKey.get(key) === queued) {
        pendingByKey.delete(key);
      }
      if (queueTailByOrigin.get(originKey) === tail) {
        queueTailByOrigin.delete(originKey);
      }
    }
  }

  return {
    ready: Promise.resolve(),
    hasGrant,
    listGrants() {
      return [...grants.values()]
        .sort((a, b) => grantKey(a).localeCompare(grantKey(b)))
        .flatMap((grant) => {
          const profileSlug = parseBrowserPartition(grant.partition)?.profileSlug;
          return profileSlug ? [{ ...grant, profileSlug }] : [];
        });
    },
    async revokeGrant(input) {
      const grant = coerceGrantInput(input);
      if (grant === null) {
        return false;
      }
      const key = grantKey(grant);
      if (!grants.has(key)) {
        return false;
      }
      grants.delete(key);
      try {
        await persist(grant);
      } catch {
        grants.set(key, grant);
        return false;
      }
      return true;
    },
    async revokeGrantsForProfile(slug) {
      if (slug !== DEFAULT_BROWSER_PROFILE_SLUG && !isNamedBrowserProfileSlug(slug)) {
        return 0;
      }
      const removed = [...grants.values()].filter(
        (grant) => parseBrowserPartition(grant.partition)?.profileSlug === slug,
      );
      if (removed.length === 0) {
        return 0;
      }
      for (const grant of removed) {
        grants.delete(grantKey(grant));
      }
      try {
        await persist(removed[0] as BrowserPermissionGrant);
      } catch {
        for (const grant of removed) {
          grants.set(grantKey(grant), grant);
        }
        return 0;
      }
      return removed.length;
    },
    requestPermission,
  };
}
