export const WORKER_HEARTBEAT_INTERVAL_MS = 1_000;
const MISSED_HEARTBEATS = 60;
const HEALTHY_HEARTBEATS_AFTER_RESTART = 60;

// Count actual probes per ready worker. Wall time can only reset a streak:
// suspend/resume or a clock change must never advance the restart deadline.
export class WorkerLiveness {
  private previousTick: number | undefined;
  private replied = false;
  private missed = 0;
  private healthy = 0;
  private armed = false;

  constructor(private readonly afterRecovery: boolean) {}

  acknowledge(): void {
    this.replied = true;
  }

  beforeHeartbeat(now: number): "armed" | "unresponsive" | null {
    const previous = this.previousTick;
    this.previousTick = now;
    const replied = this.replied;
    this.replied = false;
    if (
      previous === undefined ||
      now <= previous ||
      now - previous > 2 * WORKER_HEARTBEAT_INTERVAL_MS
    ) {
      this.missed = 0;
      this.healthy = 0;
      return null;
    }
    if (replied) {
      this.missed = 0;
      if (this.armed) return null;
      // After a recovery, require a sustained run of successful round trips
      // before another automatic restart can interrupt work.
      this.healthy++;
      if (!this.afterRecovery || this.healthy >= HEALTHY_HEARTBEATS_AFTER_RESTART) {
        this.armed = true;
        return "armed";
      }
    } else {
      this.healthy = 0;
      this.missed++;
      if (this.armed && this.missed === MISSED_HEARTBEATS) {
        return "unresponsive";
      }
    }
    return null;
  }
}
