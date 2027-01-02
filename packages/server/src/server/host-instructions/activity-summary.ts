import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import {
  AgentStatusSchema,
  ActivitySharingPolicySchema,
  type ActivitySharingPolicy,
} from "@getpaseo/protocol/messages";
import { z } from "zod";
import type { ManagedAgent } from "../agent/agent-manager.js";
import type { StoredAgentRecord } from "../agent/agent-storage.js";
import { extractAttention } from "../persistence-hooks.js";
import { InstructionFileWriter, readInstructionFile } from "./storage.js";

const Id = z.string().min(1).max(256);
const Time = z.number().int().min(0).max(8_640_000_000_000_000);
export const SummaryRequest = z.object({
  action: z.literal("activity_summary"),
  receiverId: Id,
  workspaceId: Id,
  since: Time.optional(),
  cursor: z.string().min(1).max(4096).optional(),
});
export type SummaryRequest = z.infer<typeof SummaryRequest>;

export const ActivityRow = z.object({
  agentId: Id,
  status: AgentStatusSchema,
  updatedAt: Time,
  outcome: z.enum(["completed", "failed", "cancelled", "unknown"]),
  needsAttention: z.boolean(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable(),
  attentionAt: Time.nullable(),
});
export type ActivityRow = z.infer<typeof ActivityRow>;

function isVisibleInWorkspace(
  agent: { workspaceId?: string; internal?: boolean; background?: boolean },
  workspaceId: string,
): boolean {
  return agent.workspaceId === workspaceId && !agent.internal && !agent.background;
}

export function projectActivityRow(
  workspaceId: string,
  stored: StoredAgentRecord,
  live: ManagedAgent | null,
): ActivityRow | null {
  if (
    stored.archivedAt ||
    !isVisibleInWorkspace(stored, workspaceId) ||
    (live && !isVisibleInWorkspace(live, workspaceId))
  )
    return null;

  const lastStatus =
    stored.lastStatus === "running" || stored.lastStatus === "initializing"
      ? "closed"
      : stored.lastStatus;
  const row = ActivityRow.safeParse({
    agentId: stored.id,
    status: live?.lifecycle ?? lastStatus,
    updatedAt: Math.max(
      live?.updatedAt.getTime() ?? Date.parse(stored.updatedAt),
      stored.lifecycleChangedAt ?? 0,
    ),
    outcome: live?.lastTurnOutcome ?? stored.lastTurnOutcome ?? "unknown",
    ...summarizeAttention(stored, live),
  });
  return row.success ? row.data : null;
}

function summarizeAttention(stored: StoredAgentRecord, live: ManagedAgent | null) {
  if (live?.pendingPermissions.size) {
    return { needsAttention: true, attentionReason: "permission", attentionAt: null };
  }
  const attention = live?.attention ?? extractAttention(stored);
  if (!attention.requiresAttention) {
    return { needsAttention: false, attentionReason: null, attentionAt: null };
  }
  const time = attention.attentionTimestamp.getTime();
  return {
    needsAttention: true,
    attentionReason: attention.attentionReason,
    attentionAt: Number.isFinite(time) ? time : null,
  };
}

export const SummaryPage = z.object({
  rows: z.array(ActivityRow).max(100),
  checkpoint: Time.optional(),
  nextCursor: z.string().max(4096).optional(),
});

const Credential = z.object({
  id: z.uuid(),
  sourceId: Id,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
const Grant = z.union([
  Credential.extend({ workspaceId: Id }),
  Credential.extend({ policy: ActivitySharingPolicySchema }),
]);
type Grant = z.infer<typeof Grant>;

function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export class ActivitySummaryGrants {
  // Only active grants reach disk. A failed install or daemon restart leaves
  // the last committed scope and its credentials intact.
  private readonly pending = new Map<string, { grant: Grant; expiresAt: number }>();

  private constructor(
    private grants: Grant[],
    private readonly writer: InstructionFileWriter,
  ) {}

  static async open(home: string) {
    const file = path.join(home, "host-instructions", "activity-summary-grants.json");
    return new ActivitySummaryGrants(
      await readInstructionFile(file, z.array(Grant).parse, []),
      new InstructionFileWriter(file),
    );
  }

  flush() {
    return this.writer.settled();
  }

  list() {
    return this.writer.readSettled(() => {
      const summaryGrants = [];
      const summaryPolicies = [];
      for (const grant of this.grants) {
        const { id, sourceId } = grant;
        if ("policy" in grant) summaryPolicies.push({ id, sourceId, policy: grant.policy });
        else summaryGrants.push({ id, sourceId, workspaceId: grant.workspaceId });
      }
      return { summaryGrants, summaryPolicies };
    });
  }

  hasSavedAllow(sourceId: string, workspaceId: string) {
    return this.grants.some(
      (grant) =>
        grant.sourceId === sourceId &&
        "policy" in grant &&
        grant.policy.overrides.some(
          (rule) => rule.workspaceId === workspaceId && rule.access === "allow",
        ),
    );
  }

  async issue(
    sourceId: string,
    scope: { workspaceId: string } | { policy: ActivitySharingPolicy },
    deferActivation = false,
  ) {
    // Older clients must never add a grant around a policy exclusion.
    if (
      "workspaceId" in scope &&
      this.grants.some((g) => g.sourceId === sourceId && "policy" in g)
    ) {
      throw new Error("Update Paseo to edit activity sharing for this host");
    }
    const id = randomUUID();
    const token = `${id}.${randomBytes(32).toString("base64url")}`;
    const grant = { id, sourceId, ...scope, digest: digest(token) };
    this.discardPending(sourceId);
    if (deferActivation) {
      this.pending.set(id, { grant, expiresAt: Date.now() + 120_000 });
    } else {
      await this.replace(grant);
    }
    return { id, token };
  }

  private discardPending(sourceId: string) {
    for (const [id, entry] of this.pending) {
      if (entry.grant.sourceId === sourceId || entry.expiresAt <= Date.now())
        this.pending.delete(id);
    }
  }

  async activate(id: string) {
    const entry = this.pending.get(id);
    this.pending.delete(id);
    if (!entry || entry.expiresAt <= Date.now()) throw new Error("Activity summary setup expired");
    await this.replace(entry.grant);
  }

  private async replace(next: Grant) {
    this.grants = [
      ...this.grants.filter(
        (grant) =>
          grant.sourceId !== next.sourceId ||
          ("workspaceId" in next &&
            "workspaceId" in grant &&
            grant.workspaceId !== next.workspaceId),
      ),
      next,
    ];
    await this.writer.persist(this.grants);
  }

  async revoke(id: string) {
    if (this.pending.delete(id)) return;
    const current = this.grants.find((entry) => entry.id === id);
    if (current) this.discardPending(current.sourceId);
    this.grants = this.grants.filter((grant) => grant.id !== id);
    await this.writer.persist(this.grants);
  }

  async installationStatus(token: string, workspaceId?: string) {
    return this.writer.readSettled(() => {
      const id = token.slice(0, 36);
      const active = this.grants.find((entry) => entry.id === id);
      const staged = this.pending.get(id);
      const grant = active ?? staged?.grant;
      if (
        !grant ||
        ("workspaceId" in grant ? grant.workspaceId : undefined) !== workspaceId ||
        !timingSafeEqual(Buffer.from(grant.digest, "hex"), Buffer.from(digest(token), "hex"))
      )
        return "revoked";
      if (active) return "active";
      return staged && staged.expiresAt > Date.now() ? "pending" : "revoked";
    });
  }

  async authenticate(token: string) {
    return this.writer.readSettled(() => {
      const grant = this.grants.find((entry) => entry.id === token.slice(0, 36));
      if (
        !grant ||
        !timingSafeEqual(Buffer.from(grant.digest, "hex"), Buffer.from(digest(token), "hex"))
      )
        return null;
      return grant;
    });
  }
}

export function sharesWorkspace(grant: Grant, workspaceId: string) {
  if ("workspaceId" in grant) return grant.workspaceId === workspaceId;
  const rule = grant.policy.overrides.find((entry) => entry.workspaceId === workspaceId);
  return rule ? rule.access === "allow" : grant.policy.defaultAccess === "all";
}

const Cursor = z.tuple([Time, Time, Time, Id]);

export function summaryWindow(request: SummaryRequest, key: string, token: string) {
  const sign = (body: string) =>
    createHmac("sha256", key).update(token).update(".").update(body).digest("base64url");
  const since = request.since ?? 0;
  if (!request.cursor) return { since, until: Date.now(), sign };
  const [body, signature, extra] = request.cursor.split(".");
  if (
    !body ||
    !signature ||
    extra !== undefined ||
    signature.length !== 43 ||
    !timingSafeEqual(Buffer.from(sign(body)), Buffer.from(signature, "ascii"))
  ) {
    return null;
  }
  const [start, until, afterTime, afterId] = Cursor.parse(
    JSON.parse(Buffer.from(body, "base64url").toString("utf8")),
  );
  if (request.since !== undefined) return null;
  return { since: start, until, afterTime, afterId, sign };
}

export function paginateSummary(
  rows: ActivityRow[],
  { since, until, afterTime, afterId, sign }: NonNullable<ReturnType<typeof summaryWindow>>,
): z.infer<typeof SummaryPage> {
  const page = rows
    .filter(
      ({ updatedAt, agentId }) =>
        updatedAt >= since &&
        updatedAt < until &&
        (afterTime === undefined ||
          updatedAt > afterTime ||
          (updatedAt === afterTime && agentId > (afterId ?? ""))),
    )
    .sort(
      (left, right) =>
        left.updatedAt - right.updatedAt ||
        (left.agentId < right.agentId ? -1 : Number(left.agentId !== right.agentId)),
    )
    .slice(0, 101);
  if (page.length <= 100) return { rows: page, checkpoint: Math.max(since, until) };
  page.pop();
  const last = page[99];
  if (!last) throw new Error("Missing activity cursor row");
  const body = Buffer.from(JSON.stringify([since, until, last.updatedAt, last.agentId])).toString(
    "base64url",
  );
  return { rows: page, nextCursor: `${body}.${sign(body)}` };
}
