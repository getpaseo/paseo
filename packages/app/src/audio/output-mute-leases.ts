import type { OutputMuteLease } from "./output-mute.types";

let nextLeaseNumber = 0;

/**
 * Holds the leases of one JS runtime and reports the set whenever it has changed by the end of a
 * turn, so a lease released at once is never reported. Applying the set is up to the receiver.
 */
export function createOutputMuteLeases(
  onChange: (leaseIds: string[]) => void,
): () => OutputMuteLease {
  const held = new Set<string>();
  let reported = "";

  function reportAfterTurn(): void {
    queueMicrotask(() => {
      const leaseIds = [...held];
      if (leaseIds.join() === reported) return;
      reported = leaseIds.join();
      onChange(leaseIds);
    });
  }

  return () => {
    nextLeaseNumber += 1;
    const leaseId = `lease-${nextLeaseNumber}`;
    held.add(leaseId);
    reportAfterTurn();
    return {
      release() {
        if (held.delete(leaseId)) reportAfterTurn();
      },
    };
  };
}
