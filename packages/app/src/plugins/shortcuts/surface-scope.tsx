import type { ReactNode } from "react";
import { ActionScope, useActionScope } from "@/actions";
import { PLUGIN_SURFACE_SCOPE } from "./ids";

/**
 * The scope of one mounted plugin screen, panel or popover. A plugin's
 * handlers and scopes belong to it, so they run only while the surface is the
 * one the user is in: the focused screen, the focused pane, or the open popover.
 */
export function PluginSurfaceScope({ active, children }: { active: boolean; children: ReactNode }) {
  const activation = useActionScope(PLUGIN_SURFACE_SCOPE, { active });
  return <ActionScope activation={activation}>{children}</ActionScope>;
}
