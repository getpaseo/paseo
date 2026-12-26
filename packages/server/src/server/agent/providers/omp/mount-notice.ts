import { TimelineDeliveryHistory } from "../../timeline-delivery.js";
import { OmpNoticeEventSchema } from "./rpc-types.js";

// OMP 18.x announces device mounts as an info notice `xd://: mounted a, b; unmounted c` with
// source `xdev`. Each OMP process diffs against the tools it had at startup, so every relaunch of
// the same session (idle collection, reload, mode change) announces again every MCP server that
// connects after OMP's startup wait. A relaunch never reports a device that went missing while
// no process ran, and has no RPC that lists mounted devices, so a device that vanishes and later
// remounts in a new process looks identical to one that was present all along.
const MOUNT_NOTICE_PREFIX = "xd://: ";
const MOUNT_NOTICE_SOURCE = "xdev";
const MOUNT_NOTICE_LEVEL = "info";
const MOUNTED_PREFIX = "mounted ";
const UNMOUNTED_PREFIX = "unmounted ";

export interface OmpMountNotice {
  mounted: readonly string[];
  unmounted: readonly string[];
}

function parseNames(list: string): string[] | null {
  const names = list.split(",").map((name) => name.trim());
  return names.every((name) => name.length > 0) ? names : null;
}

/** Reads an OMP `notice` event as an xd:// mount change, or null for any other notice. */
export function parseOmpMountNotice(event: unknown): OmpMountNotice | null {
  const parsed = OmpNoticeEventSchema.safeParse(event);
  if (!parsed.success) return null;
  const { level, message, source } = parsed.data;
  if (level !== MOUNT_NOTICE_LEVEL) return null;
  if (source !== undefined && source !== MOUNT_NOTICE_SOURCE) return null;
  if (!message.startsWith(MOUNT_NOTICE_PREFIX)) return null;

  const mounted: string[] = [];
  const unmounted: string[] = [];
  for (const segment of message.slice(MOUNT_NOTICE_PREFIX.length).split(";")) {
    const part = segment.trim();
    let target: string[];
    let names: string[] | null;
    if (part.startsWith(UNMOUNTED_PREFIX)) {
      target = unmounted;
      names = parseNames(part.slice(UNMOUNTED_PREFIX.length));
    } else if (part.startsWith(MOUNTED_PREFIX)) {
      target = mounted;
      names = parseNames(part.slice(MOUNTED_PREFIX.length));
    } else {
      return null;
    }
    if (!names) return null;
    target.push(...names);
  }
  return mounted.length > 0 || unmounted.length > 0 ? { mounted, unmounted } : null;
}

type OmpMountState = "mounted" | "unmounted";

/** Last announced state per device, independent of the runtime that delivered it. */
export class OmpMountNoticeLedger {
  private readonly announced = new Map<string, { state: OmpMountState; seq: number }[]>();

  announces(notice: OmpMountNotice): boolean {
    return (
      notice.mounted.some((name) => this.announced.get(name)?.at(-1)?.state !== "mounted") ||
      notice.unmounted.some((name) => this.announced.get(name)?.at(-1)?.state !== "unmounted")
    );
  }

  recordDelivered(notice: OmpMountNotice, seq?: number): void {
    for (const name of notice.mounted) this.record(name, "mounted", seq);
    for (const name of notice.unmounted) this.record(name, "unmounted", seq);
  }

  private record(name: string, state: OmpMountState, seq?: number): void {
    const changes = this.announced.get(name) ?? [];
    if (changes.at(-1)?.state === state) return;
    if (seq === undefined) changes.length = 0;
    changes.push({ state, seq: seq ?? 0 });
    this.announced.set(name, changes);
  }

  rewind(retireFromSeq: number): void {
    for (const [name, changes] of this.announced) {
      while (changes.length && changes[changes.length - 1].seq >= retireFromSeq) changes.pop();
      if (!changes.length) this.announced.delete(name);
    }
  }
}

export class OmpMountNoticeLedgers {
  private readonly byAgentId = new Map<string, TimelineDeliveryHistory>();

  forAgent(agentId: string): TimelineDeliveryHistory {
    let ledger = this.byAgentId.get(agentId);
    if (!ledger) {
      ledger = new TimelineDeliveryHistory();
      this.byAgentId.set(agentId, ledger);
    }
    return ledger;
  }
}
