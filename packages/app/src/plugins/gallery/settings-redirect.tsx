import { Redirect, type Href } from "expo-router";
import { useLayoutEffect } from "react";
import { choosePluginHost } from "./scope-store";

/** Sends a Settings → Plugins link to Plugins, on the host the link was for. */
export function PluginSettingsRedirect({ serverId, href }: { serverId: string; href: Href }) {
  useLayoutEffect(() => choosePluginHost(serverId), [serverId]);
  return <Redirect href={href} />;
}
