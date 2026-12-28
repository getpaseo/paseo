export interface OwnedWindowRegistry<TWindow> {
  add(window: TWindow): void;
  remove(webContentsId: number): void;
  windows(): TWindow[];
  focused(window: TWindow | null): TWindow | null;
}

export function createOwnedWindowRegistry<TWindow>(input: {
  webContentsId: (window: TWindow) => number;
  isDestroyed: (window: TWindow) => boolean;
}): OwnedWindowRegistry<TWindow> {
  const windowsByWebContentsId = new Map<number, TWindow>();

  return {
    add(window) {
      windowsByWebContentsId.set(input.webContentsId(window), window);
    },
    remove(webContentsId) {
      windowsByWebContentsId.delete(webContentsId);
    },
    windows() {
      const windows: TWindow[] = [];
      for (const [webContentsId, window] of windowsByWebContentsId) {
        if (input.isDestroyed(window)) {
          windowsByWebContentsId.delete(webContentsId);
          continue;
        }
        windows.push(window);
      }
      return windows;
    },
    focused(window) {
      if (!window || input.isDestroyed(window)) return null;
      const registered = windowsByWebContentsId.get(input.webContentsId(window));
      if (!registered || input.isDestroyed(registered)) return null;
      return registered;
    },
  };
}
