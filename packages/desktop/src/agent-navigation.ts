import {
  buildInternalLinkRoute,
  parseInternalLink,
  type PaseoInternalLinkTarget,
} from "@getpaseo/protocol/internal-link";

export function parseInternalLinkFromArgv(argv: string[]): PaseoInternalLinkTarget | null {
  for (const arg of argv) {
    const target = parseInternalLink(arg);
    if (target) {
      return target;
    }
  }
  return null;
}

// Only the renderer can check an installed plugin's contributions, including on cold start.
export function initialNavigationRoute(target: PaseoInternalLinkTarget): string | null {
  return target.kind === "plugin-surface" ? null : buildInternalLinkRoute(target);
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
