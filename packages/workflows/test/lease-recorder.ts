import type { ActiveAuthLease, IntegrationAuthSlot } from "../src/index.js";

export interface IssuedLease extends ActiveAuthLease {
  readonly env: Readonly<Record<string, string>>;
}

export interface LeaseCall {
  readonly op: "mint" | "revoke";
  readonly leaseId: string;
}

export type LeaseRecorder = ReturnType<typeof createLeaseRecorder>;

/**
 * The fake behind every integration auth slot. Tests compare requests and cleanup against what it
 * issued, so the id and env formats stay private to it.
 */
export function createLeaseRecorder() {
  const issued: IssuedLease[] = [];
  const revoked: string[] = [];
  const active = new Set<string>();
  /** Mints and revoke attempts, in call order. */
  const calls: LeaseCall[] = [];
  const faults = {
    /** Integrations whose `revoke` throws. */
    unrevocable: new Set<string>(),
    /** Once this many leases are issued, `mint` throws. */
    mintLimit: Number.POSITIVE_INFINITY,
  };

  const auth = (integrationId: string): IntegrationAuthSlot => ({
    async mint() {
      if (issued.length >= faults.mintLimit) {
        throw new Error("mint refused");
      }
      const leaseId = `${integrationId}_lease_${issued.length + 1}`;
      const env = { [`${integrationId.toUpperCase()}_TOKEN`]: `secret_${leaseId}` };
      issued.push({ integrationId, leaseId, env });
      active.add(leaseId);
      calls.push({ op: "mint", leaseId });
      return { leaseId, env };
    },
    async revoke(leaseId) {
      calls.push({ op: "revoke", leaseId });
      if (faults.unrevocable.has(integrationId)) {
        throw new Error("revoke unavailable");
      }
      active.delete(leaseId);
      revoked.push(leaseId);
    },
  });

  const issuedIds = (): string[] => issued.map((lease) => lease.leaseId);

  /** Marks this moment. The returned function lists what happened after it. */
  const checkpoint = () => {
    const from = { calls: calls.length, issued: issued.length };
    return () => ({ calls: calls.slice(from.calls), issuedIds: issuedIds().slice(from.issued) });
  };

  return { auth, issued, issuedIds, revoked, active, calls, checkpoint, faults };
}
