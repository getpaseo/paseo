export class InflightBudget {
  private inflight = 0;

  constructor(private readonly cap: number) {}

  get atCapacity(): boolean {
    return this.inflight >= this.cap;
  }

  tryAcquire(): boolean {
    if (this.atCapacity) return false;
    this.inflight++;
    return true;
  }

  release(): void {
    this.inflight--;
  }
}
