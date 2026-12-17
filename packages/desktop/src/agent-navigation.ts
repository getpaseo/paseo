import { parseInternalLink, type PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";

export function parseInternalLinkFromArgv(argv: string[]): PaseoInternalLinkTarget | null {
  for (const arg of argv) {
    const target = parseInternalLink(arg);
    if (target) {
      return target;
    }
  }
  return null;
}

export class InternalNavigationInbox<TTarget = PaseoInternalLinkTarget> {
  private readonly readyWindows = new Set<number>();
  private readonly pendingByWindow = new Map<number, TTarget>();

  windowLoading(webContentsId: number): void {
    this.readyWindows.delete(webContentsId);
  }

  windowReady(webContentsId: number): TTarget | null {
    this.readyWindows.add(webContentsId);
    const pending = this.pendingByWindow.get(webContentsId) ?? null;
    this.pendingByWindow.delete(webContentsId);
    return pending;
  }

  deliverOrQueue(webContentsId: number, target: TTarget): TTarget | null {
    if (this.readyWindows.has(webContentsId)) {
      return target;
    }
    this.pendingByWindow.set(webContentsId, target);
    return null;
  }

  removeWindow(webContentsId: number): void {
    this.readyWindows.delete(webContentsId);
    this.pendingByWindow.delete(webContentsId);
  }
}

/**
 * FIFO queue for internal deep links that arrive before desktop bootstrap
 * completes. Targets queued before start() are delivered in order once start()
 * runs; targets enqueued after start() join the same serialized delivery chain
 * so they can never overtake pending targets or race bootstrap completion.
 */
export class PendingNavigationQueue<TTarget> {
  private readonly pending: TTarget[] = [];
  private started = false;
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly deliver: (target: TTarget) => Promise<void>,
    private readonly onError: (error: unknown, target: TTarget) => void,
  ) {}

  enqueue(target: TTarget): void {
    if (!this.started) {
      this.pending.push(target);
      return;
    }
    this.schedule(target);
  }

  hasPending(): boolean {
    return this.pending.length > 0;
  }

  start(): Promise<void> {
    if (!this.started) {
      this.started = true;
      const queued = this.pending.splice(0);
      for (const target of queued) {
        this.schedule(target);
      }
    }
    return this.tail;
  }

  private schedule(target: TTarget): void {
    this.tail = this.tail
      .catch(() => undefined)
      .then(async () => {
        try {
          await this.deliver(target);
        } catch (error) {
          try {
            this.onError(error, target);
          } catch {
            // An error reporter failure must never poison the delivery chain.
          }
        }
        return undefined;
      });
  }
}
