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
  navigationRoute(target: TNavigationTarget): string | null;
  deliverNavigation(webContentsId: number, target: TNavigationTarget): TNavigationTarget | null;
}

interface PrimaryWindowOptions {
  initialRoute?: string | null;
  pendingProjectPath?: string | null;
}

export interface DesktopWindowOwner<TNavigationTarget> {
  openPrimary(input?: PrimaryWindowOptions): Promise<OwnedDesktopWindow<TNavigationTarget>>;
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
  let primaryWindowCreation: Promise<OwnedDesktopWindow<TNavigationTarget>> | null = null;
  let linkSequence = 0;

  const open = async (input: {
    initialRoute: string | null;
    pendingProjectPath: string | null;
    restoreWindowState: boolean;
  }): Promise<OwnedDesktopWindow<TNavigationTarget>> => {
    return port.create({
      initialRoute: input.initialRoute,
      restoreWindowState: input.restoreWindowState,
      onCreated: (webContentsId) => pendingProjects.set(webContentsId, input.pendingProjectPath),
      onClosed: (webContentsId) => pendingProjects.delete(webContentsId),
    });
  };

  function openPrimary(input: PrimaryWindowOptions = {}) {
    primaryWindowCreation ??= open({
      initialRoute: input.initialRoute ?? null,
      pendingProjectPath: input.pendingProjectPath ?? null,
      restoreWindowState: true,
    }).finally(() => {
      primaryWindowCreation = null;
    });
    return primaryWindowCreation;
  }

  const owner: DesktopWindowOwner<TNavigationTarget> = {
    openPrimary,
    async openAdditional(input = {}) {
      await open({
        initialRoute: null,
        pendingProjectPath: input.pendingProjectPath ?? null,
        restoreWindowState: false,
      });
    },
    async openOrFocusNavigation(target, options) {
      const sequence = ++linkSequence;
      const preferred = options?.preferredWindow;
      const windows = port.windows().filter((candidate) => !candidate.isDestroyed());
      const focused = port.focusedWindow();
      let window =
        (preferred && !preferred.isDestroyed() ? preferred : null) ??
        (focused && !focused.isDestroyed() ? focused : null) ??
        windows.find((candidate) => candidate.isVisible()) ??
        windows[0];
      if (!window) {
        const route = port.navigationRoute(target);
        const opensAtTarget = !primaryWindowCreation && route !== null;
        window = await openPrimary({ initialRoute: route });
        if (sequence !== linkSequence || opensAtTarget || window.isDestroyed()) return;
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
