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
}

export interface DesktopWindowOwner<TNavigationTarget> {
  openPrimary(input?: {
    initialRoute?: string | null;
    pendingProjectPath?: string | null;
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
  // Only windows created through this owner (primary and additional) are app
  // windows. Browser popups and other auxiliary windows report their
  // webContents to Electron's global window list, but must never receive
  // deep-link navigation or satisfy restoreWhenActivated.
  const ownedWebContentsIds = new Set<number>();
  let navigationWindowCreation: Promise<void> | null = null;

  const ownedWindows = (): OwnedDesktopWindow<TNavigationTarget>[] =>
    port.windows().filter((window) => ownedWebContentsIds.has(window.webContentsId));
  const focusedOwnedWindow = (): OwnedDesktopWindow<TNavigationTarget> | null => {
    const focused = port.focusedWindow();
    return focused && ownedWebContentsIds.has(focused.webContentsId) ? focused : null;
  };

  const open = async (input: {
    initialRoute: string | null;
    pendingProjectPath: string | null;
    restoreWindowState: boolean;
  }): Promise<void> => {
    await port.create({
      initialRoute: input.initialRoute,
      restoreWindowState: input.restoreWindowState,
      onCreated: (webContentsId) => {
        ownedWebContentsIds.add(webContentsId);
        pendingProjects.set(webContentsId, input.pendingProjectPath);
      },
      onClosed: (webContentsId) => {
        ownedWebContentsIds.delete(webContentsId);
        pendingProjects.delete(webContentsId);
      },
    });
  };

  const owner: DesktopWindowOwner<TNavigationTarget> = {
    openPrimary: (input = {}) =>
      open({
        initialRoute: input.initialRoute ?? null,
        pendingProjectPath: input.pendingProjectPath ?? null,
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
      const windows = ownedWindows();
      const window =
        (preferred && ownedWebContentsIds.has(preferred.webContentsId) && !preferred.isDestroyed()
          ? preferred
          : null) ??
        focusedOwnedWindow() ??
        windows.find((candidate) => candidate.isVisible()) ??
        windows[0];
      if (!window || window.isDestroyed()) {
        if (!navigationWindowCreation) {
          navigationWindowCreation = owner
            .openPrimary({ initialRoute: port.navigationRoute(target) })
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
      if (ownedWindows().length === 0) await owner.openPrimary();
    },
    takePendingProject: (webContentsId) => pendingProjects.take(webContentsId),
  };
  return owner;
}
