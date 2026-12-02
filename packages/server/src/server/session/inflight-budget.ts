export class InflightBudget {
  private inflight = 0;

  constructor(private readonly cap: number) {}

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
  }
}
