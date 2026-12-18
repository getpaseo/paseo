import { PendingOpenProjectStore } from "../pending-open-project-store.js";

export interface OwnedDesktopWindow<TNavigationTarget> {
  webContentsId: number;
  isDestroyed(): boolean;
  isVisible(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  sendNavigation(target: TNavigationTarget): void;
}

interface DesktopWindowOwnerPort<TNavigationTarget> {
  create(input: {
    initialRoute: string | null;
    restoreWindowState: boolean;
    onCreated(webContentsId: number): void;
    onClosed(webContentsId: number): void;
  }): Promise<OwnedDesktopWindow<TNavigationTarget>>;
  windows(): OwnedDesktopWindow<TNavigationTarget>[];
  focusedWindow(): OwnedDesktopWindow<TNavigationTarget> | null;
  navigationRoute(target: TNavigationTarget): string;
  deliverNavigation(webContentsId: number, target: TNavigationTarget): TNavigationTarget | null;
  /** When true, also queue `target` for renderer delivery after creating a cold-start window. */
  needsDeliveryOnColdStart?(target: TNavigationTarget): boolean;
}

export interface DesktopWindowOwner<TNavigationTarget> {
  openPrimary(input?: {
    initialRoute?: string | null;
    pendingProjectPath?: string | null;
    initialDeepLink?: TNavigationTarget | null;
  }): Promise<void>;
  openAdditional(input?: { pendingProjectPath?: string | null }): Promise<void>;
  openOrFocusNavigation(
    target: TNavigationTarget,
    options?: { preferredWindow?: OwnedDesktopWindow<TNavigationTarget> | null },
  ): Promise<void>;
  restoreWhenActivated(): Promise<void>;
  takePendingProject(webContentsId: number): string | null;
}

export function createDesktopWindowOwner<TNavigationTarget>(
  port: DesktopWindowOwnerPort<TNavigationTarget>,
): DesktopWindowOwner<TNavigationTarget> {
  const pendingProjects = new PendingOpenProjectStore();
  let navigationWindowCreation: Promise<void> | null = null;

  const open = async (input: {
    initialRoute: string | null;
    pendingProjectPath: string | null;
    initialDeepLink?: TNavigationTarget | null;
    restoreWindowState: boolean;
  }): Promise<void> => {
    await port.create({
      initialRoute: input.initialRoute,
      restoreWindowState: input.restoreWindowState,
      onCreated: (webContentsId) => {
        pendingProjects.set(webContentsId, input.pendingProjectPath);
        if (input.initialDeepLink && port.needsDeliveryOnColdStart?.(input.initialDeepLink)) {
          port.deliverNavigation(webContentsId, input.initialDeepLink);
        }
      },
      onClosed: (webContentsId) => pendingProjects.delete(webContentsId),
    });
  };

  const owner: DesktopWindowOwner<TNavigationTarget> = {
    openPrimary: (input = {}) =>
      open({
        initialRoute: input.initialRoute ?? null,
        pendingProjectPath: input.pendingProjectPath ?? null,
        initialDeepLink: input.initialDeepLink ?? null,
        restoreWindowState: true,
      }),
    openAdditional: (input = {}) =>
      open({
        initialRoute: null,
        pendingProjectPath: input.pendingProjectPath ?? null,
        restoreWindowState: false,
      }),
    async openOrFocusNavigation(target, options) {
      const preferred = options?.preferredWindow;
      const windows = port.windows();
      const window =
        (preferred && !preferred.isDestroyed() ? preferred : null) ??
        port.focusedWindow() ??
        windows.find((candidate) => candidate.isVisible()) ??
        windows[0];
      if (!window || window.isDestroyed()) {
        if (!navigationWindowCreation) {
          navigationWindowCreation = owner
            .openPrimary({
              initialRoute: port.navigationRoute(target),
              initialDeepLink: target,
            })
            .finally(() => {
              navigationWindowCreation = null;
            });
          await navigationWindowCreation;
          return;
        }
        await navigationWindowCreation;
        await owner.openOrFocusNavigation(target, options);
        return;
      }
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      const deliverable = port.deliverNavigation(window.webContentsId, target);
      if (deliverable) window.sendNavigation(deliverable);
    },
    async restoreWhenActivated() {
      if (port.windows().length === 0) await owner.openPrimary();
    },
    takePendingProject: (webContentsId) => pendingProjects.take(webContentsId),
  };
  return owner;
}
