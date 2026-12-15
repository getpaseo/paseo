import type { MobilePanelSelection } from "@/stores/panel-store";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

type Destination = ActiveWorkspaceSelection & { name: string };

export function createWorkspaceSwitch(deps: {
  present(title: string | null): void;
  prepare(destination: Destination): () => void;
  exists(destination: Destination): boolean;
  navigate(destination: Destination): void;
}) {
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  let token = 0;
  let pending: {
    destination: Destination & { token: number };
    revision: number;
    release: () => void;
    opening: boolean;
  } | null = null;
  function cancel() {
    if (!pending) return;
    const { release } = pending;
    pending = null;
    deps.present(null);
    release();
    notify();
  }
  function select(selection: MobilePanelSelection) {
    if (
      pending &&
      (selection.revision > pending.revision ||
        (selection.revision === pending.revision && selection.target !== "agent"))
    )
      cancel();
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getOpening: () => (pending?.opening ? pending.destination : null),
    getSnapshot: () => pending?.destination ?? null,
    cancel,
    select,
    begin(next: Destination, close: () => number) {
      cancel();
      deps.present(next.name);
      try {
        const revision = close();
        pending = {
          destination: { ...next, token: ++token },
          revision,
          opening: false,
          release: deps.prepare(next),
        };
      } catch (error) {
        deps.present(null);
        throw error;
      }
    },
    settle(selection: MobilePanelSelection) {
      select(selection);

      if (!pending || pending.opening || pending.revision !== selection.revision) return;
      const next = pending.destination;
      if (!deps.exists(next)) return cancel();
      pending.opening = true;
      try {
        notify();
        deps.navigate(next);
      } catch (error) {
        cancel();
        throw error;
      }
    },
    laidOut(destination: Destination & { token: number }) {
      if (pending?.opening && pending.destination === destination) cancel();
    },
    routeAction(noop: boolean) {
      if (pending?.opening && noop) cancel();
    },
  };
}
