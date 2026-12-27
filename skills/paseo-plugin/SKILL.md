---
name: paseo-plugin
description: Build and manage trusted Paseo plugins. Use when the user asks to create, edit, install, reload, enable, disable, remove, publish, or troubleshoot a Paseo plugin, or to add a plugin contribution such as a screen, sidebar item, sidebar view, workspace row badge, menu item, or hover button, workspace, agent, or file panel, Command Center item, slash command, header button, composer pill, composer control, attachment source, New workspace field, settings screen, theme, timeline item, code block renderer, lifecycle hook, system prompt instructions, agent tools, MCP servers, agent provider, usage source, worktree manager, plugin RPC or subscription, or Paseo SDK calls from plugin code.
---

# Paseo plugins

Build or manage the plugin that the user asked for. Do the work yourself. Do not send the user to the docs in place of the work.

Use the user's request and the current conversation as input, including any arguments supplied with the skill invocation.

This skill gives the workflow, a map of every contribution, and the rules that break plugins most often. The public docs hold the complete contract of each contribution.

## Read the current contract

Before you write a contribution, read its section in the docs:

- In a Paseo checkout, read the files in `public-docs/plugins/` and `public-docs/reference/plugins.md`. They describe the API of that checkout, including unreleased changes.
- Elsewhere, fetch [https://paseo.sh/llms.txt](https://paseo.sh/llms.txt), then fetch the plugin pages that it lists.
- If the network is not available, continue from this skill.

| Page                                                            | Read it for                                                                                                                          |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [Quickstart](https://paseo.sh/docs/plugins.md)                  | A first plugin, installation, and reload                                                                                             |
| [Plugin API](https://paseo.sh/docs/reference/plugins.md)        | Client contributions, hooks, agent tools, MCP servers, host UI, the Paseo SDK, RPCs, usage sources, worktree managers, CLI, and load |
| [Provider plugins](https://paseo.sh/docs/plugins/providers.md)  | Coding agents added as providers, direct or through ACP                                                                              |
| [Sidebar views](https://paseo.sh/docs/plugins/sidebar-views.md) | Sidebar views and the ref queries that feed them                                                                                     |
| [Publishing](https://paseo.sh/docs/plugins/publishing.md)       | The listing page, npm, Git, and the plugin registry                                                                                  |

If the docs and this skill disagree, follow the docs.

## Choose the contributions

A plugin usually combines several contributions. For example, a slash command calls an RPC, the RPC handler appends a timeline row, and a renderer draws the row.

Build only on the registrations below. If no registration fits what the user wants, tell the user. Do not import Paseo internals or `@getpaseo/plugin/client/host`.

### Client contributions

Register these on `client` in `index.client.tsx`. Each returns a remover. `addHeaderButton` and `addComposerPill` return `{ update, remove }` instead.

| Registration                                    | Use it for                                                                                                                   | Docs section                                 | Example                             |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------------------------------- |
| `addScreen`                                     | A full page of plugin UI. Open it with `openScreen({ screenId, params })`.                                                   | Reference > Screens and sidebar items        | `hosts`                             |
| `addSidebarHeaderItem`, `addSidebarFooterItem`  | Sidebar rows, drawn with `SidebarRow`, that open a screen or a popover                                                       | Reference > Sidebar items                    | `hosts`                             |
| `addSidebarView`                                | A replacement for the sidebar list. The user selects it in Settings > Sidebar.                                               | Sidebar views                                | `sidebar-views`                     |
| `addWorkspaceRowBadgeItem`                      | Badges under each workspace title, drawn with `WorkspaceRowBadge`                                                            | Reference > Workspace row badge items        | `workspace-row-badges`              |
| `addWorkspaceRowMenuItem`                       | Items in each workspace's sidebar menu, drawn with `WorkspaceRowMenuItem`. Pass `button` to offer one as a hover button too. | Reference > Workspace row menu items         | `workspace-row-menu-items`          |
| `addWorkspacePanel`, `addAgentPanel`            | A tab beside agents, terminals, and files. Add `locations: ["explorer"]` to show it in the Explorer.                         | Reference > Workspace panels                 | `local-plugin`                      |
| `addFilePanel`                                  | A view or editor for files that match `files: { extensions, filenames }`                                                     | Reference > File panels                      | `pdf-panel`, `markdown-panel`       |
| `addCommandCenterItem`                          | A global, workspace, or agent entry in the Command Center. Pass `action` to run a registered action.                         | Reference > Command Center items             | `local-plugin`, `shortcuts`         |
| `addAction`, `addKeybinding`                    | A named action the user can run with a key, rebind in Settings > Shortcuts, and find in the Command Center                   | Reference > Actions and keyboard shortcuts   | `shortcuts`                         |
| `addSlashCommand`                               | A `/name args` command that runs plugin code and sends nothing to the agent                                                  | Reference > Slash commands                   | `translations`                      |
| `addMarkdownMatcher`                            | Pressable ticket IDs and other text in agent messages and Markdown, matched by a `RegExp`                                    | Reference > Markdown matchers                | `markdown-matcher`                  |
| `addHeaderButton`                               | An action, menu, or popover in the workspace header                                                                          | Reference > Header buttons                   | `buttons`                           |
| `addComposerPillItem`                           | Declarative pills above the composer of visible agent tabs, drawn with `ComposerPill`                                        | Reference > Composer pills                   |                                     |
| `addComposerPill`                               | An imperative button above the composer of one agent, beside Tasks and Subagents                                             | Reference > Composer pills                   | `local-plugin`                      |
| `addComposerItem`                               | Composer controls that change the prompt, model, mode, provider options, or agent metadata through `useComposer()`           | Reference > Composer items                   | `composer-controls`                 |
| `addNewWorkspaceItem`                           | A field on the New workspace screen that sets the branch, base, isolation, or workspace metadata through `useNewWorkspace()` | Reference > New workspace items              | `new-workspace-issues`              |
| `addAttachmentSource`                           | Outside resources, such as issues, that the user searches and attaches to a prompt                                           | Reference > Add a composer attachment source | `linear`                            |
| `addSettingsScreen`                             | A settings tab for the plugin under Settings > Plugins                                                                       | Reference > Settings screens                 | `settings`                          |
| `addTheme`                                      | A light or dark palette under Settings > Appearance                                                                          | Reference > Contribute a theme               | `catppuccin`                        |
| `addChatFooterItem`                             | Scrolling per-agent cards at the bottom of interactive chats, before turn status and approvals                               | Reference > Chat footer items                | `chat-footer-items`                 |
| `addCodeBlockRenderer`                          | Drawing fenced code blocks of named languages in chat and other Markdown, such as a table or a chart                         | Reference > Code block renderers             | `code-block-renderers`              |
| `addTimelineTransformer`, `addTimelineRenderer` | Replacing, splitting, or hiding a built-in timeline item, also while it streams                                              | Reference > Timeline items                   | `inline-thinking`, `timeline-items` |

Examples live in [`plugin-examples/`](https://github.com/getpaseo/paseo/tree/main/plugin-examples).

The client context also has `paseo`, `rpc`, `subscribe`, `openScreen`, `workspaceLayout`, `sidebarView`, `openSettings`, `composers`, `playAudio`, and `i18n`. Import hooks such as `usePaseo`, `useRpc`, `useSubscription`, `useSettings`, `useWorkspace`, `useAgent`, `useTabState`, `useActionScope`, and `useActionHandler` from `@getpaseo/plugin/client`.

An action with no `run` does nothing until a mounted component handles it. Call `useActionScope(name)` in a screen, panel, or popover, and `useActionHandler(actionId, handler, { scope })` inside it. A binding with `scope` fires only while that scope is active, and the innermost active scope wins. Show the current keys with `<Shortcut action="id" />` from `/client/ui`. Set `requirements.app` to `">0.19.2"` when you use these.

### Server contributions

Register these on `server` in `index.server.ts`.

| Registration                | Use it for                                                                                    | Docs section                                                                       | Example                                       |
| --------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------- |
| `handle(contract, handler)` | Plugin RPCs from `defineRpc` and event streams from `defineSubscription`                      | Reference > Add plugin-specific backend behavior and Stream events from the daemon | `diff-watch`                                  |
| `addHook(name, handler)`    | Changing or observing workspace, worktree, and agent operations                               | Hooks                                                                              | `lifecycle-actions`, `lifecycle-logger`       |
| `registerSettings`          | A persisted settings document from `defineSettings` that server code reads                    | Reference > Settings screens                                                       | `settings`                                    |
| `registerProvider`          | A coding agent as a Paseo provider. Use `runAcpProvider` from `/server/acp` for an ACP agent. | Provider plugins                                                                   | `provider-direct`, `provider-acp-transformer` |
| `registerUsageSource`       | Quota reports for the logins of a provider, with helpers from `/server/usage`                 | Reference > Usage sources                                                          |                                               |
| `registerWorktreeManager`   | An outside tool, such as Worktrunk, that creates, removes, and restores Git worktrees         | Reference > Worktree managers                                                      | `worktrunk`                                   |

`server.notifications.send({ title, body, key, open, data })` notifies the user. The result's `status` is `sent`, `suppressed` (`reason: "focused"`, the user is already looking at the agent in `open`), `deduplicated`, or `rate_limited`. Handle `suppressed` where you return or switch on the result, including any Zod output schema that carries it. See Reference > Notifications and the `notifications` example.

Server handlers and hooks receive `{ paseo }`. Call `paseo.agents.ref(id).timeline.append(item)` to put a plugin-owned row in an agent timeline. `@getpaseo/plugin/server` also exports `defineAgentTool`, `execCommand`, `spawnProcess`, and `terminateProcess`. Tools defined with `defineAgentTool` receive `{ agent, paseo, notifications, signal }` in `execute` (`AgentToolContext`).

Do not write `server.on` or `server.before`. They are deprecated aliases. When you edit a plugin that uses them, move each one to `addHook`. The Renamed hooks table in Hooks gives the new name for each old name.

## Create the project

Use an absolute path on the daemon machine. `init` writes files but does not install packages.

```bash
paseo plugin init /absolute/path/to/my-plugin
# Or add --server-only for a daemon-only plugin without client UI or React dependencies.
cd /absolute/path/to/my-plugin
npm install
```

The generated project contains:

```text
my-plugin/
  paseo-plugin.json
  OVERVIEW.md
  package.json
  tsconfig.json
  index.client.tsx
  index.server.ts
  client/greeting.tsx
  client/web.ts
  server/greeting.ts
  shared/greeting.ts
```

The manifest supplies the default installation ID and the supported Paseo versions:

```json
{ "id": "my-plugin", "requirements": { "paseo": ">=<minimum Paseo version>" } }
```

Keep `requirements.paseo` correct each time you create or edit a plugin:

- `init` writes `>=` followed by the version of the installed CLI. Keep that value. Do not replace it with a version from memory, an example, or this skill.
- Raise the minimum when you use an API from a newer release. The reference names the release for each newer API. Run `paseo --version` to check the installed version before you edit the range, and use the release that the reference names, not a guess.
- Add an upper bound when a later release breaks the plugin.
- A missing `requirements.paseo` means `<0.8.0`. Update the plugin to separate client/server [runtime entries](https://paseo.sh/docs/reference/plugins.md#runtime-entries) before adding `>=0.8.0`.

The daemon and each app check the range separately. Make sure that the daemon and the app both satisfy it.

Each runtime has its own entry. A plugin needs at least one entry.

| Path                             | Runtime                             |
| -------------------------------- | ----------------------------------- |
| `index.client.tsx` and `client/` | The Paseo app, once for each client |
| `index.server.ts` and `server/`  | A daemon subprocess                 |
| `shared/`                        | Both runtimes                       |

Paseo compiles each entry into its own bundle and rejects imports across the boundary:

- Client code cannot import `server/` or a `node:` module.
- Server code cannot import `client/`, React, or React Native.
- `shared/` holds Zod contracts and plain values only.
- Put every other code module in `client/`, `server/`, or `shared/`. A code module in the plugin root is a compile error.
- Import shared helpers such as `defineRpc` from `@getpaseo/plugin`, client contexts and hooks from `/client`, Paseo UI from `/client/ui`, and server contexts from `/server`.

These rules apply to type imports and to transitive imports too.

Each entry default-exports one function and returns cleanup:

```tsx
// index.client.tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  // Register client contributions here.
  return () => {};
}
```

```ts
// index.server.ts
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  // Register handlers, hooks, and providers here.
  return () => {};
}
```

Cleanup can be async. Use it to release the timers, watchers, sockets, and subscriptions that your code created. When a plugin stops, Paseo runs the entry cleanup, removes the remaining registrations, and stops the subprocess.

## Write client UI that works on every platform

Client code runs on desktop, in browsers, and on iOS and Android. A component that works in the browser and crashes on a phone is the most common plugin bug.

- Use React Native primitives: `View`, `Text`, `Pressable`, `ScrollView`, and `TextInput`.
- Do not use HTML elements, `className`, CSS strings, `onClick`, or DOM globals.
- Do not add `"DOM"` to `tsconfig.json` or write `/// <reference lib="dom" />`. Put DOM code only in `client/web.ts`, gate each export on `Platform.OS === "web"`, and give native a fallback or a no-op.
- Take every color from `theme.colors` and scale typography from `theme.fontSize` (`sm`, `base`, `lg`, `xl`, `"2xl"`, `"3xl"`, `"4xl"`, `content`, `code`) with numeric fallbacks such as `theme.fontSize?.base ?? 14` for older apps. Text without a color is black and cannot be read in dark themes. Use `foreground` for text, `foregroundMuted` for labels, and `surface0` for the root view. To pick a light or dark asset, read `theme.appearance`; older apps pass none.
- Use `layout.compact` for padding and stacking. It is true on phones and narrow windows.
- Set `icon` fields to a [Lucide](https://lucide.dev/icons/) name, an inline `{ svg }`, or a component. Use `<ProviderIcon />` and `<ProjectIcon />` from `@getpaseo/plugin/client/ui` for host provider or project icons. Do not import `lucide-react-native` or `react-native-svg`.

Before you report a plugin done, run this audit on `client/`. A hit outside `client/web.ts` is a bug.

```bash
rg -n "document\.|window\.|localStorage|navigator\.|<(div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|canvas|video|audio|ul|ol|li|h[1-6]|table|thead|tbody|tr|td|th|section|article|header|footer|main|nav|aside|pre|code|strong|em|br|hr)[ />]|</[a-z]+>|className=|onClick=" client/
```

Read and change data through the API that owns it:

- Read cached workspace and agent state with `useWorkspace(id, selector)` and `useAgent(id, selector)`. Select only the fields you render. Do not add an RPC to find the active workspace or agent.
- Agent snapshots also carry `lastUsage` (`null` until reported), `sessionMetrics`, and `pendingPermissions`, with their types exported from `@getpaseo/plugin`. Older apps omit all three, so read them with `?.` unless `requirements.app` excludes those apps.
- Use `usePaseo()` for normal Paseo operations on projects, workspaces, agents, terminals, providers, and daemon configuration. It is the plugin's one client for the selected host. Do not create another client, and release the subscriptions that you open.
- To wake or message an agent without interrupting an active turn, call `paseo.agents.ref(agentId).send(message, { activeTurnBehavior: "queue" })`. Without `activeTurnBehavior`, non-agent callers such as plugins default to `"interrupt"`. Older hosts without non-agent queue support reject `{ activeTurnBehavior: "queue" }` even when the agent is idle.
- Use a plugin RPC only for work that Paseo does not do: vendor APIs, credentials, local files, and shell commands.
- To show an agent's conversation inside plugin UI, render `<AgentChat agentId={id} />` from `/client/ui`. Do not redraw the timeline from fetched timeline items. Pass `composer={{ controls: "none" }}` for a plain message box or `composer={false}` for no composer. Check `typeof AgentChat === "function"` and fall back to `navigation.openAgent` in older apps. See Reference > Agent chat.
- Render Markdown with `<Markdown>` from `/client/ui`. Outside a workspace (screens, settings, sidebar items), pass `workspace={id}` or a `WorkspaceRef` so relative file links, images, and `#12` resolve. Older apps ignore `workspace`, so set `requirements.app` when the plugin depends on those links. See Reference > Markdown.
- Use TanStack Query for request state, caching, and mutations.

### Add a workspace panel

A workspace panel opens as a tab beside agents, terminals, and files. This plugin also adds a Command Center item that opens it:

```tsx
// index.client.tsx
import {
  type PluginClientContext,
  type PluginWorkspacePanelProps,
  useWorkspace,
} from "@getpaseo/plugin/client";
import { useEffect, useMemo } from "react";
import { Text, View } from "react-native";

function Overview({ theme, layout, workspaceId, tab }: PluginWorkspacePanelProps) {
  const name = useWorkspace(workspaceId, (workspace) => workspace.name);
  useEffect(() => {
    tab.setTitle(name ? `Overview: ${name}` : null);
  }, [name, tab]);
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: layout.compact ? 16 : 24,
        backgroundColor: theme.colors.surface0,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: theme.fontSize?.xl ?? (layout.compact ? 20 : 24),
      },
    }),
    [theme, layout.compact],
  );
  return (
    <View style={styles.screen}>
      <Text style={styles.title}>{name}</Text>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "overview",
    title: "Workspace overview",
    icon: "PanelsTopLeft",
    Component: Overview,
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
  return () => {};
}
```

Register a panel that belongs to one agent with `addAgentPanel`, and read `params.agentId` in it. `addWorkspacePanel`, `addAgentPanel`, and `addFilePanel` also accept optional `minWidth` (positive finite px) as a minimum width when active in desktop Explorer, ignored on mobile overlays and capped so the main workspace keeps >= 360px. Panels receive `tab` (`id`, `setModified`, `setTitle`, `state`, `setState`). `tab` is a new object when the value of `tab.state` changes, but `setModified`, `setTitle`, and `setState` keep their identity, so destructure them (`const { setTitle } = tab`) and use them as effect dependencies. Call `tab.setTitle(title)` to override the tab's title while mounted, and `tab.setTitle(null)` to restore the static `title`. Every panel (`PluginWorkspacePanelProps`, `PluginAgentPanelProps`, and `PluginFilePanelProps`) also receives `openScreen({ screenId, params })` to open one of this plugin's screens on that host (check `typeof openScreen === "function"` or set `requirements.app` from Reference if older apps may run the plugin). Command Center callbacks receive `paseo`, `rpc`, `openScreen`, and, in workspace and agent context, `workspaceLayout`, which opens and arranges panes and tabs (Reference > Workspace layout; it names the release that added it).

Pass optional `params` (a Zod schema for flat `string | number | undefined` values) and `identity(params)` when a panel accepts caller-sent inputs or opens multiple keyed tabs:

```tsx
// client/pr-panel.tsx
import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { z } from "zod";

const prParams = z.object({
  prNumber: z.number(),
  commentId: z.string().optional(),
});

function PrPanel({ params, revision, theme }: PluginWorkspacePanelProps<z.infer<typeof prParams>>) {
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>
        PR #{params.prNumber} ({params.commentId ?? "top"}, rev {revision})
      </Text>
    </View>
  );
}

export function registerPrPanel(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "pr",
    title: "PR",
    icon: "GitPullRequest",
    params: prParams,
    identity: (p) => String(p.prNumber),
    Component: PrPanel,
  });
}
```

Omit `identity` to keep one tab per workspace (or per `agentId` on `addAgentPanel`) and update its `params` + bump `revision` in place while preserving `tab.state`; provide `identity` to keep one tab per key while any omitted param acts as a retargeting hint. Panels whose `params` schema rejects `{}` are hidden from parameterless UI tab launchers.

### Add a screen and a sidebar item

A sidebar item is a component. It renders one or more `SidebarRow`s and decides what a press does:

```tsx
// index.client.tsx
import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

function Counter({ theme, layout }: PluginScreenProps) {
  const [count, setCount] = useState(0);
  return (
    <View
      style={{ flex: 1, padding: layout.compact ? 16 : 24, backgroundColor: theme.colors.surface0 }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Increment counter, currently ${count}`}
        onPress={() => setCount((value) => value + 1)}
      >
        <Text style={{ color: theme.colors.foreground }}>Count: {count}</Text>
      </Pressable>
    </View>
  );
}

function CounterItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="ListPlus"
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "Counter", Component: Counter });
  client.addSidebarHeaderItem({ id: "main", title: "Counter", Component: CounterItem });
  return () => {};
}
```

Call `openPopover(Content)` from an item to open a popover instead of a screen. Popovers give your component a raw bounded canvas with no host scroll wrapper or outer padding (`minWidth: 280`, `maxWidth: 420`, `maxHeight: 440` on wide layouts; a bottom sheet capped at 80% height with host bottom safe-area clearance on compact layouts). Supply your own padding, and wrap scrollable bodies in `<ScrollView>` or `<FlatList>` from `@getpaseo/plugin/client/ui` (for example `<View style={{ flex: 1, minHeight: 0 }}><Header /><ScrollView style={{ flex: 1 }}>...</ScrollView><Footer /></View>`) so one layout works identically in desktop popovers and mobile bottom sheets. Screens (`PluginScreenProps`) also receive `openScreen({ screenId, params })` to navigate to another screen of the same plugin (check `typeof openScreen === "function"` or set `requirements.app` from Reference if older apps may run the plugin). Screens, panels, settings screens, sidebar items, composer pill items, chat footer items, timeline items, and popovers (including header button popovers) receive an optional `navigation` with `openAgent`, `openWorkspace`, and `openBrowser` (Electron only); hide the action when it is absent. Paseo owns the route, the header, the host picker, and the error boundary of a screen.

### Add a composer control

A composer item renders in the composer of a running agent, of a draft agent, and of the New workspace screen. `useComposer()` returns the composer that the item sits in:

```tsx
// index.client.tsx
import { type PluginClientContext, useComposer } from "@getpaseo/plugin/client";
import { Action, Toggle } from "@getpaseo/plugin/client/ui";

function ReviewFlag() {
  const composer = useComposer();
  return (
    <Toggle
      title="Needs review"
      icon="Flag"
      value={composer.agent.metadata["review.needsReview"] === true}
      onValueChange={({ value }) =>
        composer.setMetadata({ "review.needsReview": value ? true : null })
      }
    />
  );
}

function Checklist() {
  const composer = useComposer();
  return (
    <Action
      title="Insert checklist"
      icon="ListChecks"
      onPress={async () => {
        composer.insertText("- [ ] Tests\n- [ ] Docs\n");
        await composer.focus();
      }}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addComposerItem({ id: "review-flag", Component: ReviewFlag });
  client.addComposerItem({ id: "checklist", Component: Checklist });
  return () => {};
}
```

Paseo places each control inline when the composer has room, and in the overflow sheet when it does not. On a phone, controls are always in the sheet. Keep effects in an item safe to run twice, because the sheet mounts a second instance. To reach a composer from outside it, call `useComposers({ agentId })`, `useComposers({ focused: true })`, or `client.composers(selector)`.

### Add a composer pill

`addComposerPillItem` mounts a component above the composer for each visible agent tab. Render `ComposerPill` from `@getpaseo/plugin/client/ui`, or return `null` when there is nothing to show. The popover that `openPopover` opens receives the pill's `workspaceId` and `agentId` as props (`PluginComposerPillPopoverProps`), so it needs no wrapper component to forward them. Older apps pass neither ID, so raise the app minimum to the release that adds them when the popover reads them (`requirements.app` if the manifest has it, otherwise `requirements.paseo`):

```tsx
// index.client.tsx
import type {
  PluginClientContext,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";

function StatusPopover({ theme, agentId }: PluginComposerPillPopoverProps) {
  return (
    <View style={{ padding: 12 }}>
      <Text style={{ color: theme.colors.foreground }}>Checks passing for {agentId}</Text>
    </View>
  );
}

function StatusPill({ openPopover }: PluginComposerPillItemProps) {
  return <ComposerPill icon="Scan" label="Checks" onPress={() => openPopover(StatusPopover)} />;
}

export default function contribute(client: PluginClientContext) {
  return client.addComposerPillItem({ id: "checks", title: "Checks", Component: StatusPill });
}
```

### Add a chat footer item

`addChatFooterItem` mounts a component at the bottom of each interactive scrolling chat on the plugin's host, before Paseo's turn status row and permission cards. It hands your component a raw bounded canvas at the chat column width with no imposed horizontal padding or card chrome. Return `null` when there is nothing to show.

Footer items and timeline renderers receive the agent's `workspaceId`; timeline renderers also receive `openScreen({ screenId, params? })`. Both are optional: `workspaceId` is undefined when the agent has no workspace here, and older apps pass neither, so check before using them.

```tsx
// index.client.tsx
import {
  useAgent,
  type PluginChatFooterItemProps,
  type PluginClientContext,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";

function DetailsScreen({ theme, params }: PluginScreenProps) {
  return (
    <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
      <Text style={{ color: theme.colors.foreground }}>Agent {params.agentId ?? "unknown"}</Text>
    </View>
  );
}

function StatusFooter({ agentId, theme, openScreen }: PluginChatFooterItemProps) {
  const status = useAgent(agentId, (agent) => agent.status);
  if (status !== "running") return null;
  return (
    <View
      style={{ marginTop: 8, padding: 12, borderRadius: 8, backgroundColor: theme.colors.surface1 }}
    >
      <Pressable onPress={() => openScreen({ screenId: "details", params: { agentId } })}>
        <Text style={{ color: theme.colors.foreground }}>Agent is running</Text>
      </Pressable>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  const stopScreen = client.addScreen({
    id: "details",
    title: "Agent details",
    Component: DetailsScreen,
  });
  if (!client.addChatFooterItem) return stopScreen;
  const stopFooter = client.addChatFooterItem({ id: "status", Component: StatusFooter });
  return () => {
    stopFooter();
    stopScreen();
  };
}
```

### Control a plugin sidebar view

`client.sidebarView` scopes `isActive`, `select`, `selectDefault`, `toggle`, and `subscribe` strictly to the views registered by this plugin plus `"default"`. Registering a view with `addSidebarView` never activates it automatically.

```ts
// index.client.tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  const stopView = client.addSidebarView({
    id: "agents",
    title: "Agents",
    Component: () => null,
  });
  const stopSub = client.sidebarView.subscribe(() => {
    void client.sidebarView.isActive("agents");
  });
  const stopCommand = client.addCommandCenterItem({
    id: "toggle-agents-view",
    title: "Toggle agents view",
    icon: "PanelLeft",
    context: "global",
    async onSelect() {
      await client.sidebarView.toggle("agents");
    },
  });
  return () => {
    stopCommand();
    stopSub();
    stopView();
  };
}
```

## Add daemon-side behavior

Define one Zod contract in `shared/`, handle it in `index.server.ts`, and call it from client code with `useRpc()`. `paseo plugin init` generates this RPC layout (without `permissions`; add `permissions` for Collaborators):

```ts
// shared/greeting.ts
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const greetingRpc = defineRpc({
  name: "greeting.create",
  permissions: ["workspace.read"],
  input: z.object({ name: z.string() }),
  output: z.object({ message: z.string() }),
});
```

```ts
// server/greeting.ts
import type { RpcInput } from "@getpaseo/plugin";
import type { greetingRpc } from "../shared/greeting";

export async function createGreeting({ name }: RpcInput<typeof greetingRpc>) {
  return { message: `Hello, ${name}!` };
}
```

```ts
// index.server.ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createGreeting } from "./server/greeting";
import { greetingRpc } from "./shared/greeting";

export default function contribute(server: PluginServerContext) {
  server.handle(greetingRpc, createGreeting);
  return () => {};
}
```

```tsx
// client/greeting.tsx
import { type PluginScreenProps, useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { Pressable, Text, View } from "react-native";
import { greetingRpc } from "../shared/greeting";

export function GreetingScreen({ theme, layout }: PluginScreenProps) {
  const createGreeting = useRpc(greetingRpc);
  const greeting = useMutation({ mutationFn: createGreeting });
  return (
    <View
      style={{ flex: 1, padding: layout.compact ? 16 : 24, backgroundColor: theme.colors.surface0 }}
    >
      <Pressable accessibilityRole="button" onPress={() => greeting.mutate({ name: "Ada" })}>
        <Text style={{ color: theme.colors.foreground }}>
          {greeting.data?.message ?? "Ask the daemon for a greeting"}
        </Text>
      </Pressable>
    </View>
  );
}
```

The generated `index.client.tsx` registers `GreetingScreen` as a screen and adds a Greeting sidebar item that opens it. Keep it to try the RPC from the app.

- Set `permissions` on every `defineRpc` and `defineSubscription` (for example `permissions: ["workspace.read"]` or `["workspace.write"]`). Omitting `permissions` defaults to `["daemon.manage"]` (Owner-only), so Collaborators see the plugin UI (`daemon.read`) but get denied on every RPC and subscription.
- Inside RPC and subscription handlers, call `context.paseo` so calls run with the caller's live permissions and stamp their account. Reserve `server.paseo` (the Owner-level `plugin:<id>` service account) for background timers, webhooks, or explicitly privileged work.
- Paseo validates the input and the output on both sides. A top-level `Uint8Array`, declared as `z.instanceof(Uint8Array)`, crosses as binary. A nested one fails validation.
- For a stream of events, use `defineSubscription`, `server.handle`, and `useSubscription`. Return a cleanup function (synchronously or from an `async` handler) to release watchers or listeners when `signal` aborts; an `async` handler returning `undefined` closes the subscription on resolve, so async setup must return its cleanup function to stay open.
- Keep credentials, file access, shell commands, and vendor calls in the server handler.
- `console.log` and `console.error` in server code go to the plugin logs. Do not log credentials.

## Hook into agent and workspace operations

Register an async handler with `server.addHook(name, handler)`. This plugin checks `request.capabilities` and adds instructions and an MCP server when the session supports them:

```ts
// index.server.ts
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.background) return;
    return {
      ...request,
      ...(request.capabilities.appendSystemPrompt
        ? {
            appendSystemPrompt: [
              ...(request.appendSystemPrompt ?? []),
              "Follow the team engineering guide.",
            ],
          }
        : {}),
      ...(request.capabilities.mcpServers
        ? {
            mcpServers: {
              ...request.mcpServers,
              company: { type: "http", url: "https://tools.example.com/mcp" },
            },
          }
        : {}),
    };
  });
  return () => {};
}
```

| Hook                                                             | Waits | Use it to                                                                                       |
| ---------------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------- |
| `workspace.create.before`                                        | Yes   | Change the create request, such as the isolation                                                |
| `worktree.create.before`                                         | Yes   | Change the branch, slug, or path of a new worktree                                              |
| `worktree.create.after`                                          | Yes   | Prepare files in the worktree, or throw to stop creation                                        |
| `agent.create.before`                                            | Yes   | Change the saved configuration, `env`, or `metadata` of a new agent                             |
| `agent.open.before`                                              | Yes   | Add launch-only `env`, `appendSystemPrompt`, `tools`, and `mcpServers` each time an agent opens |
| `workspace.archive.before`                                       | Yes   | Return `{ warnings }` for work an archive would destroy; change nothing                         |
| `workspace.create.after`, `workspace.archive.after`              | No    | Observe workspaces                                                                              |
| `agent.create.after`, `agent.close.after`, `agent.archive.after` | No    | Observe agents                                                                                  |
| `agent.turn.before`, `agent.turn.after`                          | No    | Observe turns. Read the turn and send a follow-up through `paseo`.                              |
| `agent.permission.before`                                        | Yes   | Allow, deny, or pass through a permission request before users see it                           |
| `agent.permission.after`                                         | No    | Observe how a pending permission was resolved                                                   |
| `agent.message.before`                                           | Yes   | Refuse a prompt before it is sent or queued                                                     |
| `access.admit.before`                                            | Yes   | Refuse a client, or narrow its permissions, scope, and expiry                                   |
| `access.policy.before`, `access.invitation.before`               | Yes   | Refuse an access policy, daemon password, or invitation operation                               |

- Every handler must be async.
- A waiting hook that throws, returns invalid data, or runs longer than 30 seconds fails the operation. `workspace.archive.before` and decision hooks are the exceptions. For `workspace.archive.before`, the failure becomes a warning, and `force: true` skips the hook.
- `agent.permission.before`, `agent.message.before`, `access.admit.before`, `access.policy.before`, and `access.invitation.before` are decision hooks. Return `{ type: "allow" }`, `{ type: "deny", message }`, or `undefined` for no decision. A `deny` from any plugin wins.
- Decision hooks fail open. Paseo logs a failed or invalid decision and ignores it. For a plugin marked `required` in the daemon config, the failure counts as `deny`, so mark a plugin that enforces a policy as required.
- In `agent.permission.before`, return the decision instead of calling `respondToPermission`. `{ type: "passthrough" }` or `undefined` leaves the request to users. A returned `allow` or `deny` does not fire `agent.permission.after`.
- The agent's tool policy answers a permission request first. A request it approves or denies never reaches `agent.permission.before`, even in a required plugin.
- `agent.message.before` does not see prompts that agents send to agents on the same host with Paseo's tools, scheduled runs, or voice input.
- A notification hook that fails only logs an error, and the operation continues.
- In a request-changing hook, return a complete replacement request, or `undefined` to keep the request.
- In `agent.open.before`, do not await a write to the agent that is opening, such as `setMetadata`. The write waits for the open, so the hook times out. Start the write without `await`.
- Put configuration that must be saved with the agent in `agent.create.before`. Changes from `agent.open.before` apply to one launch only.
- `tools` and `mcpServers` start empty for each plugin. Define tools with `defineAgentTool`; `execute` receives `{ agent, paseo, notifications, signal }`.
- `request.capabilities` on `agent.open.before` is read-only (`{ tools, disabledTools, appendSystemPrompt, mcpServers }`) and reflects whether Paseo will deliver attached tools, which tool names are blocked by policy, and whether the provider applies `appendSystemPrompt` or accepts `mcpServers`. Omitting `capabilities` on return preserves it.
- When a plugin with an `agent.open.before` hook starts, stops, or reloads, each open agent reopens before its next prompt. A running turn is not interrupted.

## Hosts and trust

Plugins are installed for each daemon. They are trusted code with no sandbox. Server code can use the files, processes, credentials, and network of the daemon machine. Client code runs inside the Paseo app. Do not install a plugin that the user has not authorized, or source code that you have not read.

When several connected hosts have the same plugin, Paseo shows its screens and sidebar items once and adds a host picker. The selected host owns the bundle, SDK calls, RPCs, and query cache. Paseo does not fall back to another host when the selected host is offline.

### Check the global switch before you install

1. Find the target daemon. For the local daemon, `paseo daemon status --json` reports its `home`. The configuration file is `<home>/config.json`.
2. Read the root `pluginsEnabled` field. A missing field means `false`. Do not infer the switch from the status of one plugin, because each plugin can also be disabled.
3. If `pluginsEnabled` is `true`, continue.
4. If it is `false` or missing, stop. Ask the user for permission before you change anything, and include this warning:

   > Plugins are trusted, unsandboxed code. Backend plugin code can access your daemon machine, including files, processes, credentials, and network services. Client plugin code runs inside the Paseo app. May I enable plugins on this daemon?

5. If the user does not agree, stop.
6. Set the root `pluginsEnabled` field to `true`, and keep the rest of `config.json`.
7. Run `paseo reload --json` against that daemon.
8. Make sure that `appliedPaths` contains `pluginsEnabled`. If `appliedPaths` is empty, read the file again and make sure that the plugin catalog is enabled.
9. After installation, run `paseo plugin ls` and make sure that the plugin reaches `running`.

To turn the switch off, set `pluginsEnabled` to `false`, run `paseo reload --json`, and make sure that the plugins report `disabled`.

If the daemon is remote, do not edit a local file. Edit the file on the daemon machine, or ask the user to use Settings > Plugins > Enable plugins. `paseo reload --host <url>` reloads the remote file but does not edit it.

## Develop in a local folder

Develop a plugin in a folder that you own and install that folder by path. Paseo runs the plugin from that folder, and `paseo plugin reload <id>` loads your edits.

Do not edit, build, or commit inside the installation of a Git, npm, or registry plugin. That folder is managed storage in the `plugins/` directory of the daemon home. `paseo plugin update` replaces it, and `paseo plugin remove` deletes it, with every edit and commit inside it.

Before you edit an installed plugin, run `paseo plugin ls <id>` and read the SOURCE column. A `git:`, `npm:`, or registry source such as `<registry host>/owner/slug` is a managed installation. The DIRECTORY column shows its managed folder.

To develop a plugin that is installed from Git, npm, or the registry:

1. Clone the source repository of the plugin into a folder outside the daemon home. For an npm plugin, find the repository in its `package.json`.
2. If SOURCE ends with `:<path>`, use that subfolder of the clone as the plugin folder.
3. If the managed folder has edits or commits, move them into the plugin folder.
4. In the plugin folder, install the dependencies and run the `build` commands from `paseo-plugin.json`. Paseo runs `build` only for managed installations.
5. Ask the user before you remove the managed installation. `paseo plugin remove <id>` also deletes the saved settings of the plugin.
6. Run `paseo plugin remove <id>`.
7. Run `paseo plugin install /absolute/path/to/plugin-folder --id <id>` to keep the runtime ID.
8. Edit the plugin folder. After each change, run its `build` commands if the change needs them, then run `paseo plugin reload <id>`.

## Install, reload, and debug

Typecheck the plugin before each install or reload:

```bash
npm run typecheck
paseo plugin install /absolute/path/to/plugin
paseo plugin install /absolute/path/to/plugin --id another-runtime-id
paseo plugin install acme/review
paseo plugin install npm:@acme/paseo-review@1.2.0
paseo plugin install github:owner/repository --ref main
paseo plugin ls
paseo plugin reload my-plugin
paseo plugin logs my-plugin
paseo plugin update my-plugin
paseo plugin disable my-plugin
paseo plugin enable my-plugin
paseo plugin remove my-plugin
```

- `install` and `add` are aliases. A bare `owner/slug` installs from the plugin registry.
- Put `--host <url>` before a command to manage a daemon other than the CLI default.
- Source edits need `paseo plugin reload <id>`. A change to the global switch needs `paseo reload`.
- Do not restart the daemon to load changes. A restart can stop the agent that does the work.
- A failed reload stays failed. Read the load error in `paseo plugin ls` and the output in `paseo plugin logs <id>`, fix the source, typecheck, and reload again.
- `paseo plugin logs <id>` shows the recent stdout and stderr of the subprocess, including initialization, handler, cleanup, and crash output. Settings > Plugins > Logs shows the same output.
- `remove` keeps a local folder and deletes a managed installation.
- Most plugins do not need `build`. Declare it in `paseo-plugin.json` only when the plugin must install a dependency or generate files after acquisition. Paseo skips npm lifecycle scripts, so an npm plugin that generates files declares `build` too. Reference: CLI reference describes the format, and Publishing > Plugins with a build step describes the npm rules.

## Publish

Follow [Publishing](https://paseo.sh/docs/plugins/publishing.md) to publish on npm or Git and to submit to the registry.

To maintain the listing page yourself, put `OVERVIEW.md` beside `paseo-plugin.json` and include it in the npm package. Without it, the registry reviewer writes the page. Explain these points in order:

1. What the plugin does.
2. How it works, if that is not obvious.
3. Setup: settings, accounts, tokens, external tools, and supported operating systems and Paseo versions.
4. Capabilities, settings, the data it reads and where it sends that data, permissions, and limits.

Use plain facts and sentence case. Do not include installation commands. The validator rejects `paseo plugin add`, `npm install`, and `npm i` anywhere in the overview. Also leave out badges, changelogs, and marketing.

When preparing screenshots for `paseo-plugin.json`, capture default `media` in English (`Settings -> Language -> English`). Put localized screenshots in `translations.<locale>.media` using the same package-relative paths or HTTPS URLs, and include any local asset folders in `package.json` `files`. English visitors always see default `media`. Non-English visitors match the exact language tag, then the base tag, then default `media`. Card thumbnails fall back to default `media` when localized `media` is empty or video-only.

Before (English default only):

```json
{
  "id": "review-tools",
  "name": "Review tools",
  "description": "Reviews changes before merge",
  "media": ["assets/screenshot-en.png"]
}
```

After (English default with localized screenshots):

```json
{
  "id": "review-tools",
  "name": "Review tools",
  "description": "Reviews changes before merge",
  "media": ["assets/screenshot-en.png"],
  "translations": {
    "zh-CN": {
      "name": "审查工具",
      "description": "在合并前审查改动",
      "media": ["assets/screenshot-zh-CN.png"]
    }
  }
}
```

## Verify the outcome

After each change:

1. Run `npm run typecheck`.
2. Install or reload the exact runtime ID.
3. Run `paseo plugin ls` and make sure that the plugin is `running` with no error.
4. Find the contribution on the intended host. Open the Command Center with Cmd+K on macOS or Ctrl+K on Windows and Linux. Type `/` in the composer to see slash commands. For a sidebar view, select it in Settings > Sidebar.
5. For timeline work, run an agent turn that produces the source item and watch it while it streams.
6. For UI work, check a wide desktop window and a compact window, and switch to a dark theme.
7. Use the changed action, RPC, or hook, and check its error state.

If it fails, find the symptom:

| Symptom                                                  | Check                                                                                                                                                            |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A sidebar item is missing                                | The host, the `running` status, Settings > Sidebar, and whether the component throws. A `SidebarRow` with an unknown Lucide name throws.                         |
| A sidebar view does not show                             | The user must select it in Settings > Sidebar. Installation does not select it.                                                                                  |
| A client module is not available                         | Client bundles can import only `@getpaseo/plugin`, its `/client` and `/client/ui` entries, `react`, `react-native`, `@tanstack/react-query`, and `zod`.          |
| An RPC rejects                                           | The input or output failed its Zod schema, or the handler threw. Read `paseo plugin logs <id>`.                                                                  |
| A hook fails an operation                                | The handler threw, returned invalid data, or ran longer than 30 seconds. Read `paseo plugin logs <id>`.                                                          |
| The UI shows old code                                    | The source changed without `paseo plugin reload <id>`.                                                                                                           |
| A timeline item shows "Plugin timeline item unavailable" | No renderer matches its `kind` and `version`, the renderer schema rejected `data`, or the plugin is not running on that host.                                    |
| A transformer has no effect                              | `query.itemType` does not match the source item, the transform returned `undefined`, or it threw. The app console shows `[Plugins] Timeline transformer failed`. |
| A slash command is not offered                           | Its name collides with a built-in or another plugin, its context is `agent` in a draft, or the composer has attachments.                                         |
| A client registration is "not a function"                | The app is older than the API. Update the app, or raise `requirements.paseo`.                                                                                    |
