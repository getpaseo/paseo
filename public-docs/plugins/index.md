---
title: Plugin quickstart
description: Scaffold, install, reload, share, and debug a trusted Paseo plugin.
nav: Plugin quickstart
order: 50
category: Extend
---

# Plugin quickstart

A plugin is a TypeScript project installed into one Paseo daemon. It can add
[screens and sidebar items](/docs/reference/plugins#screens-and-sidebar-items),
[workspace panels](/docs/reference/plugins#workspace-panels),
[file panels](/docs/reference/plugins#file-panels),
[Command Center items](/docs/reference/plugins#command-center-items),
[slash commands](/docs/reference/plugins#slash-commands),
[Markdown matchers](/docs/reference/plugins#markdown-matchers),
[composer items](/docs/reference/plugins#composer-items),
[New workspace items](/docs/reference/plugins#new-workspace-items),
[composer pills](/docs/reference/plugins#composer-pills),
[timeline items](/docs/reference/plugins#timeline-items),
[themes](/docs/reference/plugins#contribute-a-theme),
[attachment sources](/docs/reference/plugins#add-a-composer-attachment-source),
[lifecycle hooks](/docs/reference/plugins#hooks), and
[daemon-side RPCs](/docs/reference/plugins#add-plugin-specific-backend-behavior). It can also
[connect a coding agent as a provider](/docs/plugins/providers) or replace the sidebar with a
[custom sidebar view](/docs/plugins/sidebar-views). Client contributions run on every Paseo client
connected to that daemon, including mobile.

Browse [published plugins](https://paseo.sh/plugins), then install one on your daemon:

```bash
paseo plugin add owner/slug
```

Or open **Plugins** (from the sidebar or **Settings → Plugins**), open the **⋯** menu, choose
**Install from source**, paste `owner/slug`, check the selected hosts under **Install on** if you
have multiple hosts (every eligible host is preselected), and select **Install**.
Paseo installs the registry's reviewed artifact. Use `git:owner/repository` or a full Git URL
when you want to install directly from a Git repository.

## Create a plugin

Use an absolute path on the daemon machine:

```bash
paseo plugin init /absolute/path/to/workspace-plugin
cd /absolute/path/to/workspace-plugin
npm install
```

`init` writes a strict TypeScript project and does not run the package manager. `npm install` adds
development dependencies for typechecking and tests only; Paseo supplies the plugin SDK, React,
React Native, TanStack Query, and Zod at runtime.

The scaffold is a working plugin: a screen, opened from the sidebar, with a button that asks the
daemon for a greeting through an RPC.

```text
workspace-plugin/
  paseo-plugin.json      # plugin ID and supported Paseo versions
  index.client.tsx       # runs in the Paseo app
  index.server.ts        # runs in a daemon subprocess
  client/greeting.tsx    # the screen component
  client/web.ts          # the only file allowed to touch browser APIs
  server/greeting.ts     # the RPC handler
  shared/greeting.ts     # the RPC contract, imported by both
  package.json
  tsconfig.json
```

Each entry default-exports one function that registers contributions and returns a cleanup
function. `index.client.tsx` registers the screen and the sidebar item that opens it:

```tsx
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { GreetingScreen } from "./client/greeting";

function GreetingItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="MessageCircle"
      active={currentScreen?.screenId === "greeting"}
      onPress={() => openScreen({ screenId: "greeting" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "greeting", title: "Greeting", Component: GreetingScreen });
  client.addSidebarHeaderItem({ id: "greeting", title: "Greeting", Component: GreetingItem });
  return () => {};
}
```

`index.server.ts` registers the handler for the contract in `shared/greeting.ts`:

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createGreeting } from "./server/greeting";
import { greetingRpc } from "./shared/greeting";

export default function contribute(server: PluginServerContext) {
  server.handle(greetingRpc, createGreeting);
  return () => {};
}
```

> **Plugin RPCs and subscriptions are Owner-only by default.** Any `defineRpc` or `defineSubscription` that omits `permissions` requires `["daemon.manage"]`. Collaborators still see the plugin UI, then get denied on every call unless you declare a permission they hold (such as `permissions: ["workspace.read"]` or `["workspace.write"]`). Inside handlers, use `context.paseo` so Paseo enforces the caller's live permissions instead of the Owner-level `server.paseo` service account. See [daemon-side RPCs](/docs/reference/plugins#add-plugin-specific-backend-behavior).

Client contribution IDs (screens, panels, sidebar views and items, Command Center items, client slash command names, settings screens, themes, attachment sources, buttons, and timeline items) must match `/^[a-z][a-z0-9-]*$/` (lowercase kebab-case, with no `.` or `_`). Daemon RPC and subscription names allow `.` and `_`, and action/keybinding IDs allow `.`. Import `CONTRIBUTION_ID` or `assertContributionId` from `@getpaseo/plugin` in tests to check IDs before loading.

The directory is the boundary. Code under `client/` compiles only into the app bundle, code under
`server/` only into the daemon bundle, and `shared/` into both. Importing across that line, adding
a code file at the root, or importing a `node:` module from client code is a compile error. A
plugin with no daemon-side work can omit `index.server.ts`; a plugin with no UI can omit
`index.client.tsx`.

Client code runs on phones, in browsers and Electron, and in the native GPUI desktop client. The
project typechecks without the DOM library, so `document` and `window` are errors outside
`client/web.ts`, which shows how to gate a browser-only API behind `Platform.OS` with a native
fallback. See [Cross-platform rules](/docs/reference/plugins#cross-platform-rules) before writing UI.

## Install and try it

Plugins are trusted, unsandboxed code: server code and preparation commands run with the daemon
user's access on the daemon machine, and client code runs inside the Paseo app. Installing a plugin
means you trust that codebase, its dependencies, and its future updates.

Open **Plugins** (from the sidebar or **Settings → Plugins**), open the **⋯** menu, and turn on
**Enable plugins** (or **Enable plugins on `<host>`** when multiple hosts are configured) for the
daemon you are installing into. It is
the global switch for every plugin on that daemon. It is also the root `pluginsEnabled` field in the
daemon's `config.json`; after editing the file, apply it with `paseo reload --json`. An automated
tool must read the current value and get your explicit permission before turning it on.

Then typecheck and install:

```bash
npm run typecheck
paseo plugin install /absolute/path/to/workspace-plugin
paseo plugin ls
```

Or install the directory from the app:

1. Open **Plugins** from the sidebar or **Settings → Plugins**.
2. Open the **⋯** menu and choose **Install from source**.
3. Paste `/absolute/path/to/workspace-plugin` into **Plugin source**.
4. When multiple hosts are configured, keep only the target host checked under **Install on** (every eligible host is preselected).
5. Select **Install** (or **Install on `<host>`**). The app uses the plugin ID from `paseo-plugin.json`.

The source field also accepts Git repositories, npm packages, and plugin subdirectories. See
[Plugin sources](/docs/reference/plugins#plugin-sources) for the accepted syntax and resolution
rules. If the form asks you to update the host, update that host before installing; the existing
management actions remain available.

Each installed plugin row shows its status and description. Use its switch to enable or disable it,
and open its three-dot menu for settings, logs, reload, and removal.

`paseo plugin ls` should report the plugin as `running`. Open Paseo, choose **Greeting** in the
sidebar, and press **Create greeting**. The message comes back from the daemon subprocess through
the RPC.

If the sidebar item is missing, check that **Enable plugins** is on, the plugin is `running`, and
the client is viewing the host you installed into. `paseo plugin logs workspace-plugin` shows the
daemon-side output, including load errors.

## Add a workspace panel

A workspace panel opens as a tab next to agents, terminals, and files. Create `client/overview.tsx`:

```tsx
import { type PluginWorkspacePanelProps, useWorkspace } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text, View } from "react-native";

export function WorkspaceOverview({ theme, layout, workspaceId }: PluginWorkspacePanelProps) {
  const workspace = useWorkspace(workspaceId, ({ name, directory }) => ({
    name,
    directory,
  }));
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: layout.compact ? 16 : 24,
        gap: layout.compact ? 8 : 12,
        backgroundColor: theme.colors.surface0,
      },
      title: { color: theme.colors.foreground, fontSize: layout.compact ? 20 : 24 },
      label: { color: theme.colors.foregroundMuted },
      detail: { color: theme.colors.foreground },
    }),
    [theme, layout.compact],
  );

  return (
    <View style={styles.screen}>
      <Text style={styles.title}>{workspace?.name}</Text>
      <Text style={styles.label}>Directory</Text>
      <Text style={styles.detail}>{workspace?.directory}</Text>
    </View>
  );
}
```

`useWorkspace` reads the fields the panel renders from the app's cached state, without an RPC and
without re-rendering when unrelated fields change. Every `Text` takes its color from
`theme.colors`, and `layout.compact` drives spacing, so the panel works in every Paseo theme and on
phones. See [Theme and layout](/docs/reference/plugins#theme-and-layout) for the token list.

Register the panel and a Command Center item that opens it by adding to `index.client.tsx`:

```tsx
import { WorkspaceOverview } from "./client/overview";

// Inside contribute(client), after the existing registrations:
client.addWorkspacePanel({
  id: "overview",
  title: "Workspace overview",
  icon: "PanelsTopLeft",
  context: "workspace",
  locations: ["workspace", "explorer"],
  Component: WorkspaceOverview,
});
client.addCommandCenterItem({
  id: "open-overview",
  title: "Open workspace overview",
  icon: "PanelsTopLeft",
  context: "workspace",
  onSelect({ workspaceLayout }) {
    workspaceLayout.open({ panelId: "overview" });
  },
});
```

`icon` is a [Lucide](https://lucide.dev/icons/) icon name, inline SVG, or a component. See
[Icons](/docs/reference/plugins#icons).

## Edit and reload

Source changes take effect only when you reload the plugin:

```bash
npm run typecheck
paseo plugin reload workspace-plugin
```

A reload stops the old plugin, runs its cleanup, compiles the current source, and starts it again.
A failed reload stays failed and reports its error in `paseo plugin ls`; fix the source and reload
again.

Open a workspace, press **⌘K** on macOS or **Ctrl+K** on Windows and Linux, and choose **Open
workspace overview**. The panel opens as a workspace tab.

## Install a published plugin

Install a trusted npm plugin using npm on the daemon host:

```bash
paseo plugin install npm:@acme/paseo-review@1.2.0
```

Or open **Plugins** (from the sidebar or **Settings → Plugins**), open the **⋯** menu, choose
**Install from source**, paste the same identifier into **Plugin source**, check the selected hosts
under **Install on** if you have multiple hosts (every eligible host is preselected), and select
**Install**.
The installed row uses the manifest ID and provides the same enable switch, Logs, Reload,
and Remove actions as a directory plugin. npm is needed for acquisition; subsequent loading and
reload use the installed files.

See [Plugin sources](/docs/reference/plugins#plugin-sources) for identifier syntax. To share your
own plugin, follow [Publishing plugins](/docs/plugins/publishing).

Plugins published in a Git repository install by explicit Git shorthand or URL:

```bash
paseo plugin add git:owner/repository
paseo plugin add https://gitlab.com/group/repository.git
paseo plugin add git:owner/monorepo:plugins/workspace
paseo plugin add git:owner/repository --ref main
```

Append `:relative/path` when the plugin lives below the repository root. `--ref` selects the initial
Git content once; omitting it installs the default HEAD. See the
[source reference](/docs/reference/plugins#plugin-sources) for exact syntax.

```bash
paseo plugin ls
paseo plugin update workspace-plugin
paseo plugin update --all
```

`ls` reports source identity and the current installed revision without contacting the remote.
`update` shows a proposed npm or Git revision and asks for approval. npm offers a newer latest
release; Git offers the current default HEAD, regardless of the initial install selector.
Use `--check` to preview only or `--yes` to approve without a prompt.
See the [CLI reference](/docs/reference/plugins#cli-reference) for explicit targets and bulk
updates.

## Read backend logs

Daemon-side handlers and cleanup can use normal Node logging:

```ts
console.log("Refreshing issues");
console.error("Issue refresh failed", error);
```

Read the recent output by opening the plugin in **Plugins** (from the sidebar or
**Settings → Plugins**), opening its **⋯** menu (or the target host row's **⋯** menu under **Hosts**
when multiple hosts are configured), and selecting **Logs**, or use the CLI:

```bash
paseo plugin logs workspace-plugin
paseo plugin logs workspace-plugin --json
```

The tail includes `[paseo]` loading, ready, stopping, and stopped entries, plus compilation and load
failures, and it survives reloads and crashes. Client-side output stays in the app. See
[Debug backend output](/docs/reference/plugins#debug-backend-output) for retention and what not to
log.

## Next

- [Provider plugins](/docs/plugins/providers): connect an agent directly or through ACP, render
  provider-owned timeline items, test it, and publish it.
- [Sidebar views](/docs/plugins/sidebar-views): replace Paseo's sidebar content with a custom React
  Native view.
- [Publishing plugins](/docs/plugins/publishing): share through npm, a private registry, Git, or
  the Paseo plugin registry.
- [Plugin API](/docs/reference/plugins): every contribution type, its fields, lifecycle hooks, the
  runtime modules, hosts, and the CLI.
- [TypeScript SDK](/docs/sdk): the workspace, agent, provider, and configuration API available as
  `paseo` in client and server code.
