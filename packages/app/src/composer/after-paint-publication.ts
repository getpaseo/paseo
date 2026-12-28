import { afterPaintScheduler, type AfterPaintScheduler } from "@/utils/after-paint-scheduler";

export class AfterPaintPublication<T> {
  private pending: T | null = null;
  private cancelScheduled: (() => void) | null = null;

  constructor(
    private readonly publish: (value: T) => void,
    private readonly scheduler: AfterPaintScheduler = afterPaintScheduler,
  ) {}

  stage(value: T): void {
    this.pending = value;
    if (this.cancelScheduled) return;
    this.cancelScheduled = this.scheduler.schedule(() => {
      this.cancelScheduled = null;
      this.flush();
    });
  }

  flush(): void {
    if (this.pending === null) return;
    this.cancelScheduled?.();
    this.cancelScheduled = null;
    const value = this.pending;
    this.pending = null;
    this.publish(value);
  }

  cancel(): void {
    this.cancelScheduled?.();
    this.cancelScheduled = null;
    this.pending = null;
  }
}
