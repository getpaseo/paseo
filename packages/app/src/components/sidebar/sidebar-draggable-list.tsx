import { useCallback, useContext, useSyncExternalStore } from "react";
import { DraggableList, type DraggableListProps } from "@/components/draggable-list";
import { isNative } from "@/constants/platform";
import { SidebarRowRevealContext } from "./sidebar-list-scroll";

const noopSubscribe = () => () => {};

export function SidebarDraggableList<T>({
  kind,
  ...props
}: DraggableListProps<T> & { kind: "project" | "workspace" }) {
  const store = useContext(SidebarRowRevealContext);
  const readKey = useCallback(() => {
    const request = store?.getState().request;
    if (!request || !isNative) return null;
    if (kind === "project") return request.projectKey ?? null;
    return request.key.startsWith("workspace:") ? request.key.slice("workspace:".length) : null;
  }, [kind, store]);
  const key = useSyncExternalStore(
    isNative && store ? store.subscribe : noopSubscribe,
    readKey,
    readKey,
  );
  const index =
    key === null ? -1 : props.data.findIndex((item, i) => props.keyExtractor(item, i) === key);
  return <DraggableList {...props} retainedIndex={index >= 0 ? index : undefined} />;
}
