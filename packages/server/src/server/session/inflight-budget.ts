export const DEFAULT_MAX_SESSION_INFLIGHT_REQUESTS = 256;
// 2x the host-link cap (4x256) so one saturated link cannot exhaust the owner budget
// shared by all local clients; healthy peaks were <=43, floods 6.5k-13k.
export const DEFAULT_MAX_PRINCIPAL_INFLIGHT_REQUESTS = 2048;

export class InflightBudget {
  private inflight = 0;

  constructor(
    readonly cap: number,
    private readonly onIdle?: () => void,
  ) {}

  get idle(): boolean {
    return this.inflight === 0;
  }

  get atCapacity(): boolean {
    return this.inflight >= this.cap;
  }

  tryAcquire(allowOverflow = false): boolean {
    if (this.inflight >= this.cap * (allowOverflow ? 2 : 1)) return false;
    this.inflight++;
    return true;
  }

  release(): void {
    this.inflight--;
    if (this.idle) this.onIdle?.();
  }
}
