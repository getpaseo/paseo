import type { MobilePanelSelection } from "@/stores/panel-store";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

type Destination = ActiveWorkspaceSelection & { name: string };

export function createWorkspaceSwitch(deps: {
  present(title: string | null): void;
  prepare(destination: Destination): () => void;
  exists(destination: Destination): boolean;
  navigate(destination: Destination): void;
}) {
  let pending: {
    destination: Destination;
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
    getSnapshot: () => pending?.destination ?? null,
    cancel,
    select,
    begin(next: Destination, close: () => number) {
      cancel();
      deps.present(next.name);
      try {
        const revision = close();
        pending = { destination: next, revision, opening: false, release: deps.prepare(next) };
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
        deps.navigate(next);
      } catch (error) {
        cancel();
        throw error;
      }
    },
    laidOut({ serverId, workspaceId }: ActiveWorkspaceSelection) {
      if (
        pending?.opening &&
        pending.destination.serverId === serverId &&
        pending.destination.workspaceId === workspaceId
      )
        cancel();
    },
    routeAction(noop: boolean) {
      if (pending?.opening && noop) cancel();
    },
  };
}
