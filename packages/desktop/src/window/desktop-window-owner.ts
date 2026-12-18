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
  let navigationWindowCreation: Promise<void> | null = null;

  const open = async (input: {
    initialRoute: string | null;
    pendingProjectPath: string | null;
    restoreWindowState: boolean;
  }): Promise<void> => {
    await port.create({
      initialRoute: input.initialRoute,
      restoreWindowState: input.restoreWindowState,
      onCreated: (webContentsId) => pendingProjects.set(webContentsId, input.pendingProjectPath),
      onClosed: (webContentsId) => pendingProjects.delete(webContentsId),
    });
  };

  const revealWindow = (window: OwnedDesktopWindow<TNavigationTarget>): void => {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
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
      const windows = port.windows();
      const window =
        (preferred && !preferred.isDestroyed() ? preferred : null) ??
        port.focusedWindow() ??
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
      revealWindow(window);
      const deliverable = port.deliverNavigation(window.webContentsId, target);
      if (deliverable) window.sendNavigation(deliverable);
    },
    async restoreWhenActivated() {
      const windows = port.windows().filter((candidate) => !candidate.isDestroyed());
      if (windows.length === 0) {
        await owner.openPrimary();
        return;
      }
      const focused = port.focusedWindow();
      const target =
        (focused && !focused.isDestroyed() ? focused : null) ??
        windows.find((candidate) => candidate.isVisible() && !candidate.isMinimized()) ??
        windows[0];
      if (!target || target.isDestroyed()) {
        return;
      }
      revealWindow(target);
    },
    takePendingProject: (webContentsId) => pendingProjects.take(webContentsId),
  };
  return owner;
}
