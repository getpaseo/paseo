import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

interface TokenEntry {
  token: string;
  hash: string;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Owns per-agent capability tokens authenticating local agent processes to the
 * daemon's `/_internal/mcp/agents` endpoint. Tokens are 256-bit random values indexed by
 * SHA-256 hash for O(1) lookup and invalidated as soon as the bound agent
 * closes, archives, deletes, or the daemon stops. The registry is memory only;
 * the token of a process that can outlive the daemon is also in that process's
 * private record, from which the next daemon restores it.
 */
export class AgentMcpTokenRegistry {
  private readonly byHash = new Map<string, string>();
  private readonly byAgent = new Map<string, TokenEntry>();

  issue(agentId: string): string {
    const existing = this.byAgent.get(agentId);
    if (existing) {
      return existing.token;
    }

    const token = randomBytes(32).toString("base64url");
    this.restore(agentId, token);
    return token;
  }

  /** Accepts a token again that an agent process started by an earlier daemon still presents. */
  restore(agentId: string, token: string): void {
    this.revoke(agentId);
    const hash = hashToken(token);
    this.byAgent.set(agentId, { token, hash });
    this.byHash.set(hash, agentId);
  }

  get(agentId: string): string | null {
    return this.byAgent.get(agentId)?.token ?? null;
  }

  resolve(token: string): string | null {
    if (!token) {
      return null;
    }

    const hash = hashToken(token);
    const agentId = this.byHash.get(hash);
    if (!agentId) {
      return null;
    }

    const entry = this.byAgent.get(agentId);
    if (!entry) {
      return null;
    }

    const provided = Buffer.from(token);
    const expected = Buffer.from(entry.token);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return null;
    }

    return agentId;
  }

  revoke(agentId: string): void {
    const existing = this.byAgent.get(agentId);
    if (!existing) {
      return;
    }
    this.byAgent.delete(agentId);
    this.byHash.delete(existing.hash);
  }

  clear(): void {
    this.byAgent.clear();
    this.byHash.clear();
  }
}
