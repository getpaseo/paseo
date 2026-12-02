export const DEFAULT_MAX_SESSION_INFLIGHT_REQUESTS = 256;
// Owner spans local clients. Healthy peaks were at most 43, versus 6.5k–13k during floods.
export const DEFAULT_MAX_PRINCIPAL_INFLIGHT_REQUESTS = 1024;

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
