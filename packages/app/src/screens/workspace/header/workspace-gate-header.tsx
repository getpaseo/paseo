import { MenuHeader } from "@/components/headers/menu-header";
import { useIncomingTitle } from "./use-header-bindings";

/** The header over a workspace that cannot be shown: the menu, and where a switch is heading. */
export function WorkspaceGateHeader() {
  return <MenuHeader title={useIncomingTitle()} />;
}
