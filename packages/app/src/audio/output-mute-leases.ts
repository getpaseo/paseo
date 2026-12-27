import type { OutputMuteLease } from "./output-mute.types";

let nextLeaseNumber = 0;

/**
 * Holds the leases of one JS runtime and hands each settled set to `apply`, one call at a time.
 * A lease taken and released before its turn never reaches `apply`.
 */
export function createOutputMuteLeases(
  apply: (leaseIds: string[]) => Promise<void>,
): () => OutputMuteLease {
  const held = new Set<string>();
  // Null once an `apply` fails: whether it took effect is unknown, so the next change resends.
  let applied: string | null = "";
  let applying = false;

  async function applyLatest(): Promise<void> {
    if (applying) return;
    applying = true;
    // Let the caller's turn finish so an immediate release cancels out.
    await Promise.resolve();
    let failed = false;
    let leaseIds = [...held];
    while (leaseIds.join() !== applied) {
      const attempted = leaseIds;
      try {
        await apply(attempted);
        applied = attempted.join();
        failed = false;
      } catch {
        applied = null;
        failed = true;
      }
      leaseIds = [...held];
      // Retry only for a changed set; a dead backend must not spin.
      if (failed && leaseIds.join() === attempted.join()) break;
    }
    applying = false;
  }

  return () => {
    nextLeaseNumber += 1;
    const leaseId = `lease-${nextLeaseNumber}`;
    held.add(leaseId);
    void applyLatest();
    return {
      release() {
        if (held.delete(leaseId)) void applyLatest();
      },
    };
  };
}
