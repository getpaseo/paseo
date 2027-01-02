---
title: Plugin API
description: Complete reference for Paseo plugins — manifests, client and server runtimes, UI contributions, RPCs, lifecycle hooks, and CLI commands.
nav: Plugin API
order: 74
category: References
---

# Plugin API

Start with the [plugin quickstart](/docs/plugins) to create your first plugin.

Local plugins are directory sources installed into one Paseo daemon. A plugin can contribute:

- React Native screens and sidebar header and footer items to Paseo clients;
- a [sidebar view](/docs/plugins/sidebar-views) that replaces the sidebar list, and [badges](#workspace-row-badge-items) on workspace rows;
- workspace and agent panels opened as workspace tabs, and the [layout](#workspace-layout) of those tabs;
- [file panels](#file-panels) for viewing or editing matching files;
- global, workspace, and agent actions in the Command Center, with [keyboard shortcuts](#actions);
- slash commands, [controls](#composer-items), pills, and searchable external resources in the message composer;
- [buttons](#header-buttons) in the workspace header and [fields](#new-workspace-items) on the New workspace screen;
- [settings screens](#settings-screens) and light and dark themes in Settings → Appearance;
- transformed and daemon-pushed agent timeline rows, and [chat footer items](#chat-footer-items) at the bottom of scrolling chats;
- [user message actions](#user-message-actions), buttons under the messages a person sent;
- [code block renderers](#code-block-renderers) for fenced blocks in Markdown;
- [notifications](#notifications) delivered to desktop, web, and mobile clients with custom tap routing;
- schema-validated RPC handlers and event streams running beside the daemon;
- [hooks](#hooks) that change or observe workspace, worktree, and agent operations;
- [agent providers](/docs/plugins/providers), [usage sources](#usage-sources), and [worktree managers](#worktree-managers);
- normal Paseo operations through the TypeScript SDK.

Plugin code is trusted and unsandboxed. Client surfaces run in the Paseo app. Backend contributions run in a subprocess with access to the daemon machine, including its files, processes, credentials, and network.

## Connected hosts

`usePaseo().hosts` in a client surface and `context.paseo.hosts` in a server handler or lifecycle hook
use the same [SDK host API](/docs/reference/sdk#clienthosts). They describe the selected daemon's saved
connections. Existing `useHosts()` and `getPaseoClient(serverId)` keep describing app-known hosts.

```ts
const remote = await context.paseo.hosts.client("srv_build_box");
try {
  return await remote.workspaces.list();
} finally {
  await remote.dispose();
}
```

A returned API owns its observations. Teardown of the plugin API also disposes derived scopes.
Keep remote calls inside the handler or lifecycle scope that owns them. Calling B does not forward
B's plugin lifecycle hooks to A. Registrations created by a routed plugin retain a source qualified
by the authenticated link and originating plugin.

## Project files

`paseo plugin init /absolute/path/to/my-plugin` creates:

```text
my-plugin/
  paseo-plugin.json
  index.client.tsx
  index.server.ts
  client/greeting.tsx
  server/greeting.ts
  shared/greeting.ts
  package.json
  tsconfig.json
  .gitignore
```

Pass `--server-only` to omit `index.client.tsx`, `client/`, `shared/`, and React dependencies when
the plugin runs only on the daemon.

The required root manifest is `paseo-plugin.json`:

```json
{
  "id": "my-plugin",
  "description": "Reviews changes before merge",
  "requirements": { "paseo": ">=0.8.0" }
}
```

| Field          | Required | Behavior                                                                                                                                                                        |
| -------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`           | Yes      | Default installation ID.                                                                                                                                                        |
| `name`         | No       | Non-empty display name for the registry, the website, your row in **Plugins**, and your settings header. Without it, Paseo shows the ID.                                        |
| `icon`         | No       | Relative path to a PNG inside the plugin package.                                                                                                                               |
| `media`        | No       | Array of default (English) image or video paths inside the package, or HTTPS URLs. Capture screenshots in English (**Settings → Language → English**). An empty array is valid. |
| `description`  | No       | Non-empty summary shown below the plugin name in **Plugins**.                                                                                                                   |
| `translations` | No       | Localized `name`, `description`, and `media` in other languages, read by the registry and ignored by Paseo. See [other languages](/docs/plugins/publishing#other-languages).    |
| `requirements` | No       | Supported Paseo versions, described below.                                                                                                                                      |
| `build`        | No       | Preparation commands, described in the CLI reference.                                                                                                                           |

Paths are relative to `paseo-plugin.json`, use forward slashes, and cannot contain `..`
segments. Registry listings for visual plugins require an interface image even though `media` is
optional in the runtime manifest. Capture default `media` in English (**Settings → Language →
English**), and put localized screenshots in `translations.<locale>.media`. See
[icons and screenshots](/docs/plugins/publishing#icons-and-screenshots) and
[other languages](/docs/plugins/publishing#other-languages) for accepted formats, before/after
examples, and listing rules.
Paseo validates the references without opening local assets or fetching URLs.

Unknown top-level fields are ignored. Known fields still validate, and unknown keys inside
`requirements` are rejected so a misspelled constraint cannot silently skip a compatibility check.
Manifests using `name`, `icon`, or `media` require Paseo 0.11.0 or later; older daemons reject
these fields during installation.

### Requirements

`requirements` is an optional object. Its supported keys, `paseo` and `app`, accept an npm semver
range. An omitted `requirements.paseo` means `<0.8.0`: the plugin predates the first breaking
plugin release. Paseo 0.8 and later reject it because `requirements.paseo` is required for current plugins.
Empty strings, invalid ranges, and unknown manifest requirement keys are rejected.

| Range            | Compatible releases                                                          |
| ---------------- | ---------------------------------------------------------------------------- |
| `>=0.8.0`        | 0.8.0 and later releases, including prereleases and future breaking releases |
| `^0.8.0`         | 0.8.x releases, including prereleases                                        |
| `>=0.8.3 <0.9.0` | 0.8.3 through the last 0.8 patch, including prereleases                      |

Prerelease Paseo versions also satisfy a range their stable core (`major.minor.patch`) satisfies, so `0.8.0-beta.1` satisfies `>=0.8.0` but not `<0.8.0`.

A prerelease minimum such as `>=0.12.0-beta.4` therefore also admits `0.12.0-beta.3` through its stable core `0.12.0`. Use a different stable core when you need to exclude earlier builds of that core.

`paseo plugin init` writes `>=` followed by the current CLI version and pins the matching SDK
for typechecking. Raise the minimum when adopting a newer API. Add an upper bound when a later
release is incompatible; a minimum alone does not promise protection from future breaking changes.

The daemon checks its version before installing, running preparation commands, or loading a plugin,
and checks again on startup, enable, and reload. A rejected update keeps the installed revision.
Each connected app checks its own version before evaluating client code and shows incompatibility
in **Plugins**. A compatible daemon does not make an older app compatible. A plugin with no
client entry does not require the connected app to match.

By default `requirements.paseo` applies to both the daemon and the app. Add `requirements.app` to
split them: `paseo` then constrains only the daemon, and `app` constrains only the app's client
bundle. Use it when the backend needs a newer release than the client code does, since mobile apps
lag the daemon.

```json
{ "requirements": { "paseo": ">=0.18.2", "app": ">=0.12.0" } }
```

`requirements.app` needs a daemon from the release that introduces it. Older daemons validate
manifests strictly and reject the unknown key at install and load, before any range check runs, so
they never show a version message. Always set `requirements.paseo` to that release or later when you
use `app`; `paseo` remains the daemon minimum and the fallback for apps that predate `app`, which
ignore it and keep applying `paseo`.

For example: `Plugin "review" requires Paseo >=0.8.0. Your daemon is 0.7.2.` When `requirements.app`
is the failing range, the message reads `requires Paseo app >=0.12.0. Your app is 0.11.0.` Use a
compatible plugin revision or update the named runtime. Releases before 0.8 do not understand this manifest field
and cannot show this new diagnostic.

### Runtime entries

| Entry              | Runtime               | Receives              | Required                                                                        |
| ------------------ | --------------------- | --------------------- | ------------------------------------------------------------------------------- |
| `index.client.tsx` | Paseo app, per client | `PluginClientContext` | When the plugin has any UI, callback, theme, or attachment source               |
| `index.server.ts`  | Daemon subprocess     | `PluginServerContext` | When the plugin contributes handlers, hooks, settings persistence, or providers |

At least one entry is required; both accept `.ts` or `.tsx`. A directory that still has only an
old `index.ts` fails to load; split it into `index.client.tsx` and/or `index.server.ts`.

Plugin, screen, sidebar-item, workspace-panel, Command Center item, attachment-source, and
slash-command IDs start with a lowercase letter and contain lowercase letters, numbers, or hyphens.

The generated `package.json` installs `@getpaseo/plugin` and the other host modules as development
dependencies for local typechecking and tests. Paseo supplies their runtime instances. Consumers do
not install them when adding the plugin.

Every other module lives in one of three directories. Nesting inside them is fine; a module at the
plugin root is a compile error.

| Directory | Compiled into      | Use it for                                                           |
| --------- | ------------------ | -------------------------------------------------------------------- |
| `client/` | App bundle only    | React, React Native, hooks, styles, surfaces, panels, and callbacks. |
| `server/` | Daemon bundle only | Node APIs, local resources, credentials, and RPC handlers.           |
| `shared/` | Both               | Zod RPC contracts and plain values imported by both runtimes.        |

## Runtime translations {#runtime-translations}

**Unreleased API.** Set `requirements.paseo` to the release that introduces these APIs before publishing your plugin. The [translation example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/translations) uses `>=0.12.1` provisionally; the introducing release has not been assigned.

Ship JSON resources with your client bundle. English (`en`) is required; other keys use canonical language tags such as `zh-CN`. Resources contain nested objects with string leaves. Other languages may omit keys, which fall back to English. Unknown keys, malformed resources, noncanonical locale tags, and mismatched interpolation placeholders are rejected when defining translations.

```ts
// client/messages.ts
import { defineTranslations } from "@getpaseo/plugin/client";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export const messages = defineTranslations({ resources: { en, "zh-CN": zhCN } });
```

Enable `resolveJsonModule` in your plugin's `tsconfig.json`. Paseo bundles these imports locally; no network loader runs. For example, the resource pair can contain:

`client/locales/en.json`:

```json
{
  "title": "Workspace notes",
  "add": "Add note",
  "notes_one": "{{count}} note",
  "notes_other": "{{count}} notes"
}
```

`client/locales/zh-CN.json`:

```json
{
  "title": "工作区笔记",
  "add": "添加笔记",
  "notes_other": "{{count}} 条笔记"
}
```

Call the plugin hook in React UI:

```tsx
import { useTranslation } from "@getpaseo/plugin/client";
import { Text } from "react-native";
import { messages } from "./messages";

function NoteCount({ count }: { count: number }) {
  const { t, locale } = useTranslation(messages);
  return <Text accessibilityLanguage={locale}>{t("notes", { count })}</Text>;
}
```

Use `messages.message(key, options?)` for persistent host-rendered labels:

```tsx
client.addScreen({
  id: "notes",
  title: messages.message("title"),
  Component: Notes,
});
```

`PluginText` is `string | PluginMessage`. Message references work in screen titles (including title functions), settings and sidebar titles, workspace and file panel titles, Command Center titles, slash-command descriptions and argument hints, button titles and labels, nested menu titles, attachment-source titles/picker titles/search placeholders, and theme names. Existing literal strings remain valid. Keep IDs, slash-command names, icons, URLs, and command search keywords stable.

Descriptor types keep their existing string defaults. When explicitly annotating translated descriptors, use the text parameter, for example `PluginScreenContribution<PluginText>`. Inline registrations infer this automatically.

For transient text in callbacks, call `client.i18n.t(messages, "add")`; it reads the app's current language at invocation. `client.i18n.locale` and the hook's `locale` report the resolved app language even when a message falls back to English. Do not store the result of `t` as a persistent registration label.

Keys come from English. Plural base keys such as `notes` require a numeric `count`; i18next selects the locale's `_zero`, `_one`, `_two`, `_few`, `_many`, or `_other` form. Use `{{name}}` for named interpolation and pass `{ name: value }`. JSON string values are widened by TypeScript, so interpolation names from imported JSON are checked at runtime; inline literal resources also infer required interpolation names. i18next formatting syntax such as `{{amount, number}}` uses the resolved language's `Intl` formatter.

An explicit app language wins over the device language; System follows the app's supported-locale resolution. Separate connected apps have independent languages. Changing language updates mounted UI and host labels without reloading the plugin, resetting component state, or replacing its RPC/query cache. Modal and popover content receives the same installation context on web and native.

Return language-neutral structured RPC data and translate its presentation in the client. Keep user drafts, agent output, raw daemon errors, logs, and terminal text unchanged. Manifest listing translations and `OVERVIEW.<locale>.md` are separate publication metadata; see [your listing page](publishing#your-listing-page).

## Runtime modules

Paseo builds each bundle from its matching entry. An import from `client/` into the daemon bundle,
from `server/` into the app bundle, or of a Node module anywhere in the app bundle is a compile
error. Server imports of React, React Native, or client SDK entries also fail. Shared code imports
only shared code: no Node, React, runtime-specific SDK entries, or runtime-specific types.

The SDK root (`@getpaseo/plugin`) contains shared data, schemas, and runtime-neutral helpers only.
Import client contexts and hooks from `/client`, server contexts and lifecycle contracts from
`/server`, and UI from `/client/ui`. These rules include type imports and transitive
dependencies. `/client/host` is private to the app host; plugins cannot import it.

### Client runtime

Paseo provides these modules to client code:

| Module                       | Use it for                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `@getpaseo/plugin`           | Shared data, `defineRpc`, `defineSettings`, `defineAttachmentSource`, `RpcInput`, and `RpcOutput` |
| `@getpaseo/plugin/client/ui` | Paseo UI components and UI hooks                                                                  |
| `@getpaseo/plugin/client`    | Client contribution contexts, `usePaseo`, `useRpc`, `useSettings`, and data hooks                 |
| `@tanstack/react-query`      | Request state and caching                                                                         |
| `react`                      | Components and hooks                                                                              |
| `react/jsx-runtime`          | Compiled JSX                                                                                      |
| `react-native`               | Cross-platform UI                                                                                 |
| `zod`                        | Shared schemas                                                                                    |

The host owns its paired React and renderer versions. The SDK's React peer range permits patch
versions for tooling and Node consumers; it does not change the app's pinned React version or
guarantee compatibility with another host's renderer.

These exact module specifiers use the host's runtime instances. A client bundle that requests another host module fails with `Module "<name>" is not available in plugin client code`.

Do not import `lucide-react-native`, `react-native-svg`, or DOM libraries. Use the host-rendered `Icon` and `ProviderIcon` components in plugin UI. Contribution `icon` fields take a [Lucide icon name](https://lucide.dev/icons/), inline SVG, or a component; Paseo validates the icon and renders it. See [Icons](#icons).

### Cross-platform rules

Client code runs on iOS, Android, browsers and Electron (React Native Web), and the native GPUI
desktop client (macOS, Linux, and Windows). A component that assumes DOM globals crashes on phones
and on the native desktop client. The rules:

| Do                                                                                                                                                      | Do not                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `View`, `Text`, `Pressable`, `TextInput` from `react-native`; `ScrollView`, `FlatList`, `ContextMenu`, `DropdownMenu` from `@getpaseo/plugin/client/ui` | `<div>`, `<span>`, `<button>`, or any HTML element                          |
| `style` objects built from `theme.colors` and `layout.compact`                                                                                          | `className`, CSS strings, or hardcoded colors                               |
| `onPress` and host primitives such as `ContextMenu` and `DropdownMenu`                                                                                  | `onClick`, `onMouseEnter`, or hand-rolled `Platform.OS === "web"` menus     |
| `Linking`, `copyText`, and host UI primitives                                                                                                           | `window`, `document`, `localStorage`, `navigator`, `location` in components |

The scaffold's `tsconfig.json` omits the DOM library. Keep DOM globals out of cross-platform
components; do not add `/// <reference lib="dom" />` or `"DOM"` to `lib`.

`layout.platform` reports `"ios"`, `"android"`, or `"web"` (for browsers, Electron, and the native
GPUI desktop client). React Native's `Platform.OS` reports the underlying runtime instead: `"ios"`,
`"android"`, `"web"` (browsers and Electron), or `"macos"`, `"linux"`, or `"windows"` on the native
GPUI desktop client. Because `Platform.OS` is not `"web"` on native desktop, use `layout.compact`
for responsive layout decisions and use host primitives such as `ContextMenu` and `DropdownMenu`
instead of branching on `Platform.OS === "web"`.

### Uncaught errors

On iOS and Android, React Native treats an error thrown out of a press handler, timer, animation
frame, or microtask as fatal: a release app terminates. Paseo catches such an error when its stack
has a frame of plugin code. The app logs `[Plugins] Uncaught error in <host>/<plugin>` and keeps
running. Render and effect errors stay inside the plugin error boundary.

Paseo finds plugin code by its source URL, `paseo-plugin://<host>/<plugin>/index.client.js`. Code
that your client bundle compiles with `new Function` gets a source URL too. Other compiled code has
no source URL on Hermes, so its errors stay fatal. This includes code from `eval`, from
`globalThis.Function`, and from a `new Function` call inside code that was itself compiled. If you
compile code that way, end the source with `//# sourceURL=paseo-plugin://<plugin-id>/<file>.js`.

### Play audio

Call `client.playAudio({ base64, mimeType }): Promise<void>` to play an audio file on the
current client (browser, Electron, iOS, or Android). Pass the base64 file returned by your
plugin RPC; no browser globals or platform checks are needed.

```ts
const audio = await client.rpc(renderSpeech, { text: "Your agent needs you" });
// renderSpeech returns { base64: string, mimeType: "audio/wav" }.
await client.playAudio(audio);
```

The promise resolves when playback finishes and rejects if the file is invalid, playback
fails, or the plugin unloads. Calls share Paseo's voice playback queue and play in order.
Unloading a plugin cancels its active and queued audio. Voice playback controls can also
interrupt that shared queue. Playback does not request microphone permission.

Use PCM WAV or MP3 for portable files. Other codecs depend on the client's decoder.
MIME parameters are accepted. Pass a complete audio file; raw PCM samples are not supported.
Browsers require user interaction before allowing sound; handle rejection and offer a
play button. The function plays on the device running the plugin client, not on the daemon,
and does not promise delivery while the app is suspended or closed.

### External links and workspace browsers

Use `ExternalLink` to open documentation outside Paseo:

```tsx
import { ExternalLink } from "@getpaseo/plugin/client/ui";

export function DocumentationLink() {
  return <ExternalLink href="https://paseo.sh/docs">Open documentation</ExternalLink>;
}
```

The component has accessible link semantics and uses the same opener as
`openExternalUrl(url: string): Promise<void>`:

```ts
import { openExternalUrl } from "@getpaseo/plugin/client";

export async function openDocumentation() {
  await openExternalUrl("https://paseo.sh/docs");
}
```

Call the function directly from a user interaction so the browser permits a new tab.

| Platform      | External links                                                     | `navigation.openBrowser`                         |
| ------------- | ------------------------------------------------------------------ | ------------------------------------------------ |
| Electron      | System browser for HTTP(S); consent prompt for custom app schemes  | Available; creates a local workspace browser tab |
| Browser web   | New tab with `noopener,noreferrer`; browser handles custom schemes | `undefined`                                      |
| iOS / Android | OS URL handler for HTTP(S); consent sheet for custom app schemes   | `undefined`                                      |

Navigable `paseo://` links (such as `paseo://h/<serverId>/agent/<agentId>`) navigate inside Paseo on every platform instead of bouncing out to the OS.

#### ExternalLink props

| Prop                            | Required | Behavior / default                                                         |
| ------------------------------- | -------- | -------------------------------------------------------------------------- |
| `href: string`                  | Yes      | Destination URL (HTTP(S), custom app scheme, or navigable `paseo://` link) |
| `children: ReactNode`           | Yes      | Link text or inline React Native content                                   |
| `accessibilityLabel: string`    | No       | Overrides the accessible name derived from the content                     |
| `testID: string`                | No       | Test identifier; unset by default                                          |
| `onError(error: unknown): void` | No       | Receives opening errors; defaults to logging them                          |

#### Open a workspace browser

Use `navigation.openBrowser` from any surface that receives `navigation`. Check availability before rendering
the action. This workspace panel chooses an external link on other platforms:

```tsx
import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import { Pressable, Text } from "react-native";

export function DocumentationPanel({ navigation, workspaceId, theme }: PluginWorkspacePanelProps) {
  const openBrowser = navigation?.openBrowser;
  const url = "https://paseo.sh/docs";

  if (!openBrowser) {
    return <ExternalLink href={url}>Open documentation</ExternalLink>;
  }

  return (
    <Pressable accessibilityRole="button" onPress={() => openBrowser({ url, workspaceId })}>
      <Text style={{ color: theme.colors.foreground }}>Open in workspace browser</Text>
    </Pressable>
  );
}
```

`navigation.openBrowser({ url, workspaceId, serverId? }): void` creates and focuses a new tab.
It never opens externally as an automatic fallback.

| Option                | Required | Behavior / default                                                |
| --------------------- | -------- | ----------------------------------------------------------------- |
| `url: string`         | Yes      | Absolute HTTP(S) destination                                      |
| `workspaceId: string` | Yes      | Workspace already present in the target host's app workspace list |
| `serverId: string`    | No       | Defaults to the surface or panel's selected host                  |

To target another host, pass its ID with that host's workspace ID:

```ts
openBrowser({ url, workspaceId: remoteWorkspaceId, serverId: remoteServerId });
```

`serverId` selects workspace ownership. The page runs on your local desktop, including
for remote workspaces; `localhost` URLs refer to that desktop.

#### Errors and refusal

| Condition                                                                 | Result                                                                         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| External URL is malformed, uses a blocked scheme, or user cancels consent | Ignored; `openExternalUrl` resolves without opening anything                   |
| OS opener fails                                                           | `openExternalUrl` rejects; `ExternalLink` calls `onError` or logs the error    |
| Browser blocks a new external tab                                         | Cannot be distinguished from a successful `noopener` open                      |
| In-app browser URL is malformed or uses a non-HTTP(S) scheme              | Throws `Only absolute HTTP(S) URLs are supported.` before creating a tab       |
| In-app browser workspace ID is empty                                      | Throws `workspaceId is required.` before creating a tab                        |
| Target host/workspace is unknown or its workspace list has not loaded     | Throws `Workspace is unavailable on the requested host.` before creating a tab |

Use the [settings API](#settings-screens) for typed host-scoped persistence across clients.
Use `openSettings` and `openScreen` for your own registered contributions, and the
[workspace layout](#workspace-layout) handle to open panels.

### Server runtime

Paseo provides `@getpaseo/plugin`, `@getpaseo/plugin/server`,
`@getpaseo/plugin/server/provider`, `@getpaseo/plugin/server/acp`, `@getpaseo/plugin/server/usage`,
`@getpaseo/plugin/server/authentication`, and `zod` to server code. Backend
contributions run in a daemon subprocess with Node access to the host machine. Keep filesystem,
process, credential, and other machine-local work under `server/`. A plugin without
`index.server.ts` starts no subprocess.

### Providers

Follow [Build a provider plugin](/docs/plugins/providers) for direct and ACP implementations,
session lifecycle, option controls, timeline renderers, testing, and distribution.

Call `server.registerProvider()` with a `ProviderRegistration` from
`@getpaseo/plugin/server/provider`. Its connection accepts inputs with `send()` and emits complete state
snapshots through `onEvent()`. `send()` reports acceptance only; prompt disposition, turns,
configuration, persistence, permissions, and failures are events.

Use the single `session.prompt` input for messages, structured commands, steering, and command side
effects. Repeat `clientMessageId` on the live user timeline item and publish exactly one matching
`session.prompt_result`. Publish provider-created children as sessions with `parentSessionId`.
Report measurements as `metrics` on a completed `session.turn` and through `session.metrics`. See
[Report metrics](/docs/plugins/providers#report-metrics).

Provider options are one record, `ProviderSessionConfig.providerOptions` on `session.open`. It
includes configured defaults and per-agent overrides; validate and apply it in your provider. Report
`controls` in `session.config` for the top-level keys that get a toggle or select in the composer,
with the values the session runs under `providerOptions`. A running-session change arrives as
`session.configure` with `changes.providerOptions`. See [Provider options](/docs/reference/sdk#provider-options)
for configuration and merge semantics.
Host tools arrive as MCP servers in the complete
session config.

Paseo refreshes an agent by closing its current provider session and opening it with current
configuration and persistence. Providers re-read external state during `session.open`.

Use `runAcpProvider()` from `@getpaseo/plugin/server/acp` to adapt a command-backed ACP. Add transformer
hooks for vendor behavior. See [Adapt an ACP agent](/docs/plugins/providers#adapt-an-acp-agent).

In `discover`, `configure`, `request`, and `steer`, call `context.request(method, params)` to send an
ACP extension request. The promise returns a JSON value or rejects with the agent's JSON-RPC error.
See [Handle agent extensions](/docs/plugins/providers#handle-agent-extensions) for the `request`,
`steer`, and `error` hooks. `error(error, context)` also receives the agent's JSON-RPC
`context.code` and `context.data`.

In `toolCall`, use `context.mcpServerNames` to recognize servers that Paseo supplied when it opened
the ACP session. Include an empty-list fallback for older SDK versions or servers configured
directly in the agent. `toolCall.content` holds the call's ACP `content` blocks, and
`context.previous` is the call as Paseo last presented it, after every transformer. Both are absent
on older SDK versions, and `previous` is absent on a call's first update. See
[Adapt an ACP agent](/docs/plugins/providers#adapt-an-acp-agent) for the standard tool cards.

`toolCall.mcp` is `{ server, tool }` for an MCP call, and Paseo copies it to the timeline row and
the permission request. Paseo fills it when the call's `name` is `mcp__server__tool`,
`mcp_server_tool`, or `server.tool` for a server in `context.mcpServerNames`. If your agent spells
MCP calls another way, set `mcp` in `toolCall`, using `parseMcpToolName(name, serverNames)` from
`@getpaseo/plugin/server/acp` for those three spellings. Leave `mcp` unset when you would have to
guess the server. A provider built without ACP sets `mcp` on its own `tool_call` items and
permission requests.

Use `config(state, context)` to return the configuration snapshot that Paseo displays.
Paseo calls this synchronous hook for initial, notification, and committed configuration snapshots.
Use `configure` to send changes to the agent.

Publish `session.commands` to advertise slash commands and skills. Each entry carries `name`,
`description`, and optional `argumentHint` and `kind`. The composer suggests both kinds at the
start of a prompt. Use `kind: "skill"` if the agent accepts the skill inline as part of a normal
message. The default kind is `"command"`.

In the ACP shim, use `command(entry, context)` to return a rewritten entry for each advertised
slash command. For example, a plugin with a vendor skill registry can set the kind with
`return { ...entry, kind: skills.has(entry.name) ? "skill" : "command" }`.

`ProviderRegistration.icon` is a file path relative to the plugin directory, such as `icon.svg`.
It must resolve inside that directory to a regular file that follows the
[SVG icon rules](#svg-rules). Paseo reads and validates the file when the plugin starts; the string
is never inline SVG or a URL.

#### Provider installation

**Requires Paseo 0.17.** Older versions ignore `installation`.
`ProviderRegistration.installation` fills the **Installation** section of the provider's settings.
Every member is optional. Paseo hides the section when you declare neither `inspect` nor
`installUrl`. [Report installation and updates](/docs/plugins/providers#report-installation-and-updates)
has a complete example. Import the types from `@getpaseo/plugin/server/provider`.

```ts
interface ProviderInstallation {
  installUrl?: string;
  updateUrl?: string;
  inspect?(context: ProviderInstallationContext): Promise<ProviderInspection>;
  checkForUpdates?(context: ProviderUpdateCheckContext): Promise<ProviderUpdateCheck>;
  update?(context: ProviderUpdateContext): Promise<ProviderUpdateResult>;
}
```

| Member            | Called                                                       | Deadline | Answer kept                                      |
| ----------------- | ------------------------------------------------------------ | -------- | ------------------------------------------------ |
| `inspect`         | When the provider list or a provider's page shows            | 20 s     | 30 s                                             |
| `checkForUpdates` | After `inspect` answers `installed`, or without `inspect`    | 25 s     | 1 hour for `current` or `available`, else 30 s   |
| `update`          | When the user selects **Update**, one at a time per provider | None     | Paseo reads both answers again after `succeeded` |

**Refresh** in the provider's settings skips the kept answers and clears a failed update. Paseo
never calls these members before a session or on a schedule. A deadline or a throw becomes an error that shows the message.

`installUrl` and `updateUrl` are `http` or `https` pages that Paseo opens in the browser. The
plugin fails to start when either is another kind of URL.

The context:

| Field              | Type                                      | Meaning                                                                                                                         |
| ------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `launch`           | `ProviderInstallationLaunch \| undefined` | The launch a session would use, with `resolved`. Absent when the registration declares no `command`.                            |
| `signal`           | `AbortSignal`                             | Aborts when Paseo stops waiting or the daemon stops.                                                                            |
| `installedVersion` | `string \| undefined`                     | `checkForUpdates` only. The `version` `inspect` reported, as written. Absent when it reported none or you declare no `inspect`. |
| `report`           | `(event: ProviderUpdateReport) => void`   | `update` only. Shows `{ type: "stdout" \| "stderr" \| "message", text }` to the user in order.                                  |

`ProviderInstallationLaunch` is `{ command, args, env, resolved }`. With `resolved: true`, `command`
is the executable's path. With `resolved: false`, Paseo did not find the executable and `command`
is the configured name.

Answers:

| Type                   | Values                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `ProviderInspection`   | `{ status: "installed", version?: string }` or `{ status: "not_installed" }`                                                            |
| `ProviderUpdateCheck`  | `{ status: "current" }`, `{ status: "available", versions?: string[], message?: string }`, or `{ status: "unknown", message?: string }` |
| `ProviderUpdateResult` | `{ status: "succeeded", message?: string }` or `{ status: "failed", message: string }`                                                  |

Paseo shows `version`, `versions` and `message` as written and does not parse or sort them. It
reuses a `current` or `available` answer for up to an hour while `inspect` reports the same
`version`. It keeps the last 65,536 characters of `report` output. An answer that does not match these
shapes is an error. **Update** appears once `inspect` reports the CLI installed and you declare
`update`, whatever `checkForUpdates` answers and whether you declare it; without `update`, Paseo
offers `updateUrl` on the same terms.

#### Provider troubleshooting

**Requires Paseo 0.18.** Older versions ignore `docsUrl` and show only the `diagnostic` text.
The ⋮ menu in the provider's settings has **Diagnostic report** and **Docs**. Users copy the report into a bug report, so put the facts
that explain a wrong result into it.

`ProviderRegistration.docsUrl` is the `http` or `https` page that **Docs** opens. Point it at the
page that says how to set up the provider and how to fix its common problems. The plugin fails to
start when it is another kind of URL. Paseo hides **Docs** when you declare none.

The report is your provider's `label` and one `Label: value` row per line. Paseo writes these rows:

| Row                                                            | Shown                                                                  |
| -------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `Command source`, `Configured command`                         | When you declare `command`                                             |
| `Daemon PATH`, `Daemon shell`, `PATH matches`, `Resolved path` | When you declare `command`                                             |
| `Version`                                                      | When Paseo found the executable and you declare `installation.inspect` |
| `Models`, `Status`                                             | Always                                                                 |

`status(request)` adds your rows after them. `request.launch` is the launch a session would use.

```ts
async status({ launch }) {
  if (!launch) return { available: false, diagnostic: "example-agent has no command" };
  const profile = launch.env.EXAMPLE_PROFILE ?? "default";
  return { available: true, diagnostic: `Profile: ${profile}\nSign-in: ${signInSource(launch.env)}` };
}
```

| Answer                             | Result                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------ |
| `{ available: true, diagnostic? }` | Each line of `diagnostic` is one row. Write each line as `Label: value`.       |
| `{ available: false, diagnostic }` | The provider is unavailable. The report shows `diagnostic` in the `Error` row. |

Paseo calls `status` each time it checks whether the provider is available, not only for the
report. The report does not wrap lines, so write short rows.

### Usage sources

**Requires Paseo 0.11.** Register a source from your server entry with
`server.registerUsageSource()`. Import its contract and helpers from
`@getpaseo/plugin/server/usage`.

A source that needs its plugin's provider command may set `provider` to that provider's ID.
The daemon supplies the resolved launch in `scope.launch` for global discovery and for that
provider's sessions. The launch includes the trusted process environment; keep it daemon-side and
use an opaque store locator as the input. It is absent when the provider is unavailable.

A source implements two calls:

```ts
interface UsageAccount {
  key: string;
  label?: string;
  harness?: string;
  input: JsonValue;
}

type UsageScope =
  | { kind: "global"; launch?: ProviderLaunch }
  | {
      kind: "session";
      provider: string;
      model?: string;
      env: Record<string, string>;
      launch?: ProviderLaunch;
      instance?: { id: string; label: string; dir?: string };
    };

interface UsageSourceRegistration {
  id: string;
  label: string;
  icon?: string;
  provider?: string;
  providers?: readonly string[];
  locatorEnvKeys?: readonly string[];
  input: ZodType;
  refresh?: "automatic" | "manual";
  discover(scope: UsageScope): Promise<UsageAccount[]>;
  fetch(input: unknown): Promise<UsageReport>;
}

type UsageReport =
  | {
      status: "available";
      planLabel?: string;
      windows: UsageWindow[];
      balances?: UsageBalance[];
      details?: UsageDetail[];
    }
  | { status: "unavailable"; problem: UsageProblem }
  | { status: "error"; error: string; retryAt?: string };

type UsageProblem =
  | { kind: "expired"; expiresAt: string; refreshedBy?: string }
  | { kind: "rejected"; status: number; refreshedBy?: string }
  | { kind: "no_quota"; detail: string };
```

Session discovery returns only the login that agent runs on. The agent popover uses only those
inputs; it never tries logins from global discovery or other agents. For any other provider,
return `[]`. Global discovery lists every account, including expired logins.

Resolve the session account from that session's launch environment. Return `[]` when no login exists.
Never scan default stores from session discovery or scan agents from global discovery. Discovery is a query, with no agent
lifecycle hooks. Closed agents have no session scope until resumed.

The host's Usage list also runs session discovery once for each enabled provider that configures a
config-directory or credential-store locator env var, so a custom provider's login appears before any
of its agents run. The daemon dispatches that scope **only** to usage sources whose declared
`providers` list explicitly includes that provider's base ID (or its own ID when it extends none),
with no `model` and with `env` filtered to the standard OS/XDG locator variables (`HOME`,
`USERPROFILE`, `USER`, `APPDATA`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`) plus
any source-declared `locatorEnvKeys`. Undeclared provider env entries (such as auth tokens, API keys,
and arbitrary config vars) are stripped by default; only the source declaring `provider` (within the owning plugin or built-in plugins) also receives
the provider's resolved `launch` (command, args, and full resolved env). The daemon sets the `harness` of each login found this way to the
provider's label, so a failed login names its provider. A login that global discovery found first
keeps its `harness`.

That scope also carries `instance`: the provider's `id`, `label` and, when it keeps its own data
directory, `dir`. Each report lists the providers that run on its login, and Usage names the card
after them, so your source does not add provider names to labels. Agent session scopes and older
hosts omit `instance`.

Inputs name credential stores; never put credentials in inputs or reports. Paseo validates each
input against your schema before calling `fetch()`. The same key in any scope is the same report;
fetches share a five-minute cache only when their ordered login inputs match. Each login fetch
has a 20-second deadline.

Set `refresh: "manual"` when each fetch costs the user something, for example a vendor quota check
that the vendor asks you to run only on request. **Requires Paseo 0.19.0**; older versions ignore
the field and fetch on their own schedule, so set `requirements.paseo` to `>=0.19.0`. Paseo then
calls `fetch()` only when the user selects **Refresh** in Usage or runs `paseo usage ls --refresh`.
Starting the daemon, opening Usage, the sidebar summary, and agent popovers do not call it. Until
the first refresh after the daemon starts, the report has the status `not_fetched` and the card asks
the user to refresh. After that, Paseo shows the last result until the next refresh, and it does
not retry a failed fetch. The report carries `refresh: "manual"`, so every client can tell that its
values change only on request. Discovery still runs on every list, so keep `discover()` free of the
costly call.

When the vendor says when to ask again, such as a rate limit's `Retry-After`, return
`{ status: "error", error, retryAt }` with `retryAt` as an ISO time. **Requires Paseo 0.19.0**;
older versions ignore the field. Paseo then does not call `fetch()` for that account before
`retryAt`, except when the user selects **Refresh**. If the vendor must not be called early even on
Refresh, keep the wait in your source and answer from it. Put the reason in `error` and leave the
time out: the Usage card counts down to `retryAt`, and `paseo usage` prints it. Clients older than
0.19.0 show only `error`.

Built-in session routes:

| Source                 | Session                                       | Login store                                                                                                                                                    |
| ---------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude                 | `claude`                                      | `CLAUDE_CONFIG_DIR`, or the default; on macOS, the directory's Keychain entry takes precedence                                                                 |
| Claude                 | `pi`, `omp` with `anthropic/…` model          | That harness's Anthropic login store                                                                                                                           |
| Codex                  | `codex`                                       | `CODEX_HOME/auth.json`, or the default; without that file, the keyring login, through `codex app-server`                                                       |
| Codex                  | `pi`, `opencode`, `omp` with `openai/…` model | That harness's OpenAI login store                                                                                                                              |
| Cursor                 | `cursor`                                      | cursor-agent's `auth.json` for that session's `XDG_CONFIG_HOME`, `APPDATA`, or home directory; on macOS, the Keychain unless `AGENT_CLI_CREDENTIAL_STORE=file` |
| Muse                   | `muse`                                        | That session's own Muse launch/config                                                                                                                          |
| Other built-in sources | Any                                           | No session discovery                                                                                                                                           |

Claude excludes Bedrock, Vertex, and foreign `ANTHROPIC_BASE_URL` sessions. Codex excludes sessions
with `OPENAI_BASE_URL` set. Cursor excludes sessions that authenticate with `CURSOR_API_KEY` or
`CURSOR_AUTH_TOKEN`.

Use a stable account key: 1–128 characters from `[A-Za-z0-9._-]`. It identifies the account or
organization whose quota is metered and survives token rotation. Never use a credential or raw
email as the key. Use `hashAccountKey()` for sensitive stable identities or a store locator when
account metadata is unavailable. Labels can name accounts without becoming their identity.

Return logins in preference order and set `harness` to the owning harness's display name, such as
Codex, OpenCode, Pi, or OMP. The daemon treats inputs as opaque and never derives labels from them.

The host-wide Usage modal groups logins with the same key into one account card and tries them
concurrently, preferring the discovery order when selecting a result. If any login returns
`available`, it shows usage with no errors. If all fail, it shows
every login's error on a separate line with its harness label and its own remedy.
Discovery failures are logged by the daemon and produce no card.

Window names must come from provider data: an explicit duration, a named API field such as
`five_hour` or `weekly`, or the provider's own period name. Response slots and reset countdowns
do not establish duration. When the provider omits it, use a neutral name such as “Rolling” or
“Primary limit” and explain the missing metadata next to the adapter.

For numeric durations, use `windowFromReportedDuration()` from
`@getpaseo/plugin/server/usage` (Paseo 0.11+). Pass the reported seconds or `null`, a neutral
`unknown` identity and name, and an optional stable quota `scope`. The helper derives the ID,
label, and short label together; it accepts no duration-label override. For named API periods,
use `windowFromUsedPct()` with names justified by that field. Set `durationSeconds` when
the period has a known fixed length. Usage Details uses it with the reset time and the
latest reading to estimate whether the quota will last until reset. If the source returns
a previous reading, include its measurement time as an ISO timestamp in the report’s
`observedAt` field.

A window ID identifies a quota scope and period, never its response position, utilization, or
reset instant. Scope model-specific quotas by the provider's stable feature ID, falling back to
the reported limit name when no ID exists. Preserve IDs across slot moves and display-name
changes. Do not alias an old ambiguous ID to a different period: saved pins match source and
window IDs across all accounts, so users must select the corrected window again.

`summary: true` selects source defaults until the user customizes pins. The app computes one
effective selection for cards, the sidebar, and toggles. The first edit snapshots those defaults;
an explicit empty selection stays empty.

Report every number the user may want to watch, such as credits or spend, as a balance, not a
detail. Users can pin balances to the sidebar beside windows, keyed by source and balance ID the
same way; details are text and never pin. Give a balance a `shortLabel` as you would a window,
such as `"cr"`, or `""` when its unit already names it, as a dollar amount does.

Re-read the selected store in `fetch()` so the CLI's token rotations take effect. If you discover
a specific account, pass its identity in the input and verify it before returning usage.
Throw if the store disappears or the login changes accounts. The next discovery updates the card.
Only the CLI should redeem its refresh tokens or write its credential stores.

Use `unavailable(problem)` to explain why an existing login cannot supply quota. It requires a
problem; there is no zero-argument form. `expiresAt` is an ISO timestamp. A rejected login carries
the upstream HTTP status. `refreshedBy` is a CLI name, such as `claude`, `codex`, `opencode`, `omp`, or
`pi`. Paseo owns the remedy sentence. Do not put instructions or user-facing sentences in that
field. For `no_quota`, `detail` is displayed verbatim.

```ts
import { z } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { hashAccountKey, unavailable } from "@getpaseo/plugin/server/usage";
import { findLoginStores, readLogin, readQuota } from "./server/logins";

const input = z.object({ path: z.string() }).strict();

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "example-usage",
    label: "Example",
    icon: "icon.svg",
    input,
    discover: async () =>
      (await findLoginStores()).map((path) => ({
        key: hashAccountKey(path),
        input: { path },
      })),
    fetch: async (value) => {
      const { path } = input.parse(value);
      const login = await readLogin(path);
      if (login.expiresAt <= Date.now())
        return unavailable({
          kind: "expired",
          expiresAt: new Date(login.expiresAt).toISOString(),
          refreshedBy: "example",
        });
      return readQuota(login);
    },
  });
  return () => {};
}
```

Built-in Claude discovery prefers the macOS Keychain login and uses the Claude Code credential
file only when Keychain is empty. `CLAUDE_CONFIG_DIR` selects that file's directory. Fresh tokens
use the OAuth profile's account and organization IDs; expired or rejected profiles use a locator
hash. Codex prefers Codex CLI, OpenCode, Pi, then OMP and groups by the ChatGPT account ID from stored
metadata or JWT claims. Pi and OMP logins remain discoverable when expired. OMP requires
`node:sqlite`.

`usage.list_reports` discovers accounts for the requested agent. A host-wide request discovers
the defaults and revisits the agents whose usage Paseo has already queried. A request with report
IDs fetches known reports using their existing discovery inputs. Reports are cached for five minutes
by default; automatic sources can set `cacheTtlMs` to choose a different cache window.
Set `forceRefresh` to bypass that cache. Entries carry `id`, `account.label`, and `fetchedAt`.
Failed accounts also carry optional
`loginErrors` entries with `harness` and each login's failed `report`. Clients gate the feature
on `server_info.features.usageSources`. The older `provider.usage.list` RPC maps the same reports
for 0.10 clients and renders problems into its `error` string.

The source icon is a file path with the same rules as a provider icon.

## Worktree managers {#worktree-managers}

**Requires Paseo 0.17.** Register a worktree manager from `index.server.ts` with
`server.registerWorktreeManager()` when an external tool such as Worktrunk should own creating,
removing, and restoring Git worktrees instead of Paseo running `git worktree add` and
`git worktree remove` directly.

```ts
import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  return server.registerWorktreeManager({
    async create(request, { signal }) {
      if (request.kind !== "branch-off") return;
      const { stdout } = await execCommand(
        "wt",
        [
          "-C",
          request.repoRoot,
          "switch",
          "--create",
          request.branch,
          "--base",
          request.startPoint ?? request.baseRef,
          "--no-cd",
          request.untrusted ? "--no-hooks" : "--yes",
          "--format=json",
        ],
        { signal },
      );
      const { path } = JSON.parse(stdout) as { path: string };
      return { type: "created", path };
    },
    async remove({ repoRoot, path, force, untrusted }, { signal }) {
      const skipHooks = untrusted || repoRoot === null;
      await execCommand(
        "wt",
        [
          "-C",
          repoRoot ?? path,
          "remove",
          "--foreground",
          "--no-delete-branch",
          skipHooks ? "--no-hooks" : "--yes",
          ...(force ? ["--force"] : []),
          path,
        ],
        { signal },
      );
      return { type: "removed" };
    },
    async restore({ repoRoot, path, target, untrusted }, { signal }) {
      if (target.type !== "branch") return;
      const { stdout } = await execCommand(
        "wt",
        [
          "-C",
          repoRoot,
          "switch",
          target.branch,
          "--path",
          path,
          "--no-cd",
          untrusted ? "--no-hooks" : "--yes",
          "--format=json",
        ],
        { signal },
      );
      const { path: restoredPath } = JSON.parse(stdout) as { path: string };
      return { type: "restored", path: restoredPath };
    },
  });
}
```

- **Create** runs after all `worktree.create.before` hooks and before `worktree.create.after`.
  All managers share 120 seconds for each create request. Return `{ type: "created", path }` to
  claim creation. If you return `undefined`, Paseo tries the next manager or uses built-in Git.
  For branch-off, Paseo resolves `baseRef` and refreshes a remote-tracking starting ref before
  calling the manager. If the fetch fails, Paseo uses the cached ref. When `request.untrusted` is `true` (for
  example, a fork change request), skip repository-defined hooks. Paseo verifies that `path` is a
  safe, newly created Git worktree of the same repository on a named branch, then records the
  checked-out `HEAD` branch (managers may normalize or uniquely name the branch, and should create a
  new branch for `branch-off`), writes comparison-base metadata, and seeds `paseo.json`. Paseo uses the
  returned path to roll back a failed adoption or later creation step. If the callback throws or
  its signal aborts before it returns, the manager is responsible for cleaning up any worktree it
  created. First-agent branch auto-rename is skipped for manager-created worktrees.
- **Remove** is optional and runs on workspace archive and creation rollback, after Paseo runs
  `paseo.json` teardown and saves `refs/paseo/kept-commits/<sha>` for restore. Return
  `{ type: "removed" }` after removing the directory, or `undefined` to fall back to Git. When
  `untrusted` is `true` (for example, a fork change request) or `repoRoot` is `null`, skip
  repository-defined hooks and run against `repoRoot` when available. Paseo routes removal to the
  plugin that created the worktree and falls back to Git when that plugin is disabled or uninstalled.
  Paseo keeps the directory if it contains another linked Git worktree. Standalone clones and
  submodules follow normal removal. During archive, an active workspace nested inside the directory
  also keeps it on disk. If the callback throws or times out after 120 seconds, Paseo skips Git
  fallback. During archive, Paseo logs the callback failure and still archives the workspace.
  Any files the callback left stay on disk.
- **Restore** is optional and runs when unarchiving a workspace whose worktree directory was deleted.
  It receives the recorded `path` that the recreated worktree must occupy, `target` (`branch`,
  `commit`, or `from-base`), and `untrusted`. Return `{ type: "restored", path }` or `undefined` to
  fall back to Git. Paseo verifies the checkout matches the requested branch, detached commit, or
  new branch at the requested base commit. The same cleanup rules apply as for create. When
  `restore` falls back to Git, Paseo clears the workspace's manager ownership
  so subsequent archives also use Git.

See the complete [worktrunk example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/worktrunk).

## Tunnel providers {#tunnel-providers}

**Requires Paseo 0.18.** Register a tunnel provider from `index.server.ts` with
`server.registerTunnelProvider()` to turn a local HTTP `host:port` target into a public HTTPS URL.
The registration returns a cleanup function that unregisters the provider and closes its active
exposures.

```ts
import {
  execCommand,
  spawnProcess,
  terminateProcess,
  type PluginServerContext,
} from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  return server.registerTunnelProvider({
    id: "custom-tunnel",
    label: "Custom Tunnel",
    description: "Expose local HTTP targets through a custom tunnel binary.",
    docsUrl: "https://example.com/docs/custom-tunnel",
    async status({ signal }) {
      try {
        const { stdout } = await execCommand("custom-tunnel", ["--version"], {
          signal,
          timeout: 5_000,
        });
        return { status: "available", detail: stdout.trim() || undefined };
      } catch {
        return {
          status: "unavailable",
          reason: "custom-tunnel is not installed or not on PATH.",
          installUrl: "https://example.com/install",
          fixHint: "Install custom-tunnel and make sure that it is on PATH.",
        };
      }
    },
    async open(target, { report, signal }) {
      report({ type: "connecting" });
      const child = spawnProcess("custom-tunnel", ["http", `${target.host}:${target.port}`], {
        stdio: "pipe",
      });
      signal.addEventListener(
        "abort",
        () => {
          void terminateProcess(child, "SIGTERM").catch(() => undefined);
        },
        { once: true },
      );
      let ready = false;
      child.stderr.on("data", (chunk) => {
        if (ready || signal.aborted) return;
        const match = /https:\/\/[a-z0-9.-]+/i.exec(String(chunk));
        if (!match) return;
        ready = true;
        report({ type: "ready", url: match[0], stability: "ephemeral" });
      });
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", () => resolve());
      });
      report({ type: "closed", reason: signal.aborted ? "aborted" : undefined });
    },
  });
}
```

- `id` must match `/^[a-z][a-z0-9._-]*$/` and must be unique across installed and built-in plugins.
- `status({ paseo, signal })` checks whether the provider can open tunnels on this host. Return
  `{ status: "available", detail? }` or `{ status: "unavailable", reason, installUrl?, fixHint? }`.
- `open(target, { paseo, signal, report })` owns one exposure until `signal` aborts or the tunnel
  closes. `target` carries `{ id, host, port, label?, slug? }`.
- Call `report(event)` as the exposure changes state:
  - `{ type: "connecting", detail? }`
  - `{ type: "ready", url, stability?: "ephemeral" | "stable", detail? }`
  - `{ type: "reconnecting", reason? }`
  - `{ type: "error", message, recoverable?: boolean }`
  - `{ type: "closed", reason? }`
- Keep `open()` pending while the tunnel stays up. When `signal` aborts, stop child processes or
  remote rules, report `{ type: "closed" }`, and resolve. If `open()` throws or exits before
  reporting `ready`, Paseo fails the exposure and removes it cleanly.

See the complete [tunnel-provider example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/tunnel-provider).

## Authentication sources {#authentication-sources}

For a linked provider, open **Settings → Host → Providers** and select the provider. Its account
section shows source status separately from provider availability. Choose a sign-in method when
there is more than one, then follow the source's instructions, browser link, code, or input prompts.
Links open on your device. Return to the same provider to follow progress; leaving its page does
not cancel sign-in. **Cancel sign-in** reports the host's outcome, including a save that is too late
to cancel. Disconnect clears the source's saved login; optional revoke also requests remote revocation.

The app retains attempt and submitted-prompt IDs for recovery, never answers or challenge content.
Reconnect observes the same attempt. After a host restart or expired result, check account status
before retrying. An unconfirmed answer is not resent. A timed-out save can still be running:
rejected retries preserve the recovery ID and explain that you must wait and retry explicitly.
Source sign-in does not establish binary, platform, or configuration readiness. A provider available
through its effective configuration does not require the linked source to be signed in.

Use the [CLI authentication commands](/docs/reference/cli#paseo-auth) to exercise your source
without an app UI.

Register an authentication source in a server plugin when several backends need the same login.
A panel backend, usage source, or agent provider consumes credentials with
`server.authentication.acquire()`. Import contracts from `@getpaseo/plugin/server/authentication`
or `@getpaseo/plugin/server`. Remote clients must check
`server_info.features.pluginAuthentication` before using lifecycle operations.

The source owns storage, vendor requests, validation, renewal locks, and remote revocation. Choose
memory, files, a vendor SDK store, or another store appropriate to your plugin. Paseo owns sign-in
attempts, presentation, ownership, cancellation, and transport. Source IDs are unique across the
host and independent of provider and usage source IDs. Each source represents one current login.

Start with the two runnable examples in the repository: `plugin-examples/authentication-source`
creates memory-only synthetic credentials; `plugin-examples/authentication-consumer` acquires them
in a separate server worker and returns a greeting through `authentication.summary`. Its provider
registration demonstrates linkage and reports that it does not run agents. The example URL and
code have no vendor sign-in behavior. Never enter a real credential into the synthetic example.

Register your source from `index.server.ts` and keep its implementation under `server/`:

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createSource } from "./server/source";

export default function contribute(server: PluginServerContext) {
  const registration = server.registerAuthenticationSource(createSource());
  // Call registration.changed() when your own storage watcher detects a login change.
  return () => {};
}
```

The complete source contract is:

```ts
interface CredentialType<T extends JsonValue> {
  id: string;
  schema: ZodType<T>;
}

type AuthProblem =
  | { status: "sign_in_required"; reason: "missing" | "expired" | "rejected" }
  | { status: "error"; message: string }
  | { status: "unavailable"; message: string };

type AuthStatus =
  | {
      status: "connected";
      accountLabel?: string;
      expiresAt?: string;
      via?: "login" | "env_override";
      envKey?: string;
    }
  | AuthProblem;

type CredentialResult<T> = { status: "available"; value: T; expiresAt?: string } | AuthProblem;

type AuthAction =
  | { type: "open_url"; url: string; label: string }
  | { type: "show_code"; code: string; instruction: string }
  | { type: "copy_command"; command: string; label: string };

interface AuthStep {
  message: string;
  actions: readonly AuthAction[];
  expiresAt?: string;
}

interface AuthContext {
  signal: AbortSignal;
}
interface AuthFlowContext extends AuthContext {
  readonly isLocalClient: boolean;
  publish(step: AuthStep): void;
  requestInput(
    step: AuthStep & {
      input: { label: string; secret: boolean };
    },
  ): Promise<string>;
  commit(save: () => Promise<void>): Promise<void>;
}

interface AuthenticationSource<T extends JsonValue = never> {
  id: string;
  label: string;
  icon?: string;
  credential?: CredentialType<T>;
  credentialBindingKey?: string;
  methods: readonly { id: string; label: string }[];
  status(context: AuthContext): Promise<AuthStatus>;
  authenticate(methodId: string, flow: AuthFlowContext): Promise<void>;
  acquire?(context: AuthContext & { forceRefresh: boolean }): Promise<CredentialResult<T>>;
  disconnect(context: AuthContext): Promise<void>;
  revoke?(context: AuthContext): Promise<void>;
}
```

`JsonValue` is JSON-compatible data; `ZodType` comes from `zod`. Methods have unique IDs and at
least one entry. Omit both `credential` and `acquire` for a login-only source whose CLI or runtime
manages its own credential store on disk; supply both together when consumers acquire structured
credentials through `server.authentication.acquire()`. Set optional `credentialBindingKey` when
multiple sources share the same underlying credential store so login, disconnect, revoke, and change
notifications serialize and invalidate sibling sources and linked providers together. Set
`via: "env_override"` with `envKey` when an environment variable overrides local login state so the
UI and CLI report the active override without presenting local sign-in or disconnect controls.
`icon`, when supplied, is a plugin-relative SVG path with the provider icon
restrictions above. Metadata, status, and problem messages are public display data. Use safe
messages, never a raw vendor response, token, login URL, or verification code in those fields.
For deliberate sign-in guidance, throw `AuthenticationError` from
`@getpaseo/plugin/server/authentication` (also exported by `/server`):

```ts
import { AuthenticationError } from "@getpaseo/plugin/server/authentication";
// Inside authenticate(), after checking a vendor response:
throw new AuthenticationError("Team policy forbids API keys. Contact your administrator.");
```

Its nonempty message (at most 1024 characters) becomes the initiating attempt's `error`, even when
an older login stays connected. Write credential-free display text; never wrap a raw vendor
exception in this type. Unclassified thrown errors produce host-owned failure messages.

### Credential formats and acquisition

A credential type ID names a documented format and its intended backend/authority, such as
`example.user-api-key.v1`. Give consumers useful material only: an API key, signed value,
access token, account ID, backend URL, or header record. Keep refresh tokens, vendor login
sessions, OAuth verifiers, and storage locators inside the source. Both workers validate the
credential with their local schema. Type ID and schema mismatches are programming errors.
Schemas and save callbacks are never serialized across workers.

`flow.isLocalClient` is `true` only when the client connected directly to the daemon's loopback
interface without `--no-open` (`isLocalClient: false`); relay, mobile, routed, and non-loopback
connections always see `false`. Keep in mind that SSH port-forwarding or local reverse proxies
arrive over loopback on the daemon host, so treat `isLocalClient` as a UX hint rather than proof
the user's browser runs on the daemon machine. Publish `open_url`, `show_code`, and `copy_command`
actions as appropriate for the client locality and flow. Calls to `server.authentication.acquire()`
against a login-only source return `{ status: "unavailable", message: ... }`.

```ts
import { z } from "zod";

const credential = {
  id: "synthetic.example-key.v1",
  schema: z.object({ key: z.string(), displayName: z.string() }),
};
const result = await server.authentication.acquire({
  sourceId: "synthetic-auth",
  credential,
  forceRefresh: false, // optional, defaults to false
  signal: lifetime.signal, // optional caller cancellation
});
if (result.status === "available") {
  // Use result.value.key for a backend request; return derived view data to the app.
}
const removeListener = server.authentication.onChanged("synthetic-auth", () => {
  // Invalidate your own cached view data. Notification contains no credential.
});
```

`acquire()` must return a usable credential. Renew it when required, or return
`sign_in_required`. `expiresAt` is an ISO UTC timestamp for the useful credential, not a refresh
token. An absent timestamp means unknown lifetime. `status()` must not report a known expired or
rejected credential as connected. The host removes connected status at published expiry and
rechecks status; it acquires on use and does not renew idle accounts indefinitely.

After an actual vendor authentication rejection, call `acquire({ ...request, forceRefresh: true })`
and retry that operation at most once. The source must revalidate or replace the rejected value,
or require sign-in if it cannot renew. Do not force refresh after network errors or HTTP 5xx.
Return a safe `error` and preserve the stored login when the network fails. Sources own
single-flight renewal and storage locking, including coordination with other processes.

Missing or unloaded sources return `unavailable`. Acquisition respects caller cancellation and
source lifetime. Completed sign-in, disconnect, and revoke recheck status automatically. Call the
registration's `changed()` for storage changes outside those operations. Notifications invalidate
linked provider status/catalog and inform server consumers; they do not deliver tokens.

### Present steps and save

`publish()` replaces the current step. Publish an HTTP(S) URL for browser handoff, a `show_code`
action with an instruction explaining whether to enter or compare it, or both. Source code owns
polling, callback parsing, state/PKCE checks, and token exchange. Steps allow at most eight actions;
message, label, URL, code, and instruction lengths are bounded by the protocol. Steps carry no
HTML or executable actions.

Use `requestInput()` for text or secret input. The host assigns a prompt ID and accepts one answer
for that exact prompt. Sequential prompts receive distinct IDs. Replacing a step rejects its
outstanding input waiter; stale and duplicate answers never satisfy another prompt. If automatic
completion races a manual fallback, handle the fallback promise's rejection. Prompt values never
appear in observations or routine host logs. A step's optional expiry is separate from credential
expiry and cannot extend the attempt deadline.

Stage and verify a pending credential without replacing the old login. Then call
`flow.commit(async () => { /* atomically save the staged credential */ })`. The callback executes
inside your source worker after host admission. Cancellation before admission rejects commit
without invoking the callback. During finalization, cancellation returns `too_late`; finish the
atomic save. A failed save produces a failed attempt, and the host rechecks source status.

A public finalization timeout does not establish that a save stopped. While the source call remains
in flight, new sign-in, disconnect, and revoke stay blocked, and cancel returns `too_late`. The
attempt remains failed after a late completion; source status reports the actual stored login.
Wait for the operation to settle or reload the source plugin to retire its worker before retrying.
Source IDs cannot be re-registered while a retiring worker has an outstanding mutation. Forked
workers use the normal shutdown/termination path; in-process built-in workers must settle their
callbacks before shutdown completes. An abort signal never establishes that a write stopped.

A process crash during save has an interrupted/unknown result until status is read again. There
is no exactly-once guarantee across crashes. Cancellation during a vendor mint can still leave an
unused remote credential; local cancellation does not promise remote revocation. Respect the
flow's `signal` in polling and other source work.

### Public lifecycle and ownership

`PaseoApi.authentication` offers these safe lifecycle methods, gated by
`server_info.features.pluginAuthentication`:

| Method                                   | Result and authority                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| `listSources()`                          | `{ sources }`, requires `daemon.read`; metadata/status only                                   |
| `observeSources({ signal? })`            | Owned source subscription, same authority                                                     |
| `start(sourceId, methodId)`              | `{ attempt }`, requires `daemon.manage`                                                       |
| `observeAttempt(attemptId, { signal? })` | Owned attempt subscription, requires `daemon.manage` and matching initiating principal/client |
| `input(attemptId, promptId, value)`      | `{ attempt }`, same attempt authority                                                         |
| `cancel(attemptId)`                      | `{ attempt, outcome }`, same attempt authority                                                |
| `disconnect(sourceId)`                   | Requires `daemon.manage`; clears local login                                                  |
| `revoke(sourceId)`                       | Requires `daemon.manage`; offered only for a source implementing `revoke`                     |

Owned subscriptions expose `ready`, `subscribe({ snapshot, update, error? })`, and `release()`.
They restore a fresh snapshot after reconnect. Source updates use
`authentication.sources.update`; attempt updates use `authentication.attempt.update`.
The corresponding wire operations use `authentication.<operation>.request/response`, with
`list_sources` and `observe_attempt` for observations. There is no public acquisition RPC,
client acquisition method, or MCP credential-export tool.

An attempt snapshot contains `id`, `sourceId`, `methodId`, `state`, and `deadline`, plus its current
`step`, optional `prompt`, or safe `error`. States are `starting`, `waiting`, `finishing`,
`succeeded`, `failed`, `cancelled`, and `expired`. One active attempt exists per source. Repeated
start by its owner returns the same attempt; another owner receives busy. Challenge observation
and answers require the original principal and client ID, so knowing an attempt ID grants no
access. Reconnecting with that identity preserves the attempt; releasing a view does not cancel it.

Attempts last at most ten minutes before finalization; admitted saves get a thirty-second
finalization window. An unresponsive save becomes failed with an instruction to check status,
because the host cannot establish whether storage committed. Terminal results remain for five
minutes; timed-out admitted writes retain their attempt until settlement, then for five minutes.
The host retains at most 100 attempts. Worker unload interrupts pending attempts; daemon
restart discards them and the source rediscovers saved login through status.

Cancel outcomes are `cancelled`, `too_late`, and `terminal`. Repeated cancel of a terminal attempt
returns its retained result. Disconnect/revoke cannot interrupt another owner's active attempt
or an admitted save. Revoke runs remotely before local disconnect; failure retains local state.
Expose safe failure messages from your source and keep local disconnect independently available.

### Provider linkage and trust

Add optional metadata to a provider registration:

```ts
server.registerProvider({
  ...provider,
  authentication: {
    sourceId: "synthetic-auth",
    credentialType: "synthetic.example-key.v1", // Optional for login-only sources.
  },
});
```

Linkage identifies the source for provider configuration and invalidates status/catalog when it changes.
It grants no access: every server plugin already has acquisition. The provider must acquire through
the same interface for status, catalog, and session requests that need credentials. Paseo does
not inject credential values into provider environment variables. Binary/platform/configuration
availability and external credential overrides remain provider-owned. Identify an effective
override separately so source status does not falsely describe it.

Credential acquisition returns a snapshot. Disconnect or revoke cannot erase copies already
handed to consumers, and the host does not stop running agents or requests. Each consumer owns
its request/session lifetime and re-acquires when needed.

Plugins are trusted, unsandboxed code. Private worker IPC carries acquisition, with plugin
identity assigned by the host. Host audit entries contain plugin ID, source ID, time, and outcome,
never credentials, prompt answers, challenge URLs, or codes. A trusted plugin can deliberately
expose credentials through its own files, logs, or RPCs; type IDs and private transport do not
create a sandbox. Keep acquisition in backend code and return only derived data to client surfaces.

## Entry point and cleanup

Each present entry default-exports one contribution function and returns cleanup. Client entries
receive `PluginClientContext`; server entries receive `PluginServerContext`. Client registration methods return idempotent removers, except header buttons and composer pills,
which return `{ update, remove }` handles. The entry cleanup runs before Paseo removes remaining registrations.

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Main } from "./client/main";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "My plugin", Component: Main });
  return () => {};
}
```

Cleanup can be async. Release timers, watchers, sockets, and other resources created by the plugin. Reload, disable, and removal dispose the affected installation. Stopping a server plugin also closes its daemon session and stops its subprocess. Client installations follow [Hosts and lifecycle](#hosts-and-lifecycle), including retention during a temporary disconnect.

### Server entry {#server-entry}

**Unreleased API.** Set `requirements.paseo` to the release that introduces `server.dataDir`,
`server.host`, and async server entries before publishing your plugin.

The server entry can be `async`. Load saved state or open a database there, before you register
handlers:

```ts
// index.server.ts
import { appendFile } from "node:fs/promises";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default async function contribute(server: PluginServerContext) {
  const log = path.join(server.dataDir, "starts.log");
  await appendFile(log, `${new Date().toISOString()} ${server.host.id}\n`);
  return () => {};
}
```

Paseo waits for the returned promise before the plugin is ready. A rejection, or a result that is
not a cleanup function, fails the load. The entry has 30 seconds, and daemon startup waits for it,
so do slow network work in the background.

`server.dataDir` is your plugin's writable directory on this daemon,
`<PASEO_HOME>/plugin-data/<pluginId>`. It exists before the server entry runs. Paseo never deletes
it: it survives reload, disable, update, and removal, so a reinstall under the same plugin ID finds
its data.

`server.host` is `{ id, label }` for the daemon running the plugin. `id` is the same value client
code reads as `host.id`. `label` is the host name that `paseo.hosts.list()` reports. Each app can
rename its saved hosts, so a client's `host.label` may differ.

## Attachments {#attachments}

Call `server.attachments.saveImage({ data, mimeType })`—or `request.attachments?.saveImage(...)`
inside a provider's `connect(request)`—to store raw raster image bytes in Paseo's private
content-addressed attachment store (`<PASEO_HOME>/paseo-attachments/`):

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default async function contribute(server: PluginServerContext) {
  // Pass raw Uint8Array bytes; Paseo hashes, deduplicates, and writes atomically (0600 on POSIX).
  const saved = await server.attachments.saveImage({
    data: pngBytes,
    mimeType: "image/png",
  });
  // saved: { path: string; mimeType: string }
  return () => {};
}
```

- `data`: `Uint8Array` of encoded raster image bytes (non-empty, at most `128 MiB`). Transferred
  as binary bytes over worker IPC without base64 encoding.
- `mimeType`: supported raster MIME type (`image/png`, `image/jpeg`, `image/gif`, `image/webp`,
  `image/bmp`, `image/tiff`, `image/avif`, `image/heic`, `image/heif`, `image/x-icon`).
  `image/svg+xml` and non-raster types reject the promise.
- Returns `{ path, mimeType }` with the canonical host file path and normalized MIME type, ready
  to attach to a `tool_call` item's `images` field (`ToolCallImage`).

## Notifications {#notifications}

**Requires Paseo 0.18.** Call `server.notifications.send()` from a server hook, RPC handler, or background watcher—or `notifications.send()` from an [agent tool](#attach-tools-to-agents) via `AgentToolContext`—to notify the user on their active desktop/web client or via mobile push when away.

```ts
// index.server.ts
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  const unhook = server.addHook("agent.turn.after", async ({ agent, outcome }) => {
    if (outcome.kind !== "failed" || agent.background) return;
    await server.notifications.send({
      title: agent.title ?? "Agent failed",
      body: outcome.error.message,
      key: `agent-failed:${agent.id}`,
      open: { type: "agent", agentId: agent.id },
      data: { agentId: agent.id },
    });
  });
  return () => unhook();
}
```

### Send input and limits

| Field   | Required | Limit / behavior                                                                                                        |
| ------- | -------- | ----------------------------------------------------------------------------------------------------------------------- |
| `title` | Yes      | Non-empty string after trimming; truncated to 160 characters if longer.                                                 |
| `body`  | Yes      | Trimmed string; truncated to 500 characters if longer.                                                                  |
| `key`   | No       | Trimmed string, 1–128 characters. A key already `sent` in the same scope in the last 60 seconds returns `deduplicated`. |
| `open`  | No       | Declarative tap target (IDs up to 256 chars, serialized up to 1,024 UTF-8 bytes) used when no handler handles it.       |
| `data`  | No       | Plain JSON object up to 1,024 UTF-8 bytes when serialized, passed to `client.onNotificationOpen`.                       |

Declarative `open` targets require no client entry:

- `{ type: "agent", agentId: string }` opens and focuses the agent. When the user is already looking at that agent, Paseo [suppresses the notification](#suppressed-notifications).
- `{ type: "workspace", workspaceId: string }` opens the workspace.
- `{ type: "screen", screenId: string, params?: Record<string, string> }` opens your plugin's screen with URL params.

On a host shared by several people, the `open` target also decides who is notified. An `agent` or `workspace` target reaches only the people who can open it. A notification with a `screen` target or no target is not sent to people limited to certain projects, workspaces, or folders.

Deduplication and rate limits apply per scope. A notification with an `agent` target counts against that agent. Every other notification counts against your plugin. Two agents can send the same `key`, and one agent's burst does not limit another. All of your agent-targeted notifications also share a ceiling: a burst of 60, refilling 1 every second.

`server.notifications.send()` resolves to one of:

- `{ status: "sent", notificationId: string }` when accepted by the daemon for delivery. It does not confirm receipt: a user can have it muted, or have no device to receive it.
- `{ status: "suppressed", reason: "focused" }` when the user is already looking at the agent in `open`.
- `{ status: "deduplicated" }` when `key` matched a notification sent in the same scope within the last 60 seconds.
- `{ status: "rate_limited" }` when the scope exceeds its token bucket (burst of 10, refilling 1 every 6 seconds), or an agent-targeted notification exceeds the shared ceiling.

Invalid fields, an empty `title`, or `open`/`data` larger than 1,024 UTF-8 bytes reject the returned promise. Users can mute all plugin notifications or mute individual plugins in **Settings → Notifications**.

### Suppressed notifications {#suppressed-notifications}

Paseo suppresses a notification only when `open.type` is `"agent"` and a desktop or web app meets all of these:

- It is visible and focused on that agent.
- The user was active in it in the last 3 minutes.

The iOS and Android apps do not count. A suppressed notification raises no system notification and sends no push. It counts against the rate limit and does not use up `key`, so the same send is delivered after the user looks away. Paseo does not retry it for you.

### Handle notification taps on the client

Register `client.onNotificationOpen(handler)` in `index.client.tsx` when you need custom tap routing based on `data`:

```tsx
// index.client.tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  const unsub = client.onNotificationOpen(({ event, openScreen, navigation }) => {
    if (typeof event.data?.agentId === "string") {
      navigation.openAgent({ agentId: event.data.agentId, focusHost: true });
    } else {
      openScreen({
        screenId: "alert",
        params: { notificationId: event.notificationId },
      });
    }
  });
  return () => unsub();
}
```

The handler receives `PluginCommandCapabilities` (`paseo`, `rpc`, `openScreen`, `composers`, `openSettings`), `navigation.openAgent`, `navigation.openWorkspace`, and `event: { type: "opened", notificationId, data }`. Registering `onNotificationOpen` takes ownership of all notification taps for that plugin. On cold launch from a notification tap, Paseo waits for the target host's plugin catalog to finish loading before invoking your handler; if the plugin has no registered handler, every registered handler throws, or the catalog cannot load in time, Paseo falls back to the notification's declarative `open` target. See `plugin-examples/notifications`.

## Hooks {#hooks}

Use `server.addHook(name, handler)` in `index.server.ts`. Hooks run while the plugin is enabled, even with no app connected. `addHook` is available from Paseo 0.14; set `requirements.paseo` to the release you build against.

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  const remove = server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    env: { ...request.env, REGION: "eu" },
  }));
  return remove;
}
```

### Naming and timing

Names follow `subject.operation.position`: the subject, the operation, then `before` or `after`. The name identifies a lifecycle position. Whether Paseo waits is a per-hook property shown in the table below. `workspace` covers every workspace; `worktree` covers only git worktrees. `terminal` covers every terminal Paseo starts in a workspace; `command` covers worktree setup and teardown commands.

- Waiting hooks finish before Paseo continues. Throwing, returning invalid data, or exceeding 30 seconds fails the operation with `Plugin <id> <hook> failed: …`. Request-changing hooks receive `{ request }` and may return a complete replacement request or `undefined`.
- [`workspace.archive.before`](#workspacearchivebefore) is one exception. It reports warnings instead of changing a request, and a failure becomes a warning instead of failing the archive.
- [Decision hooks](#decision-hooks) are the other exception. They return a decision, and a failure is ignored unless the plugin is required.
- Notifications receive the event object and return `Promise<void>`. Paseo does not wait; errors are logged against the plugin and the operation continues. `agent.turn.before` is a notification fired when a turn starts.

All handlers must be async. Turn completion includes success, failure, and cancellation; inspect `outcome`. Permission completion includes every resolution of a pending request; inspect `resolution`.

Creating an agent happens once, and `agent.create.before` changes its saved configuration. Opening starts the provider process: the first run, resume after a daemon restart, reading history, importing an outside session, or reload. `agent.open.before` contributes launch-only environment, instructions, tools, MCP servers, and a launch wrap each time. Creating opens the agent; opening an existing agent does not create it; closing ends the running instance. Opening a tab in the app is a separate action.

`worktree.create.after` runs before the workspace is registered. It precedes `workspace.create.after`, and both precede the first agent's `agent.create.before` / `agent.open.before`.

#### Return early from a waiting hook

Start detached work and return when the operation should continue immediately:

```ts
server.addHook("worktree.create.after", async ({ worktree }) => {
  void warmCaches(worktree.path);
});
```

Paseo only sees the returned promise, so detached work gets no error reporting and no cancellation `signal`.

#### Decision hooks {#decision-hooks}

`agent.permission.before`, `agent.message.before`, `access.admit.before`, `access.policy.before`, and `access.invitation.before` return a decision about an operation. Return `undefined` to leave it unchanged. Paseo asks plugins in plugin-ID order, and a `deny` from any plugin wins.

A decision hook **fails open**. When a handler throws, returns an invalid result, or the plugin takes more than 30 seconds, Paseo writes the error to the plugin's logs, ignores every decision that plugin made for the operation, and continues. For a [required plugin](#required-plugins), the failure counts as `deny`, so mark a plugin that enforces a policy as required.

A result with an unknown field, or a `message` longer than 400 characters, is invalid.

### Hook list {#hook-list}

| Hook                             | Waits | Payload                                                                                                                                                                               | Handler may change                                                           |
| -------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `workspace.create.before`        | yes   | `{ request }`                                                                                                                                                                         | Entire create request                                                        |
| `workspace.create.after`         | no    | `{ workspace }`                                                                                                                                                                       |                                                                              |
| `workspace.archive.before`       | yes   | `{ workspace }`                                                                                                                                                                       | Nothing; return `{ warnings }` to block a non-forced archive                 |
| `workspace.archive.after`        | no    | `{ workspace }`                                                                                                                                                                       |                                                                              |
| `worktree.create.before`         | yes   | `{ request }`                                                                                                                                                                         | Creation options and destination                                             |
| `worktree.create.after`          | yes   | `{ worktree }`                                                                                                                                                                        | Files in the worktree; throw to abort creation                               |
| `agent.create.before`            | yes   | `{ request: { config, env?, metadata, workspaceId } }`                                                                                                                                | Saved config except `cwd`; `env`; `metadata`                                 |
| `agent.create.after`             | no    | `{ agent }`                                                                                                                                                                           |                                                                              |
| `agent.open.before`              | yes   | `{ request }`                                                                                                                                                                         | Launch-only `env`, `appendSystemPrompt`, `tools`, `mcpServers`, `wrap`       |
| `agent.close.after`              | no    | `{ agent }`                                                                                                                                                                           |                                                                              |
| `agent.archive.after`            | no    | `{ agent, archivedAt }`                                                                                                                                                               |                                                                              |
| `agent.message.before`           | yes   | `{ request }`                                                                                                                                                                         | Nothing; return a [decision](#agentmessagebefore)                            |
| `agent.turn.before`              | no    | `{ agent, turnId }`                                                                                                                                                                   |                                                                              |
| `agent.turn.after`               | no    | `{ agent, turnId, outcome }`                                                                                                                                                          |                                                                              |
| `agent.permission.before`        | yes   | `{ agent, request }`                                                                                                                                                                  | Nothing; return a [decision](#agentpermissionbefore)                         |
| `agent.permission.after`         | no    | `{ agent, requestId, resolution }`                                                                                                                                                    |                                                                              |
| `terminal.create.before`         | yes   | `{ request }`                                                                                                                                                                         | `env`, `wrap`; throw to refuse                                               |
| `command.run.before`             | yes   | `{ request }`                                                                                                                                                                         | `env`, `wrap`; throw to refuse                                               |
| `access.admit.before`            | yes   | `{ request }`                                                                                                                                                                         | Nothing; return a [decision](#accessadmitbefore) that can narrow the session |
| `access.policy.before`           | yes   | `{ request }`                                                                                                                                                                         | Nothing; return a [decision](#accesspolicybefore)                            |
| `access.invitation.before`       | yes   | `{ request }`                                                                                                                                                                         | Nothing; return a [decision](#accessinvitationbefore)                        |
| `access.admit.after`             | no    | `{ outcome: "admitted", authMethod, sessionId, credentialId, resumed }` or `{ outcome: "rejected", authMethod, reason }`                                                              |                                                                              |
| `access.session.close.after`     | no    | `{ sessionId, reason }`                                                                                                                                                               |                                                                              |
| `access.account.change.after`    | no    | `{ action: "created" \| "updated", accountId, labelChanged, permissionsChanged }`, `{ action: "revoked", accountId }`, or `{ action: "credential_revoked", credentialId, accountId }` |                                                                              |
| `access.invitation.change.after` | no    | `{ action: "created" \| "redeemed" \| "revoked", invitationId, targetAccountId }`                                                                                                     |                                                                              |
| `access.policy.change.after`     | no    | `{ previousMode, mode, previousRelayRequiresAuth, relayRequiresAuth, enrolledCredentialId }`                                                                                          |                                                                              |
| `access.denied.after`            | no    | `{ operation, requirement, reason }`                                                                                                                                                  |                                                                              |

### Shared payloads

```ts
interface PluginHookAgent {
  id: string;
  workspaceId: string | null;
  parentAgentId: string | null;
  provider: string;
  cwd: string;
  title: string | null;
  readonly background: boolean;
  metadata: Record<string, JsonValue>;
}

interface PluginHookWorkspace {
  id: string;
  projectId: string | null;
  cwd: string;
  name: string | null;
  archivedAt: string | null;
  readonly untrusted: boolean;
  metadata: Record<string, JsonValue>;
}

type PluginTurnOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string; code?: string } }
  | { kind: "canceled"; reason: string };
```

| Field        | Shape / meaning                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------- |
| `background` | `true` for a [background agent](#background-agents)                                                 |
| `untrusted`  | `true` when the workspace or worktree comes from an untrusted source, such as a fork change request |
| `turnId`     | Provider-reported `string` or `null`; unique across resumed sessions                                |
| `timeline`   | Deprecated, always `[]`; fetch history with the SDK.                                                |
| `request`    | SDK `AgentPermissionRequest`; `kind` is `tool`, `plan`, `question`, `mode`, or `other`              |
| `resolution` | SDK `AgentPermissionResponse`                                                                       |
| `archivedAt` | Timestamp string                                                                                    |

### Metadata

Agents and workspaces carry a `metadata` record for plugin data. Keys are strings, values are any JSON value, and Paseo stores the record without reading a key. Prefix keys with your plugin id so plugins do not collide. Labels stay strings for filtering and tagging; use metadata for structured data.

Set metadata when you create the agent or workspace, or change it later. `null` removes a key, and any other value replaces the key's whole value:

```ts
const agent = await paseo.agents.create({
  config: { provider: "codex/gpt-5.5" },
  cwd: "/projects/shop",
  metadata: { "linear.issue": { id: "ENG-123" } },
});

agent.metadata; // { "linear.issue": { id: "ENG-123" } }
await agent.setMetadata({ "linear.issue": null });
await paseo.workspaces.ref(workspaceId).setMetadata({ "linear.issue": { id: "ENG-123" } });
```

Metadata survives a daemon restart. Every hook payload carries it: `workspace.create.before` and `agent.create.before` receive the metadata the caller sent, and the `after` hooks and `agent.open.before` receive what is stored. Against a host that predates metadata, these calls throw "Update the host to use metadata."

### Launch wraps {#launch-wraps}

`agent.open.before`, `terminal.create.before`, and `command.run.before` can return `wrap: [executable, ...args]`, a `PluginLaunchWrap`. Paseo then starts the process as `[...wrap, command, ...args]`, for example under a sandbox:

```ts
import type { PluginLaunchWrap } from "@getpaseo/plugin/server";

const sandbox: PluginLaunchWrap = ["/usr/local/bin/sandbox-run", "--profile", "agent"];
```

- The executable must be an absolute path on the daemon host. Paseo runs it without a shell, except Windows `.cmd` and `.bat` launchers, which go through cmd.exe. Each element stays one argument.
- The first hook that returns a wrap selects it. A later hook, in the same plugin or a later one, may omit `wrap` or return the same value. A different value fails the operation.
- A wrap is never saved. Every launch asks the hooks again.
- A host that predates `wrap` rejects the field, so the operation fails instead of running unwrapped.
- To make a wrap plugin fail closed across startup and runtime crashes, mark it as [required](#required-plugins) on its **Plugins** page or with `paseo plugin require <id>`.

Each hook section below lists what its wrap covers.

### workspace.create.before

Receives `{ request }` with `source`, optional `title`, optional `metadata`, and `firstAgentContext`. You may replace the entire explicit create request; a throw, invalid result, or timeout fails creation. Existing workspaces and directory lookup/import are unaffected.

#### Choose workspace isolation

```ts
server.addHook("workspace.create.before", async ({ request }) => {
  if (request.source.kind !== "directory") {
    return request;
  }

  return {
    ...request,
    source: {
      kind: "worktree",
      cwd: request.source.path,
      action: "branch-off",
    },
  };
});
```

**Result:** an explicit directory creation request becomes a worktree request. Existing workspaces
and directory lookup/import operations are unaffected.

### workspace.create.after

Fires after the workspace record is created and its directory is available. Receives `{ workspace }`.

```ts
server.addHook("workspace.create.after", async ({ workspace }) => {
  console.log(workspace);
});
```

### workspace.archive.before {#workspacearchivebefore}

Report what archiving a workspace would destroy or interrupt that Restore cannot bring back, such as a live preview or an unsaved export. Receives `{ workspace }`. Return `{ warnings }` or `undefined`.

```ts
import type { PluginArchiveWarning } from "@getpaseo/plugin/server";

server.addHook("workspace.archive.before", async ({ workspace }, { signal }) => {
  const preview = await findPreview(workspace.cwd, { signal });
  if (!preview) return;
  const warning: PluginArchiveWarning = {
    code: "preview.live",
    message: `Preview ${preview.url} is live and will be shut down.`,
  };
  return { warnings: [warning] };
});
```

Any warning blocks the archive and nothing changes. The user sees each `message` as written, next to your plugin's name, and chooses whether to archive anyway. `code` is your own optional id; Paseo does not read it.

- **When it runs.** Before a non-forced archive from the app, CLI, MCP, schedules, auto-archive, and the SDK, and when a client previews an archive to show warnings first. A preview calls the hook with no archive after it, and so does a blocked archive. `workspace.archive.after` fires only when the archive happens.
- **Change nothing.** The payload is the same for a preview and a real archive, so your handler cannot tell them apart. Clean up in `workspace.archive.after`.
- **Force skips it.** When the user archives anyway (`force: true`), Paseo does not call the hook.
- **Plugins run in parallel.** Each plugin has 30 seconds. Paseo aborts `signal` when the archive is canceled or your time runs out.
- **A failure is a warning.** A throw, an invalid result, or a timeout becomes a `check_failed` warning naming your plugin, so the archive still blocks until the user forces it. A broken plugin can delay an archive but cannot prevent one.

### workspace.archive.after

Fires after archive state is saved. Receives `{ workspace }`; worktree cleanup can still be pending.

```ts
server.addHook("workspace.archive.after", async ({ workspace }) => {
  console.log(workspace);
});
```

### worktree.create.before {#worktreecreatebefore}

Choose the location and creation options for a new worktree. Paseo awaits this hook before `git worktree add`, on creation from the app, CLI, MCP, and agent creation. Receives `{ request }`; return a complete replacement request or `undefined` to keep it. Throwing, invalid returned data, or a 30-second timeout aborts creation with the plugin and hook named in the error.

```ts
import { basename, dirname, join } from "node:path";

server.addHook("worktree.create.before", async ({ request }) => ({
  ...request,
  path: join(
    dirname(request.sourceCheckout),
    `${basename(request.sourceCheckout)}.${request.branch.replaceAll("/", "-")}`,
  ),
}));
```

For source `/home/me/src/paseo` and branch `feature/x`, this creates `/home/me/src/paseo.feature-x`. See the complete [worktree-placement example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/worktree-placement).

| Request field                             | Meaning                                                                                                                                           |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`                                    | `branch-off`, `checkout-branch`, `checkout-change-request`, or `checkout-github-pr`                                                               |
| `branch`                                  | Requested local branch name                                                                                                                       |
| `baseRef`                                 | Starting ref for branch-off; comparison base for change requests; absent for `checkout-branch`. To branch off a ref, return `kind: "branch-off"`. |
| `slug`                                    | Normalized worktree name                                                                                                                          |
| `path`                                    | Absolute destination; initially the default location with any existing-path suffix resolved                                                       |
| `repoRoot`                                | Read-only main repository root                                                                                                                    |
| `sourceCheckout`                          | Read-only source checkout root, including when creation starts from another worktree                                                              |
| `forge`, `changeRequestNumber`, `headRef` | Change-request checkout identity; GitHub legacy checkouts use `githubPrNumber` instead of `forge` and `changeRequestNumber`                       |
| `headRepositoryOwner`, `headRepository`   | Optional source repository facts; `headRepository` is present only on change-request checkouts                                                    |
| `checkoutRefs`                            | Optional fetch sources: `{ remoteName?: string, remoteRef: string }[]`                                                                            |
| `pushRemoteUrl`, `trackOriginHead`        | Optional push destination and tracking policy                                                                                                     |

Once `path` is returned, `slug` only feeds branch-off naming; the CLI looks up worktrees by the basename of their path.

Every field except `repoRoot` and `sourceCheckout` is transformable. Return all required facts for the chosen `kind`. Paseo resolves the Git source plan after this hook, so handlers can change the branch and base before fetching refs, while Git can still choose a unique final branch name afterward.

Paseo resolves symlinked parents and validates the returned path. It must be absolute, must not exist, and must not be the filesystem root, your home directory, the repository root, inside a `.git` directory, or an ancestor of the repository. An existing destination fails creation; Paseo never adds a suffix to a plugin-chosen path. The plugin must leave directory creation to Paseo.

Ordering: `worktree.create.before` → worktree manager `create` (or `git worktree add`) → `worktree.create.after` → workspace registration. To delegate `git worktree add`, removal, and restoration to an external tool such as Worktrunk, register a [worktree manager](#worktree-managers) with `server.registerWorktreeManager()` instead of creating directories inside `worktree.create.before`. Restoring a missing worktree recreates it at its recorded path without running creation hooks, delegating to the owning manager's optional `restore` handler when present.

### worktree.create.after

Paseo waits for this hook after a new git worktree exists and before workspace registration, setup, terminals, or agents. Receives `{ worktree: { path, branch, sourceCheckout, untrusted } }`: the absolute worktree path, branch name, source checkout directory, and whether the worktree comes from an untrusted source such as a fork change request. There is no workspace id yet. Return nothing; write files directly into the worktree. Skip copying secrets or running repository-defined automation when `worktree.untrusted` is `true`. Throwing or exceeding 30 seconds aborts creation and removes the new worktree.

This covers branch-off, branch checkout, and PR checkout creation. Restoring a missing archived worktree uses a separate recovery path and does not fire this hook.

```ts
import { copyFile } from "node:fs/promises";

server.addHook("worktree.create.after", async ({ worktree }) => {
  if (worktree.untrusted) return;
  await copyFile(`${worktree.sourceCheckout}/.env`, `${worktree.path}/.env`);
});
```

### terminal.create.before {#terminalcreatebefore}

Paseo waits for this hook before it starts a terminal in a workspace:

- **New terminal** and terminal profiles in the app, and terminals created through the CLI, SDK, and plugins
- terminals agents open with Paseo tools
- the terminals `paseo.json` scripts, services, and worktree terminals run in

Receives `{ request }`; return a replacement request or `undefined`. Only `env` and `wrap` may change. Throwing refuses the terminal, and whoever asked for it gets `Plugin <id> terminal.create.before failed: …`.

```ts
server.addHook("terminal.create.before", async ({ request }) => {
  if (!sandboxed.has(request.workspaceId)) return;
  return { ...request, wrap: ["/usr/local/bin/sandbox-run", "--profile", "terminal"] };
});
```

| Request field     | Meaning                                                                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceId`     | Read-only; the terminal's workspace                                                                                                                                           |
| `cwd`             | Read-only; where the terminal starts                                                                                                                                          |
| `source`          | Read-only. `agent`: an agent's Paseo tool. `script`: a `paseo.json` script or service. `worktree`: a `paseo.json` worktree terminal. `client`: the app, CLI, SDK, or a plugin |
| `name`            | Read-only; the tab name, or null                                                                                                                                              |
| `input`           | Read-only. For `script` and `worktree`, the command Paseo types into the shell once it starts; otherwise null                                                                 |
| `command`, `args` | Read-only; the program and its arguments. `command` is null for the default shell                                                                                             |
| `env`             | Variables Paseo adds to the terminal's environment                                                                                                                            |
| `wrap`            | Optional [launch wrap](#launch-wraps). Paseo starts `[...wrap, command, ...args]`; with no `command`, it puts the default shell after the wrap                                |

Scripts, services, and worktree terminals start the default shell and then type their command into it, so a wrap on the shell also covers what they run. A wrapped shell starts without Paseo's shell integration, so a wrapped `paseo.json` script does not report when its command finishes. A terminal that survives a daemon restart is adopted, not created again, and doesn't run the hook again. A plugin that creates a terminal from inside this hook runs the hook for that terminal too.

### command.run.before {#commandrunbefore}

Paseo waits for this hook before each `paseo.json` worktree `setup` and `teardown` command, and before each run of the `servicePorts.portScript` from `paseo.json` or the daemon config. Receives `{ request }`; return a replacement request or `undefined`. Only `env` and `wrap` may change. Throwing refuses the command: setup stops and reports the plugin's error, teardown stops and keeps the worktree directory, as a failing command does, and the service does not start.

```ts
const profiles: Record<string, string> = { setup: "setup", teardown: "teardown", port: "port" };

server.addHook("command.run.before", async ({ request }) => {
  // A purpose this plugin doesn't know still runs sandboxed.
  const profile = profiles[request.purpose] ?? "restricted";
  return { ...request, wrap: ["/usr/local/bin/sandbox-run", "--profile", profile] };
});
```

Later Paseo releases can add `purpose` values. Wrap or refuse one your plugin doesn't know: returning `undefined` leaves the command without your wrap.

**`port` is unreleased.** Paseo 0.22.3 and earlier run the port script on the host without this hook. Before you publish a plugin that relies on wrapping it, set [`requirements.paseo`](#requirements) to the release that adds `port`.

| Request field | Meaning                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceId` | Read-only; the workspace, or null when a worktree is archived by path and no workspace record remains                                                                                                               |
| `cwd`         | Read-only; where the command runs                                                                                                                                                                                   |
| `purpose`     | Read-only; `setup`, `teardown`, or `port`. `port` is the `servicePorts.portScript` run                                                                                                                              |
| `command`     | Read-only; the command as configured. Paseo runs setup and teardown with `bash -c` on macOS and Linux, and with PowerShell or `cmd.exe` on Windows, and `portScript` without a shell                                |
| `env`         | Variables Paseo adds to the daemon's environment: `PASEO_SOURCE_CHECKOUT_PATH`, `PASEO_WORKTREE_PATH`, `PASEO_BRANCH_NAME`, and the rest, or the [port script's variables](/docs/worktrees#dynamic-port-allocation) |
| `wrap`        | Optional [launch wrap](#launch-wraps). Paseo starts the shell behind it: `[...wrap, "bash", "-c", command]` on macOS and Linux. A port script starts as `[...wrap, command, ...args]`                               |

Setup starts after the workspace is registered and `workspace.create.after` is emitted, and runs alongside the first agent. When setup runs again, such as from **Run setup** on a worktree whose setup was blocked, each command runs the hook again. Teardown runs when the last workspace on a worktree is archived, before Paseo removes the directory. When a service starts, the port script runs once for each service of the workspace that has no port yet, and again for a stopped service that starts again, before the service's terminal and its `terminal.create.before`.

### agent.create.before

Receives `{ request: { config, env?, metadata, workspaceId } }`. Config and `metadata` changes are saved and remain after the plugin is disabled or removed; `env` applies to the initial launch and is not saved. You cannot change `config.cwd` or `workspaceId`. A throw, invalid result, or timeout fails creation.

`workspaceId` is the workspace the agent is created in, or null. Use it rather than `config.cwd` to find the workspace: several workspaces can share a directory, and an agent can be created in one workspace with a directory inside another.

**`agent.create.before.config`** uses `AgentSessionConfig`:

| Fields                       | Constraint                                                                 |
| ---------------------------- | -------------------------------------------------------------------------- |
| `provider`, `model`          | Separate fields; changing provider may require changing model/mode/options |
| `modeId`, `thinkingOptionId` | Provider-specific selections                                               |
| `title`, `systemPrompt`      | Agent configuration                                                        |
| `providerOptions`            | Provider options, including speed and auto-accept selections               |
| `mcpServers`, `toolPolicy`   | MCP configuration and [tool policy](/docs/reference/sdk#tool-policy)       |
| `cwd`                        | Cannot change                                                              |

#### Change saved configuration

Add this callback inside `contribute(server)` to set the saved options for new Codex agents:

```ts
server.addHook("agent.create.before", async ({ request }) => {
  if (request.config.provider !== "codex") {
    return request;
  }

  return {
    ...request,
    config: {
      ...request.config,
      providerOptions: {
        ...request.config.providerOptions,
        sandbox_mode: "workspace-write",
        approval_policy: "on-request",
      },
    },
  };
});
```

| Input                                       | Result                  |
| ------------------------------------------- | ----------------------- |
| `providerOptions.sandbox_mode: "read-only"` | `"workspace-write"`     |
| `providerOptions.web_search: "disabled"`    | Preserved by the spread |

The selected provider validates `providerOptions`. Explicit Codex sandbox and approval options
override its mode presets.

### agent.create.after

Ordinary creation finishes. Receives `{ agent }`; import and resume do not fire it.

```ts
server.addHook("agent.create.after", async ({ agent }) => {
  console.log(agent);
});
```

### agent.open.before

Receives `{ request }`; only `env`, `appendSystemPrompt`, `tools`, `mcpServers`, and `wrap` may change, for this launch. All other fields are read-only. A throw, invalid result, or timeout fails the open.

Do not await a write to the agent being opened: `setMetadata`, `setLabels`, or an option, model, thinking or mode change. The write waits for the open to finish, the open waits for your hook, so the hook times out and the open fails. Start the write without awaiting it; it runs right after the open:

```ts
server.addHook("agent.open.before", async ({ request }, { paseo }) => {
  void paseo.agents
    .ref(request.agentId)
    .setMetadata({ "my.plugin": { openedBy: "hook" } })
    .catch((error) => console.error(error));
});
```

**`agent.open.before` request example:**

```json
{
  "agentId": "agent-123",
  "workspaceId": "workspace-456",
  "provider": "codex",
  "cwd": "/projects/shop",
  "title": "Workspace notes",
  "background": false,
  "labels": { "notes/enabled": "true" },
  "metadata": { "linear.issue": { "id": "ENG-123" } },
  "capabilities": {
    "tools": true,
    "disabledTools": [],
    "appendSystemPrompt": true,
    "mcpServers": true
  },
  "tools": [],
  "mcpServers": {},
  "reason": "resume",
  "purpose": "interactive",
  "env": { "COMPANY_ENV": "development" }
}
```

| Field          | Values                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceId`  | String or `null`                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `title`        | Read-only string or `null`; creation title on create, stored title on resume.                                                                                                                                                                                                                                                                                                                                                                         |
| `background`   | Read-only `true` for a [background agent](#background-agents). Fixed at creation.                                                                                                                                                                                                                                                                                                                                                                     |
| `labels`       | Read-only string map; creation labels on create, stored labels on resume.                                                                                                                                                                                                                                                                                                                                                                             |
| `metadata`     | Read-only JSON map; the [metadata](#metadata) stored on the agent.                                                                                                                                                                                                                                                                                                                                                                                    |
| `capabilities` | Read-only `PluginSessionOpenCapabilities` (`tools`, `disabledTools`, `appendSystemPrompt`, `mcpServers`). Omitted returns keep it unchanged. `tools`, `appendSystemPrompt`, and `mcpServers` are `false` for `purpose: "history"`; on ACP providers, HTTP MCP support is finalized after the agent connects; on plugin providers, `appendSystemPrompt` indicates that Paseo delivers `config.systemPrompt` rather than whether the plugin applies it. |
| `tools`        | Editable `AgentToolDefinition[]`, local to this plugin. See [Attach tools to agents](#attach-tools-to-agents).                                                                                                                                                                                                                                                                                                                                        |
| `mcpServers`   | Editable launch-only server map, local to this plugin. See [Inject MCP servers](#inject-mcp-servers).                                                                                                                                                                                                                                                                                                                                                 |
| `reason`       | `create`, `resume`, `refresh`, `import`                                                                                                                                                                                                                                                                                                                                                                                                               |
| `purpose`      | `interactive`, `history`                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `env`          | Launch override map; excludes the daemon's inherited environment. Replace the map to add, replace, or remove overrides.                                                                                                                                                                                                                                                                                                                               |
| `wrap`         | Optional [launch wrap](#launch-wraps) to start the harness behind. See [Run the harness behind a launch wrap](#run-the-harness-behind-a-launch-wrap).                                                                                                                                                                                                                                                                                                 |

#### Run the harness behind a launch wrap

Return a [launch wrap](#launch-wraps) to start the provider's harness as `[...wrap, command, ...args]`:

```ts
server.addHook("agent.open.before", async ({ request }) => ({
  ...request,
  wrap: ["/usr/local/bin/sandbox-run", "--profile", "agent"],
}));
```

- A provider applies a wrap when its provider snapshot entry has `launchWrap: true`. Every built-in provider and every custom ACP provider does. A plugin provider does when it declares support, as Muse Code and the ACP plugin providers such as Antigravity do. Read the field with `paseo.providers.snapshot()` in `agent.create.before` and choose a provider there. A wrap for any other provider fails the open; it is never dropped.
- History opens keep the wrap.
- A wrapped OpenCode session gets its own OpenCode server, which starts behind the wrap. An OpenCode provider configured to use an existing server cannot start one, so a wrapped open fails.
- The harness does not always start in the agent's directory. Codex starts it in the daemon's directory, and OpenCode starts its server in the `opencode-home` directory under the Paseo home. Both send the session directory over their protocol. If your launcher needs the directory, put `request.cwd` in the wrap's arguments.
- Keep the system temp directory visible inside the wrap. Paseo writes the Pi extension there before it starts Pi, and Claude Code writes its tool output there. A launcher that hides it behind an empty private directory breaks those sessions.
- The wrap covers the processes that Paseo starts for the session: the harness, the stdio MCP servers that Paseo hosts for the agent, and the terminals that an ACP agent asks Paseo to run. Paseo's host terminal tools, provider availability and catalog probes, and draft discovery run outside it.

#### Append instructions on every session opening

```ts
server.addHook("agent.open.before", async ({ request }) => ({
  ...request,
  appendSystemPrompt: [...(request.appendSystemPrompt ?? []), "Follow the team engineering guide."],
}));
```

Instructions follow the saved agent prompt and daemon instructions, in plugin order. They are not saved in the agent configuration and are ignored for history opens. Reload the plugin after changing its data to apply new instructions on the next reopen. Running turns continue; removing an instruction does not remove conversation history. Internal agents also receive these instructions. The ACP adapter does not send system instructions to its providers. Plugin providers receive the composed prompt, but must apply it themselves.

Codex instruction updates require Codex 0.121.0 or newer with a recognizable version reported by the app server. Source builds reporting `0.0.0` must use a versioned build. Paseo adds a current instruction snapshot to existing threads; earlier snapshots remain in the conversation. A crash during an update or rewinding a thread can repeat a snapshot.

#### Inject environment variables on every session opening

```ts
server.addHook("agent.open.before", async ({ request }) => {
  return {
    ...request,
    env: {
      ...request.env,
      COMPANY_ENV: "development",
    },
  };
});
```

Session-open overrides are re-derived on every open. `agent.create.before.env` applies only to the
initial launch and is not saved in the agent's configuration.

#### Inject MCP servers

Use `agent.create.before.config.mcpServers` when the server should become part of the agent's saved
configuration. For a plugin-owned server, add this callback inside `contribute(server)`, replacing
the placeholder URL with your MCP endpoint:

```ts
server.addHook("agent.open.before", async ({ request }) => {
  if (request.provider !== "codex" || request.background) return;

  return {
    ...request,
    mcpServers: {
      ...request.mcpServers,
      company: { type: "http", url: "https://tools.example.com/mcp" },
    },
  };
});
```

`request.mcpServers` uses the same server configurations as `AgentSessionConfig.mcpServers`.
The map starts empty for each plugin and accumulates across that plugin's own callbacks. It never
contains the agent's saved servers or another plugin's servers. Replace the map to add, replace,
or remove this plugin's entries; returning `undefined` preserves it. Paseo merges the plugins'
final maps in plugin-ID order.

A name colliding with a saved server, Paseo's internal `paseo` server, or another plugin's server
fails the session open and names the server and both sources. A provider without MCP support fails
with `does not support MCP servers`, naming the plugin. Opens with `purpose: "history"` ignore
these servers. Install, disable, and reload changes reach existing agents through the
[session reopen behavior](#attach-tools-to-agents).

#### Attach tools to agents

Define a tool in `index.server.ts` and attach it in `server.addHook("agent.open.before", async handler)`.
This example gives `append_workspace_note` only to agents with the label `notes/enabled: "true"`:

```ts
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";

const appendWorkspaceNote = defineAgentTool({
  name: "append_workspace_note",
  description: "Append a note to AGENT_NOTES.md in this agent's working directory.",
  input: z.object({ note: z.string().min(1).describe("Note to append") }),
  async execute({ note }, { agent, signal }) {
    const notePath = path.join(agent.cwd, "AGENT_NOTES.md");
    await writeFile(notePath, `${note}\n`, { encoding: "utf8", flag: "a", signal });
    return {
      text: `Saved note to ${notePath}`,
      structuredContent: { path: notePath },
    };
  },
});

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.labels["notes/enabled"] !== "true") return;
    return { ...request, tools: [...request.tools, appendWorkspaceNote] };
  });
  return () => {};
}
```

Set the label when creating an agent with the SDK:

```ts
const agent = await paseo.agents.create({
  config: { provider: "codex/gpt-5.4" },
  cwd: "/projects/shop",
  labels: { "notes/enabled": "true" },
});
```

Select agents using any of the session-open request fields:

| Select by        | Condition in the callback                    |
| ---------------- | -------------------------------------------- |
| Label            | `request.labels["notes/enabled"] === "true"` |
| Provider         | `request.provider === "codex"`               |
| Workspace        | `request.workspaceId === "workspace-456"`    |
| Individual agent | `request.agentId === chosenAgentId`          |
| Background agent | `request.background`                         |

`request.tools` starts empty for each plugin. Each callback sees the tools returned by earlier
callbacks in that plugin; replace the array to add or remove tools. Returning `undefined` preserves
the request. Tools are ignored for `purpose: "history"`.

Import `defineAgentTool`, `AgentToolDefinition`, `AgentToolContext`, and `AgentToolResult` from
`@getpaseo/plugin/server`. The helper infers the validated input from your Zod schema:

```ts
declare function defineAgentTool<Input extends z.ZodType>(tool: {
  name: string;
  title?: string;
  description: string;
  input: Input;
  execute(
    input: z.output<Input>,
    context: AgentToolContext,
  ): AgentToolResult | Promise<AgentToolResult>;
}): AgentToolDefinition;

interface AgentToolResult {
  text?: string;
  structuredContent?: unknown;
  isError?: boolean;
}
```

| Execution context | Value                                                                                               |
| ----------------- | --------------------------------------------------------------------------------------------------- |
| `agent`           | Calling agent as a `PluginHookAgent`, including `id`, `workspaceId`, `provider`, `cwd`, and `title` |
| `paseo`           | SDK connected to this daemon                                                                        |
| `notifications`   | `PluginNotifications` handle (`notifications.send(...)`) for sending user notifications             |
| `signal`          | Abort signal for this tool call; pass it to file operations or external requests                    |

`execute` runs in the plugin process. Closures and the original Zod schema stay there; only tool
metadata and call inputs/results cross the process boundary. Paseo validates input before calling
`execute`. Invalid input returns schema issues to the agent. A thrown error becomes
`{ isError: true, text: message }` and the plugin keeps running. Canceling the call or closing its
transport aborts `signal` and discards the result. Tool calls have a 10 minute ceiling, separate
from the 30 second hook timeout. Closing or reopening an agent session drops its old definitions.

Return model-visible text in `text`. `structuredContent` must be JSON-serializable; when `text` is
omitted, Paseo formats that value as text for the model. Set `isError: true` to report a tool error.

Paseo delivers attached tools through its agent tool transport, using MCP or native registration
as the provider supports. The same definition and callback work with either. Attached tools obey
the [same gates as Paseo tools](/docs/mcp#limit-paseo-tools-by-provider). Only that agent sees them.

Names must match `/^[a-z][a-z0-9_]*$/` and be at most 64 characters. A name colliding with a Paseo
tool or another plugin's tool on the same agent fails the session open and names both owners.
A duplicate name within one plugin also fails the session open. Agents the callback does not
target are unaffected.

| Change                                                        | When the agent receives it                                                                                                                                                                                 |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start, stop, or reload a plugin declaring `agent.open.before` | Before the session's next agent tool call or prompt, as described below.                                                                                                                                   |
| Change which agents the callback targets                      | Run `paseo plugin reload agent-tools` after editing this example, then send the agent a prompt when it is idle.                                                                                            |
| Apply immediately                                             | Call `await paseo.agents.ref(id).reload({ requestId: "reload-notes" })`. `requestId` is optional. This reopens the provider session, reruns hooks with `reason: "refresh"`, and interrupts a running turn. |
| Read the current snapshot                                     | Call `await paseo.agents.ref(id).refresh()`. This reads state without reopening the session.                                                                                                               |

When a plugin declaring `agent.open.before` starts, stops, or reloads, Paseo reruns that plugin's
callback for each open session, before the session's next agent tool call or prompt. The callback
gets the request it saw at the session's last open, with `reason: "refresh"` and the agent's current
title, workspace, labels, and metadata. A later plugin in the chain also reruns when the env or
instructions it receives change. Other callbacks do not run.

A reload counts as one change. A tool call or prompt during the reload waits for the plugin to
start, so the session does not lose the plugin's tools in between. If the plugin fails to start,
the session continues as if the plugin stopped.

- The tools the callback returns replace its old tools at once, also during a running turn. The new
  plugin instance answers the calls.
- If the env, instructions, MCP servers, tool definitions, or the plugin that provides a tool
  differ from what the session launched with, the session reopens before its next idle prompt. A running turn continues without interruption.
  Provider subagents, background shells, and monitors that outlive the turn also finish first: the
  session reopens at the first idle prompt after they end. An agent that keeps a background process
  running, such as a dev server, stays on its old launch until that process ends or you apply the
  change immediately. If the provider cannot confirm that its runtime is safe to stop, the session
  stays open for the prompt.
  A callback whose result depends on `reason` always differs from a `create` open. Reverting the
  change before that prompt cancels the reopen.
- If nothing differs, the session keeps running with its background work and subagents. A plugin
  that does not target the agent leaves it as it is.
- If the callback throws or times out, its tools stay off, and the session reopens before its next
  idle prompt. Paseo does not rerun it for the same plugin instance.
- If a returned tool collides with a Paseo tool or another plugin's tool, that plugin's tools stay
  off, and the session reopens before its next idle prompt.
- If two plugins return the same MCP server name, both plugins keep their agent tools, but the reopen
  before the next idle prompt fails with the collision error.

Agents that receive Paseo tools natively (OpenCode with the bridge, OMP) keep the tool list they
launched with until the reopen. Their calls to a listed tool reach the new instance of the plugin
that attached it, and fail if that plugin no longer attaches it.

If an automatic reopen fails, the triggering prompt fails with that error. The session keeps
running with the tools it had, and each later idle prompt tries the reopen again. See the
[complete agent-tools example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/agent-tools).

### agent.close.after

A live agent runtime closes. Receives `{ agent }`.

```ts
server.addHook("agent.close.after", async ({ agent }) => {
  console.log(agent);
});
```

### agent.archive.after

Archive state is saved. Receives `{ agent, archivedAt }`; runtime cleanup can still be pending.

```ts
server.addHook("agent.archive.after", async ({ agent, archivedAt }) => {
  console.log(agent, archivedAt);
});
```

### agent.message.before {#agentmessagebefore}

Refuse a prompt before Paseo sends or queues it. Receives `{ request }`:

```ts
interface PluginAgentMessageBeforeRequest {
  readonly agent: {
    readonly id: string;
    readonly workspaceId: string | null;
    readonly provider: string;
    readonly cwd: string;
    readonly title: string | null;
  };
  readonly text: string;
  readonly source: "user" | "agent" | "queue";
  readonly activeTurnBehavior?: string;
  readonly messageId?: string;
}
```

`source` is `"agent"` for a prompt sent on behalf of an agent, `"queue"` for a person's prompt sent with the `queue` active-turn behavior, whether or not a turn is running, and `"user"` otherwise. `text` excludes images and attachments. For a new agent's initial prompt, the hook runs before the agent exists.

Return a `PluginAccessPolicyDecision`: `{ type: "allow" }`, `{ type: "deny", message? }`, or `undefined`. A `deny` refuses the prompt, and the sender gets your `message`, or `Message blocked by policy`. Senders cannot rely on a `policy_denied` code: a refused send to an existing agent returns only the message. Failures follow the [decision hook](#decision-hooks) rule.

```ts
server.addHook("agent.message.before", async ({ request }) => {
  if (request.text.includes("PRIVATE KEY")) {
    return { type: "deny", message: "Remove the private key from the prompt." };
  }
});
```

The hook covers prompts sent through the daemon API, which the app, CLI, and SDK use. It does **not** run for prompts that agents send to agents on the same host with Paseo's tools, for scheduled runs, or for voice input.

### agent.turn.before

A live turn starts. Receives `{ agent, turnId }`. History replay does not fire it.

```ts
server.addHook("agent.turn.before", async ({ agent, turnId }) => {
  console.log(agent, turnId);
});
```

### agent.turn.after

A live turn completes, fails, or is canceled. Receives `{ agent, turnId, outcome }`. `outcome.kind` is `completed`, `failed`, or `canceled`. The payload carries no history. The example below reads the latest output with `refetch({ direction: "tail", limit: 1, wholeTurns: true })`. Each timeline page is bounded (up to 200 rows and 512 KiB), so a large turn can span multiple pages; if you need the entire turn, walk `agent.timeline.pages({ wholeTurns: true })` or follow `startCursor` with `before` requests until you reach its start or exhaust the history. Keep the entries whose `turnId` equals `event.turnId`, because a turn that starts before your read, such as a follow-up another plugin sent, replaces this one as the latest. The filtered list is empty in that case, and when `event.turnId` is `null`. Plugins built against an older SDK that read `event.timeline` get an empty array.

#### Send a follow-up when a turn ends

Copy [server/inspect.ts](https://github.com/getpaseo/paseo/blob/main/plugin-examples/lifecycle-actions/server/inspect.ts)
into your plugin. The helper imports types from `@getpaseo/protocol/agent-types`; add
`@getpaseo/protocol` at the version matching your daemon to your development dependencies
and install them before loading the plugin. `latestOutputText` joins text chunks after the latest user message.

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { latestOutputText } from "./server/inspect";

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.turn.after", async (event, context) => {
    if (event.outcome.kind === "canceled") {
      return;
    }

    const agent = context.paseo.agents.ref(event.agent.id);
    const page = await agent.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const turn = page.entries.filter((entry) => entry.turnId === event.turnId);
    const text = latestOutputText(turn.map(({ item }) => item));
    if (/out of credits/i.test(text)) {
      await agent.send("Try again.");
    }
  });

  return () => {};
}
```

```text
Turn ends: "out of credits"
  → plugin sends "Try again."
  → a new turn starts
```

This sends a new message with the existing SDK. Persistent matches keep sending follow-ups;
add limits or delays in your plugin when needed. Attachments and tool effects are not replayed.

### agent.permission.before {#agentpermissionbefore}

An agent asks for permission or asks a question. Paseo waits for this hook before it shows the request to users. Receives `{ agent, request }`; `request` is an `AgentPermissionRequest`. Return a `PluginAgentPermissionDecision`:

The agent's [tool policy](/docs/reference/sdk#tool-policy) answers first. A request it approves or denies never reaches this hook, so even a required plugin cannot block a preapproved tool.

```ts
type PluginAgentPermissionDecision =
  | { readonly type: "passthrough" }
  | { readonly type: "allow" }
  | { readonly type: "deny"; readonly message?: string }
  | void;
```

| Decision                     | Result                                               |
| ---------------------------- | ---------------------------------------------------- |
| `allow`                      | Paseo approves the request without showing it        |
| `deny`                       | Paseo declines it with `message`, without showing it |
| `passthrough` or `undefined` | The request stays pending for users                  |

When handlers disagree, `deny` beats `allow`, and `allow` beats `passthrough` and `undefined`. Failures follow the [decision hook](#decision-hooks) rule. If the provider rejects the answer, the request stays pending for users.

While a plugin registers this hook, parents of the agent are told about a pending request only after a short grace period (about 20 seconds). A plugin that returns `passthrough` and answers within that time avoids a stale notice to the parent.

#### Answer a permission request

Using `shellCommand` from the same [helper file](https://github.com/getpaseo/paseo/blob/main/plugin-examples/lifecycle-actions/server/inspect.ts):

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { shellCommand } from "./server/inspect";

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.permission.before", async ({ request }) => {
    const command = shellCommand(request);
    if (command === null) {
      return;
    }

    if (/\brm\s+-rf\b/.test(command)) {
      return { type: "deny", message: "Recursive deletion is blocked." };
    }

    if (command.trim() === "git status") {
      return { type: "allow" };
    }
  });

  return () => {};
}
```

| Request                  | Result                    |
| ------------------------ | ------------------------- |
| `rm -rf build`           | Declined                  |
| `git status`             | Approved                  |
| Other command or request | Left pending for the user |

The regex is an example policy, not a shell parser. Permission requests can also be questions,
plans, and mode changes; requesting permission does not end the turn.

To answer later, for example after an external approval, return `passthrough` and call `context.paseo.agents.ref(agent.id).respondToPermission(...)` after the hook has returned. Do not call it inside the hook: the request is not pending until the hook returns, so users can still be notified about a request you already answered.

### agent.permission.after

A pending request is answered or cleared. Receives `{ agent, requestId, resolution }`; `resolution` is an `AgentPermissionResponse`. It does not fire for a request that `agent.permission.before` answered by returning `allow` or `deny`.

```ts
server.addHook("agent.permission.after", async ({ agent, requestId, resolution }) => {
  console.log(agent, requestId, resolution);
});
```

### access.admit.before {#accessadmitbefore}

Runs after a client authenticates and before it gets access, including on reconnects and HTTP requests. It does not run for connections over the daemon's local socket that only the owner can open, or for plugins' own SDK sessions.

Receives `{ request }` with `authMethod`, `transport`, `sessionId?`, `credentialId`, `resumed`, `permissions`, `scope?`, `expiresAt?`, and `sessionMetadata?`. Return a `PluginAccessAdmitDecision`:

| Decision                                                                | Result                                      |
| ----------------------------------------------------------------------- | ------------------------------------------- |
| `{ type: "allow", permissions?, scope?, expiresAt?, sessionMetadata? }` | Admits the client, with these limits        |
| `{ type: "deny", reason?, message?, action? }`                          | Refuses the client; later hooks are skipped |
| `undefined`                                                             | Unchanged                                   |

- Plugins run one at a time in plugin-ID order, and each sees the request as earlier plugins narrowed it.
- `permissions` and `scope` can only narrow the session's access.
- The earliest `expiresAt`, an ISO 8601 timestamp, wins.
- `sessionMetadata` is shallow-merged.
- `action` is `{ type: "open_url", url, label? }`. Paseo drops it unless the URL is `http:` or `https:`.
- `reason` is at most 64 characters.

Failures follow the [decision hook](#decision-hooks) rule.

### access.policy.before {#accesspolicybefore}

Runs before the daemon applies a client's change to the access policy or the daemon password. Receives `{ request }`:

- `{ kind: "policy", previousMode, mode, previousRelayRequiresAuth, relayRequiresAuth }`
- `{ kind: "password", action: "set" | "clear" }`

Return a `PluginAccessPolicyDecision`: `{ type: "allow" }`, `{ type: "deny", message? }`, or `undefined`. A `deny` blocks the change. Failures follow the [decision hook](#decision-hooks) rule.

### access.invitation.before {#accessinvitationbefore}

Runs before the daemon creates or redeems an access invitation. Receives `{ request }`:

- `{ kind: "create", targetKind, targetAccountId?, targetLabel?, targetPermissions?, expiresInMs? }`
- `{ kind: "redeem", targetKind, targetAccountId }`

`targetKind` is `"existing_account"` or `"new_account"`. Return a `PluginAccessPolicyDecision`, as above. A `deny` blocks the operation, and a refused redemption leaves the invitation unused. Failures follow the [decision hook](#decision-hooks) rule.

### Background agents

Agent hooks exclude the daemon's private disposable helpers. Background agents and the agents in background workspaces use the same hooks.

A [background agent](/docs/sdk/agents-and-workspaces#run-a-helper-as-a-background-agent) is a helper hidden from tabs, lists and attention. Every hook's `agent.background` and the `agent.open.before` request's `background` are `true` for one, so you can skip it without a lookup:

```ts
server.addHook("agent.turn.after", async ({ agent }) => {
  if (agent.background) return; // A helper reports to the agent that created it.
  await notifyTeam(agent);
});
```

`background` is fixed when the agent is created and a hook cannot change it. An agent created in a background workspace without `background: true` reads `false`. Hosts older than 0.16.0 omit the field, so it reads as `undefined`.

### Ordering and returned values

```text
Creation request
  → agent.create.before hooks (plugin-ID order; registration order within each plugin)
  → resolve defaults and validate provider configuration
  → derive launch configuration with Paseo runtime tools and daemon prompt
  → agent.open.before hooks (same ordering; env and plugin-local tools and MCP servers)
  → set PASEO_AGENT_ID, PASEO_AGENT_CWD, and PASEO_WORKSPACE_ID when the agent has a workspace
  → open provider session and save agent configuration
```

| Callback returns                                        | Next callback receives                              |
| ------------------------------------------------------- | --------------------------------------------------- |
| `{ ...request, env: { ...request.env, REGION: "eu" } }` | Prior request with `REGION` added/replaced          |
| `{ ...request, env: { REGION: "eu" } }`                 | Prior request with the entire override map replaced |
| `undefined`                                             | Unchanged request                                   |
| Throws or returns invalid data                          | Operation fails; later callbacks do not run         |

There is no automatic deep merge. `env` accumulates across plugins; `tools` and `mcpServers`
accumulate only across callbacks within the same plugin. Returning a replacement map or array
replaces that scope's prior value.

### Context and cleanup

| Contract                           | Behavior                                                                                                                                       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `context.paseo`                    | Existing SDK connected to this daemon                                                                                                          |
| `context.signal`                   | Aborted on invocation timeout or plugin stop; pass to external requests                                                                        |
| Input data                         | Detached snapshot; change state through returned requests or SDK commands                                                                      |
| Registration result                | Idempotent remover, e.g. `const remove = server.addHook(...); remove();`                                                                       |
| Reload, disable, removal, shutdown | Remaining registrations removed                                                                                                                |
| Unknown hook name                  | Registration fails                                                                                                                             |
| Hook timeout                       | 30 seconds; aborts the signal. A notification handler logs an error; [Naming and timing](#naming-and-timing) says what each waiting hook does. |
| Event-handler error                | Logged against plugin; original operation continues                                                                                            |
| Event delivery                     | Live, best effort; no replay, persistence, or automatic retry                                                                                  |
| Event concurrency                  | Different events may overlap; callback completion order is not guaranteed                                                                      |

### Complete examples

| Plugin                                                                                                 | Includes                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [lifecycle-logger](https://github.com/getpaseo/paseo/tree/main/plugin-examples/lifecycle-logger)       | Agent, workspace, worktree, terminal, and command hooks; JSON logs with environment values redacted                                                          |
| [lifecycle-actions](https://github.com/getpaseo/paseo/tree/main/plugin-examples/lifecycle-actions)     | Follow-ups, permissions (answered inside the hook; [return a decision](#agentpermissionbefore) instead), environment, provider switching, worktree selection |
| [agent-configuration](https://github.com/getpaseo/paseo/tree/main/plugin-examples/agent-configuration) | MCP injection and Codex sandbox/approval options                                                                                                             |
| [agent-tools](https://github.com/getpaseo/paseo/tree/main/plugin-examples/agent-tools)                 | Label-targeted tools and file operations in the plugin process                                                                                               |
| [worktrunk](https://github.com/getpaseo/paseo/tree/main/plugin-examples/worktrunk)                     | Worktree manager (`create`, `remove`, `restore`) and agent activity markers                                                                                  |

Read logger output with `paseo plugin logs lifecycle-logger` or the host's `daemon.log`.

### Renamed hooks

The old registration methods are deprecated for removal after 2027-04-30. Existing plugins keep their behavior. Mixed old and new registrations within a plugin run in registration order. `addHook` accepts only the new names.

| Old registration                                   | New registration                                          |
| -------------------------------------------------- | --------------------------------------------------------- |
| `server.before("workspace.create", handler)`       | `server.addHook("workspace.create.before", asyncHandler)` |
| `server.on("workspace.created", handler)`          | `server.addHook("workspace.create.after", asyncHandler)`  |
| `server.on("workspace.archived", handler)`         | `server.addHook("workspace.archive.after", asyncHandler)` |
| `server.before("agent.create", handler)`           | `server.addHook("agent.create.before", asyncHandler)`     |
| `server.on("agent.created", handler)`              | `server.addHook("agent.create.after", asyncHandler)`      |
| `server.before("agent.session_open", handler)`     | `server.addHook("agent.open.before", asyncHandler)`       |
| `server.on("agent.closed", handler)`               | `server.addHook("agent.close.after", asyncHandler)`       |
| `server.on("agent.archived", handler)`             | `server.addHook("agent.archive.after", asyncHandler)`     |
| `server.on("agent.turn_started", handler)`         | `server.addHook("agent.turn.before", asyncHandler)`       |
| `server.on("agent.turn_ended", handler)`           | `server.addHook("agent.turn.after", asyncHandler)`        |
| `server.on("agent.permission_requested", handler)` | `server.addHook("agent.permission.before", asyncHandler)` |
| `server.on("agent.permission_resolved", handler)`  | `server.addHook("agent.permission.after", asyncHandler)`  |

## Sidebar views

`addSidebarView({ id, title, description?, Component })` registers an optional replacement for the
sidebar content region. It returns cleanup. The user selects one view in Settings > Sidebar;
registration does not activate it. See [Build a sidebar view](/docs/plugins/sidebar-views) for the props,
ref-based queries and actions, device state and theme tokens.

`client.sidebarView` (`PluginSidebarViewController`) lets a plugin inspect and switch among its
own registered sidebar views plus `"default"`:

- `isActive(viewId)` returns `true` when that view (or `"default"`) is currently active; views
  not owned by this plugin installation always return `false`.
- `select(viewId)` switches to one of this plugin's registered `viewId`s (or `"default"`). Calling
  it with an unowned view ID rejects without changing the active view.
- `selectDefault()` restores `"default"`.
- `toggle(viewId)` activates `viewId` when inactive, or switches back to `"default"` when active.
- `subscribe(listener)` notifies when the active sidebar view selection changes and returns a
  cleanup function; Paseo also releases active subscriptions when the plugin stops.

```ts
const stop = client.addSidebarView({
  id: "agents",
  title: "Agents",
  Component: AgentsView,
});

const unsub = client.sidebarView.subscribe(() => {
  if (client.sidebarView.isActive("agents")) {
    // React to activation.
  }
});

await client.sidebarView.toggle("agents");
```

## Screens and sidebar items

A screen is a full page of plugin UI. A sidebar item is a component Paseo renders in the sidebar
header or footer; it decides what a press does. Register the screen, then an item that opens it:

`client/main.tsx`:

```tsx
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text, View } from "react-native";

export function Main({ theme, host, layout }: PluginScreenProps) {
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: layout.compact ? 16 : 24,
        backgroundColor: theme.colors.surface0,
      },
      title: { color: theme.colors.foreground },
      detail: { color: theme.colors.foregroundMuted },
    }),
    [theme, layout.compact],
  );
  return (
    <View style={styles.screen}>
      <Text style={styles.title}>{host.label}</Text>
      <Text style={styles.detail}>{layout.platform}</Text>
    </View>
  );
}
```

`index.client.tsx`:

```tsx
import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Main } from "./client/main";

function MainItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Blocks"
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "My plugin", Component: Main });
  client.addSidebarHeaderItem({ id: "main", title: "My plugin", Component: MainItem });
  return () => {};
}
```

`PluginScreenProps` contains:

| Field        | Meaning                                                                                                                                                                                                                                                                                                                           |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `theme`      | Typed `PluginTheme` color and font-size tokens for the active Paseo theme.                                                                                                                                                                                                                                                        |
| `host`       | Selected host `id` and display `label`.                                                                                                                                                                                                                                                                                           |
| `layout`     | `compact` and the `ios`, `android`, or `web` platform.                                                                                                                                                                                                                                                                            |
| `params`     | The params the screen was opened with, as string keys and values. `{}` when none.                                                                                                                                                                                                                                                 |
| `openScreen` | Opens one of this plugin's screens on the screen's host: `{ screenId, params? }`. Unknown screen IDs throw. Requires a Paseo app newer than 0.19.1; set [`requirements.app`](#requirements) or check `typeof openScreen === "function"` on older apps.                                                                            |
| `navigation` | Optional client navigation. `openAgent({ agentId, serverId? })` and `openWorkspace({ workspaceId, serverId? })` open targets on `serverId`, or on the selected host when omitted. `openBrowser({ url, workspaceId, serverId? })` is available only on Electron; see [links and browsers](#external-links-and-workspace-browsers). |

If `navigation?.supportsFocusHost` is true, pass `focusHost: true` to `openAgent` or `openWorkspace`.
Paseo selects only the destination host in the workspace sidebar, clears the project and label
filters, and keeps the grouping mode. Omit the option to preserve the existing filters.

```ts
if (navigation?.supportsFocusHost) {
  navigation.openAgent({ agentId, serverId, focusHost: true });
}
```

Paseo owns the route, header, close action, host picker, error boundary, and query client. The plugin owns the screen body.

`addScreen({ id, title, Component })` registers a screen. `title` is the screen header's title: a
[display text](#runtime-translations), or a function that takes the screen's params and returns
display text. The function runs again when params or language change. Invalid or empty literal
titles are rejected. A title function that throws or resolves to an empty string shows the screen
ID instead; the screen still renders.

`openScreen({ screenId, params })` opens a screen with params, such as the bot a bot screen shows.
Params live in the screen's URL query, so a reload, back and forward, and a link to the screen keep
them. Any string key works; values must be strings, and anything else throws. Opening the same
screen with other params shows the new params.

### Sidebar items

`addSidebarHeaderItem` adds a row at the top of the sidebar. `addSidebarFooterItem` adds a row
above the footer icon line. `addSidebarFooterIcon` adds a compact icon action to that line. All
three take `{ id, title, Component }` and return a cleanup function. The title labels the item in
Settings > Sidebar, where users reorder and hide items.

Render a footer icon with `SidebarFooterIcon` from `@getpaseo/plugin/client/ui`. Each
`addSidebarFooterIcon` registration renders a single `SidebarFooterIcon` (or `null`), matching
its one-slot footer budget. Returning `null` keeps that registered slot reserved in the footer or
overflow menu; call the registration's cleanup function to release the slot when conditional content
no longer applies. Pass any [icon](#icons) form as `icon`, an `onPress` callback, and
optionally `label` (overrides the tooltip, accessibility label, and menu label; defaults to the
localized `title`), `active`, and `badge: { text, tone?, accessibilityLabel? }` (`tone` is
`"default" | "accent" | "warning" | "danger"`, defaulting to `"accent"`; `accessibilityLabel`
defaults to `text`). On phones the action appears in the sidebar's More menu. On wide layouts,
core controls stay inline first and plugin icons overflow right-to-left into the footer overflow
menu when the icon line runs out of room. Check `!client.addSidebarFooterIcon` before registering if
the plugin targets older clients and keep a header or footer row fallback there.

With the plugin on several hosts, an item renders from the host of the screen the app shows. Off a
host's screens, it uses the host last picked in one of the plugin's screens or last opened from one
of its items, else the first host.

`Component` receives `PluginSidebarItemProps`:

| Field                     | Meaning                                                                                                          |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `theme`, `host`, `layout` | As in `PluginScreenProps`.                                                                                       |
| `navigation`              | As in `PluginScreenProps`. Opening a target closes the item's popover and compact sidebar. Older apps pass none. |
| `currentScreen`           | `{ screenId, params }` of this plugin's screen open on the item's host, or `null`.                               |
| `openScreen(input)`       | Opens one of this plugin's screens: `{ screenId, params? }`. Unknown screen IDs throw.                           |
| `openPopover(Content)`    | Opens `Content` anchored to the pressed row on wide layouts and as a bottom sheet on compact.                    |

`Content` receives `theme`, `host`, `layout`, `navigation`, `close()`, and `openScreen(input)`.
Opening a screen, agent, workspace, or browser closes the popover.

Popovers hand your component a raw bounded canvas with no host scroll wrapper or outer padding
(`minWidth: 280`, `maxWidth: 420`, `maxHeight: 440` on wide layouts; a bottom sheet capped at
80% screen height with host bottom safe-area clearance on compact layouts). Supply your own
padding, and wrap scrollable bodies in `<ScrollView>` or `<FlatList>` from
`@getpaseo/plugin/client/ui` (for example `<View style={{ flex: 1, minHeight: 0 }}><Header /><ScrollView style={{ flex: 1 }}>...</ScrollView><Footer /></View>`)
so one layout works identically in desktop popovers and mobile bottom sheets.

Render the item with the sidebar kit from `@getpaseo/plugin/client/ui`:

| Component           | Props and behavior                                                                                                                                                                                                                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SidebarRow`        | Required `onPress`; optional `icon` (any [icon](#icons) form), `label`, `active`, `trailing`, `id`. A full-width row. `trailing` renders beside the row's pressable, so a button in it presses on its own; a press elsewhere in it presses the row. `id` tells rows of one item apart in test IDs. |
| `SidebarFooterIcon` | Required `icon` (any [icon](#icons) form) and `onPress`; optional `label`, `active`, `badge: { text, tone?, accessibilityLabel? }`. Renders an icon button in the bottom icon line and a menu item when overflowed or in the phone More sheet.                                                     |
| `SidebarSeparator`  | No props. The sidebar's separator line, between groups of rows.                                                                                                                                                                                                                                    |

A popover anchors to the row that was pressed, whether the press landed on the row or on its
`trailing` content, so a per-row "More" button opens its popover next to its own row.

```tsx
import type { PluginSidebarItemProps, PluginPopoverProps } from "@getpaseo/plugin/client";
import { SidebarFooterIcon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { Pressable, Text } from "react-native";

function SyncDetails({ theme, close, openScreen }: PluginPopoverProps) {
  return (
    <Pressable style={{ padding: 12 }} onPress={() => openScreen({ screenId: "sync" })}>
      <Text style={{ color: theme.colors.foreground }}>Open sync history</Text>
    </Pressable>
  );
}

function SyncItem({ openPopover }: PluginSidebarItemProps) {
  return <SidebarRow icon="RefreshCw" onPress={() => openPopover(SyncDetails)} />;
}

function InboxScreen({ theme }: { theme: PluginSidebarItemProps["theme"] }) {
  return <Text style={{ color: theme.colors.foreground }}>Inbox</Text>;
}

function InboxIcon({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarFooterIcon
      icon="Inbox"
      active={currentScreen?.screenId === "inbox"}
      badge={{ text: "3", tone: "warning" }}
      onPress={() => openScreen({ screenId: "inbox" })}
    />
  );
}

client.addScreen({ id: "inbox", title: "Inbox", Component: InboxScreen });
client.addSidebarFooterItem({ id: "sync", title: "Sync", Component: SyncItem });
client.addSidebarFooterIcon({ id: "inbox", title: "Inbox", Component: InboxIcon });
```

An item that throws renders nothing; the rest of the sidebar keeps working.

#### Several rows in one item

An item's `Component` may return a fragment, an array, or `null`, so one item can render a list
that changes at runtime. Settings lists the item once, and it moves and hides as one block. This
item shows a row per bot and opens the bot's screen with its ID as a param:

```tsx
import type {
  PluginClientContext,
  PluginScreenProps,
  PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow, SidebarSeparator } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { botName, useBots } from "./client/bots";

function BotScreen({ theme, params }: PluginScreenProps) {
  return <Text style={{ color: theme.colors.foreground }}>Bot {params.botId}</Text>;
}

function BotsItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const bots = useBots();
  const openBotId = currentScreen?.screenId === "bot" ? currentScreen.params.botId : null;
  return (
    <>
      <SidebarSeparator />
      {bots.map((bot) => (
        <SidebarRow
          key={bot.id}
          id={bot.id}
          icon="Bot"
          label={bot.name}
          active={bot.id === openBotId}
          onPress={() => openScreen({ screenId: "bot", params: { botId: bot.id } })}
        />
      ))}
    </>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "bot",
    title: (params) => botName(params.botId) ?? "Bot",
    Component: BotScreen,
  });
  client.addSidebarHeaderItem({ id: "bots", title: "Bots", Component: BotsItem });
  return () => {};
}
```

#### Add and remove items at runtime

`addSidebarHeaderItem`, `addSidebarFooterItem`, and `addSidebarFooterIcon` work after the entry
returns. Each returns a remover; the item appears and disappears without a reload:

```tsx
let removeAlerts: (() => void) | null = null;

function showAlerts(client: PluginClientContext) {
  removeAlerts ??= client.addSidebarFooterItem({
    id: "alerts",
    title: "Alerts",
    Component: AlertsItem,
  });
}

function hideAlerts() {
  removeAlerts?.();
  removeAlerts = null;
}
```

### Workspace row badge items

`addWorkspaceRowBadgeItem({ id, title, icon, Component })` adds an item to the line under each workspace
title in the sidebar, after the row's own items (host, pull request, checks, services, labels).
`title` and `icon` label the item's toggle in the sidebar's **Show** menu, in a separate plugin group
below a separator. Items start visible.

`Component` renders once per workspace row on the plugin's host and receives
`PluginWorkspaceRowBadgeItemProps`: `theme`, `host`, `layout`, and `workspaceId`. Render
`WorkspaceRowBadge` from `@getpaseo/plugin/client/ui`, or `null` when there is nothing to say about
the workspace:

| Prop                 | Meaning                                                                        |
| -------------------- | ------------------------------------------------------------------------------ |
| `icon`               | Optional. Any [icon](#icons) form, drawn at the line's glyph size.             |
| `label`              | Optional. A short word. A badge with neither `icon` nor `label` draws nothing. |
| `tone`               | `"muted"` (default), `"success"`, `"warning"`, `"danger"`, or `"info"`.        |
| `accessibilityLabel` | Defaults to `label`, then the item's `title`.                                  |

The line spaces your badges like its own items, and returning `null` leaves no gap. Render as many
badges as you like. Every row
renders the component, so share one query across rows instead of fetching per workspace: the
plugin's React Query client is shared by all of its components on a host.

```tsx
import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";

function ReviewState({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const list = useRpc(reviewStates);
  const { data } = useQuery({
    queryKey: ["review-states"],
    queryFn: () => list({}),
    refetchInterval: 5000,
  });
  const state = data?.[workspaceId];
  if (!state) return null;
  return <WorkspaceRowBadge icon="Eye" label={state.label} tone="warning" />;
}

client.addWorkspaceRowBadgeItem({
  id: "review",
  title: "Review",
  icon: "Eye",
  Component: ReviewState,
});
```

Apps older than this API have no `addWorkspaceRowBadgeItem`; check for it before calling.

See the [workspace row badges example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/workspace-row-badges).

## Host UI

Import Paseo-owned UI from `@getpaseo/plugin/client/ui` in client code. This example
opens a controlled modal, renders a host icon, and confirms the action with a toast:

```tsx
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

export function IssueActions({ theme }: PluginSurfaceProps) {
  const [open, setOpen] = useState(false);
  const toast = useToast();

  function saveIssue() {
    toast.show("Issue saved", { variant: "success" });
    setOpen(false);
  }

  return (
    <View>
      <Pressable accessibilityRole="button" onPress={() => setOpen(true)}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="Pencil" size={18} color={theme.colors.foreground} />
          <Text style={{ color: theme.colors.foreground }}>Edit issue</Text>
        </View>
      </Pressable>

      <Modal
        title="Edit issue"
        icon={<Icon name="Pencil" size={18} color={theme.colors.foreground} />}
        open={open}
        onOpenChange={setOpen}
      >
        <Modal.Content>
          <Pressable accessibilityRole="button" onPress={saveIssue}>
            <Text style={{ color: theme.colors.foreground }}>Save</Text>
          </Pressable>
        </Modal.Content>
      </Modal>
    </View>
  );
}
```

### Markdown

Import `Markdown` from `@getpaseo/plugin/client/ui` to render a string with Paseo's
Markdown presentation on web, iOS, and Android:

```tsx
import { Markdown } from "@getpaseo/plugin/client/ui";

<Markdown>{"## Review\n\nThe checks **passed**."}</Markdown>;
```

| Prop        | Type                     | Meaning                                                                  |
| ----------- | ------------------------ | ------------------------------------------------------------------------ |
| `children`  | `string`                 | The Markdown. Updating it renders the new content; `""` renders nothing. |
| `workspace` | `WorkspaceRef \| string` | Optional. The workspace the content belongs to.                          |

The host supplies theme, text selection, code blocks, tables, diagrams, and link handling. The host's
[Markdown matchers](#markdown-matchers) apply to it.

Relative file links and images, and forge references such as `#12`, resolve against a
workspace. Inside one, such as in a workspace panel, `Markdown` uses it. Pass `workspace`
on a screen, settings screen, or sidebar item, or to use a different workspace. A string is
a workspace ID on your plugin's host. A `WorkspaceRef` can point to another host.

```tsx
import { Markdown } from "@getpaseo/plugin/client/ui";

export function Summary({ workspaceId }: { workspaceId: string }) {
  return (
    <Markdown workspace={workspaceId}>
      {"Fixes #12 in [the parser](src/parser.ts:42).\n\n![Timings](docs/timings.png)"}
    </Markdown>
  );
}
```

With `workspace`, a file link opens the file in that workspace and closes the popover,
modal, or compact sidebar that the Markdown is in. A workspace that the host does not have
resolves nothing. `workspace` requires a Paseo app newer than 0.22.4. Older apps ignore it,
so set [`requirements.app`](#requirements) if your plugin depends on those links.

The component adds no page padding or scroll container. Use a surrounding layout or
scroll view when needed. Fetching content and showing loading or error states belong
to your plugin.

### Agent chat

Import `AgentChat` from `@getpaseo/plugin/client/ui` to show an agent's conversation the way its
tab shows it, inside a screen, panel, or modal, without the tab's header. This screen lists agents
on the left and talks to the selected one on the right through a plain message box:

```tsx
import { AgentChat } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { AgentList } from "./agent-list";

export function Overseer() {
  const [agentId, setAgentId] = useState<string | null>(null);
  return (
    <View style={{ flex: 1, flexDirection: "row" }}>
      <AgentList selected={agentId} onSelect={setAgentId} />
      {agentId ? <AgentChat agentId={agentId} composer={{ controls: "none" }} /> : null}
    </View>
  );
}
```

| Prop       | Default                        | Meaning                                                                     |
| ---------- | ------------------------------ | --------------------------------------------------------------------------- |
| `agentId`  | Required                       | The agent to show.                                                          |
| `hostId`   | The plugin installation's host | The host the agent runs on.                                                 |
| `composer` | The agent tab's composer       | `false` shows the conversation without a composer; an object configures it. |
| `testID`   | None                           | Test identifier for the chat's root.                                        |

`composer` takes:

| Field         | Values                        | Meaning                                                                                                                                                                                                      |
| ------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `controls`    | `"all"` (default) or `"none"` | `"all"` is the agent tab's composer. `"none"` leaves a text box and Send: no model, mode, or thinking controls, no way to attach files (button, paste, or drop), and no voice, autocomplete, or usage meter. |
| `placeholder` | A string                      | Replaces the text box's placeholder.                                                                                                                                                                         |

The conversation is the host's own: [timeline items](#timeline-items) your plugin and others
contribute, older history as the user scrolls up, streaming, permissions, rewind, and the loading,
error, and archived states. The component fills its parent and adds no header; the composer sits at
its bottom and moves above the on-screen keyboard. On compact layouts give it the whole screen, as
the example's list and chat take turns doing.

Behavior that differs from the agent's tab:

- **Permissions and questions.** The user answers them in the chat, with or without a composer.
- **Needs attention.** A chat with a composer clears the agent's attention while it is shown, like
  a focused tab. A chat without one never clears it, so a page of previews doesn't hide agents that
  need the user.
- **Keyboard.** With several chats on one screen, the one the user last pressed or typed in owns
  Escape (interrupt) and send, as a focused pane does in a workspace.
- **Slash text.** With `controls: "none"` everything the user types, including `/exit` and
  `/clear`, is sent to the agent as written. With the tab's composer, `/exit` archives the agent
  and `/clear` archives it and opens a fresh draft in its workspace, which leaves your screen.
- **Draft.** The chat edits the agent's own draft, the same one its tab shows. Files the user
  attached in the tab stay in that draft: with `controls: "none"` they show above the text box,
  can be removed there, and are sent with the message.
- **No pill track.** Tasks, subagents, and [composer pills](#composer-pills) open tabs and sheets
  of a workspace, so the chat does not show them.

Showing an agent that is also open in a tab, or in several chats, adds no work: Paseo keeps one
live subscription per agent.

Apps older than this API have no `AgentChat`; the export is undefined there. Check for it and fall
back to the agent's tab:

```tsx
{
  typeof AgentChat === "function" ? (
    <AgentChat agentId={agentId} composer={{ controls: "none" }} />
  ) : (
    <Button title="Open agent" onPress={() => navigation?.openAgent({ agentId })} />
  );
}
```

The runnable [agent chat example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/agent-chat)
switches between the message box, the tab's composer, and no composer.

### Modal

`Modal` uses a bottom sheet on compact layouts and a centered dialog otherwise. The plugin owns
the `open` state.

| Prop           | Type                      | Required | Behavior                                     |
| -------------- | ------------------------- | -------- | -------------------------------------------- |
| `title`        | `string`                  | Yes      | Labels the modal and its visible header.     |
| `icon`         | `ReactNode`               | No       | Renders before the title in the header.      |
| `open`         | `boolean`                 | Yes      | Shows the modal content when `true`.         |
| `onOpenChange` | `(open: boolean) => void` | Yes      | Receives `false` when the user dismisses it. |
| `children`     | `ReactNode`               | Yes      | Contains `Modal.Content`.                    |

`Modal.Content` owns the body below the host-rendered header:

| Prop                    | Type                   | Default            | Behavior                                                                          |
| ----------------------- | ---------------------- | ------------------ | --------------------------------------------------------------------------------- |
| `children`              | `ReactNode`            | Required           | Body content below the header.                                                    |
| `style`                 | `StyleProp<ViewStyle>` | —                  | Styles the full body viewport, including empty space. Use for backgrounds.        |
| `contentContainerStyle` | `StyleProp<ViewStyle>` | Padding 24, gap 16 | Overrides the content layout. Set `padding: 0, gap: 0` for edge-to-edge rows.     |
| `scrollable`            | `boolean`              | `true`             | The host scrolls the body. Set `false` for a bounded body with your own scroller. |

A plain `Modal.Content` is already padded and scrollable. Avoid adding a second padded wrapper
unless you want another inset. Body styles leave the host header, drag handle, and dismissal controls
intact. The host reserves bottom safe-area space on compact native layouts; setting content padding
to zero removes the decorative inset, not that space. Keyboard clearance is handled separately.

With `scrollable={false}`, the body fills the available sheet height, and the centered dialog uses
85% of the available height. Use `flex: 1, minHeight: 0` on your list. Default scrolling dialogs stay
content-sized on wide layouts. Presentation follows window size, including narrow desktop windows
and wide tablets.

The close button, backdrop, platform back action, web Escape key, and compact sheet gesture dismiss
the modal. Dismissal calls `onOpenChange(false)`; the plugin must update `open` to close it.

Modal children keep the plugin runtime context. `usePaseo`, `useRpc`, `useWorkspace`, and
`useAgent` work inside them.

### ContextMenu and DropdownMenu

Import `ContextMenu` and `DropdownMenu` from `@getpaseo/plugin/client/ui` for declarative menus
that work across browsers, Electron, native GPUI desktop, iOS, and Android without platform
branches.

- `ContextMenu` opens a cursor-anchored popover on right-click on wide desktop layouts and a bottom
  sheet on compact layouts (long-press on touch native).
- `DropdownMenu` opens a trigger-anchored popover on press on wide desktop layouts and a bottom
  sheet on compact layouts.

Pass a lazy `items` builder function (`() => readonly MenuEntry[]`). Paseo calls `items()` only
while the menu is open, so closed rows allocate nothing. While open, Paseo keys rows and submenus
by `id` and dispatches `onPress` through the latest entry, so background updates keep submenu
navigation intact.

Share one `getItems` builder between a row's `ContextMenu` and its trailing `DropdownMenu`:

```tsx
import { usePaseo, useWorkspace, type WorkspaceRef } from "@getpaseo/plugin/client";
import {
  ContextMenu,
  DropdownMenu,
  Icon,
  useToast,
  type MenuEntry,
} from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";

function WorkspaceRow({ reference }: { reference: WorkspaceRef }) {
  const workspace = useWorkspace(reference);
  const paseo = usePaseo();
  const toast = useToast();
  if (!workspace) return null;

  const title = workspace.title ?? workspace.name;
  const getItems = (): readonly MenuEntry[] => [
    {
      kind: "item",
      id: "pin",
      title: workspace.pinnedAt ? "Unpin" : "Pin",
      icon: "Pin",
      checked: Boolean(workspace.pinnedAt),
      onPress: async () => {
        await paseo.workspaces.ref(reference).setPinned(!workspace.pinnedAt);
      },
    },
    {
      kind: "menu",
      id: "labels",
      title: "Labels",
      icon: "Tag",
      items: ["Inbox", "Later"].map((label) => ({
        kind: "item",
        id: `label-${label}`,
        title: label,
        checked: workspace.labels.includes(label),
        onPress: async () => {
          const assigned = !workspace.labels.includes(label);
          await paseo.workspaces.ref(reference).setLabel(label, { assigned });
          toast.show(assigned ? `Added "${label}"` : `Removed "${label}"`, { variant: "success" });
        },
      })),
    },
    { kind: "separator", id: "sep-danger" },
    {
      kind: "item",
      id: "archive",
      title: "Archive",
      icon: "Archive",
      tone: "danger",
      onPress: async () => {
        const result = await paseo.workspaces.ref(reference).archive();
        if (!result.archivedAt) {
          toast.error(result.error ?? `Could not archive "${title}"`);
        }
      },
    },
  ];

  return (
    <ContextMenu title={title} items={getItems}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <Text style={{ flex: 1 }}>{title}</Text>
        <DropdownMenu title={title} items={getItems}>
          <Pressable accessibilityRole="button" accessibilityLabel={`Actions for ${title}`}>
            <Icon name="Ellipsis" size={14} />
          </Pressable>
        </DropdownMenu>
      </View>
    </ContextMenu>
  );
}
```

Both `ContextMenu` and `DropdownMenu` accept the same props:

| Prop       | Type                         | Required | Behavior                                                         |
| ---------- | ---------------------------- | -------- | ---------------------------------------------------------------- |
| `title`    | `string`                     | No       | Header shown on compact bottom sheets. Ignored on wide popovers. |
| `items`    | `() => readonly MenuEntry[]` | Yes      | Lazy builder called only while the menu is open.                 |
| `disabled` | `boolean`                    | No       | Prevents opening the menu when `true`.                           |
| `children` | `ReactNode`                  | Yes      | Trigger content.                                                 |

Each `MenuEntry` is one of four discriminated shapes:

| `kind`        | Fields                                                                                                          | Behavior                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `"item"`      | `id`, `title`, `onPress()`, optional `icon`, `tone` (`"default" \| "danger"`), `checked`, `disabled`, `visible` | Action row. Rejected promises from `onPress` surface as error toasts.          |
| `"menu"`      | `id`, `title`, `items: readonly MenuEntry[]`, optional `icon`, `disabled`, `visible`                            | Nested submenu (flyout on wide layouts, pushed page on sheets).                |
| `"label"`     | `id`, `title`                                                                                                   | Non-interactive section heading.                                               |
| `"separator"` | `id`                                                                                                            | Divider line. Leading, trailing, and adjacent dividers collapse automatically. |

If `items()` returns an empty array (or no visible entries remain), the menu does not open. Custom
icon components and menu actions keep the plugin runtime context (`usePaseo`, `useToast`,
`useSettings`, `useRpc`) across desktop popovers and compact bottom sheets.

### Scrolling

Import `ScrollView` and `FlatList` from `@getpaseo/plugin/client/ui` where a React Native scroller
would fight Paseo's gestures. They accept React Native props and refs.

- **Every horizontal scroller**, on any surface: tabs, chips, wide tables, code. With `horizontal`,
  a sideways swipe that starts on the list scrolls the list. On a phone it does not open or close
  the side panels, and in a sheet it does not drag the sheet. A `react-native` horizontal scroller
  can lose the swipe to a panel on iOS and Android.
- **Every scroller in a modal or popover.** In a compact sheet, the list shares the sheet's drag, as described
  below. Popovers have no host scroll wrapper, so wrap scrollable popover bodies in `<ScrollView>` or
  `<FlatList>` (`style={{ flex: 1 }}` inside a `<View style={{ flex: 1, minHeight: 0 }}>` container);
  they render ordinary scrollers in desktop popovers and sheet-aware scrollers in compact bottom sheets.

A vertical scroller outside a modal or popover behaves the same from either import. Do not import bottom-sheet
or gesture libraries directly.

Use one vertical scroll owner: either the default modal body, or your own list with
`scrollable={false}`. A fixed-height vertical list nested inside the default scrolling body can compete
with the sheet for gestures on Android. Horizontal scrolling can coexist with the host's vertical body.

Both the default body and SDK lists share native sheet gestures: drag up to expand before scrolling;
drag down at the top of the list to collapse or dismiss. `scrollable={false}` removes the host's scroll
container without changing these gestures. Expand the sheet before using list methods such as
`scrollToEnd`; the sheet locks list offsets below its largest height.

```tsx
import { FlatList, Modal } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";

// Inside your controlled Modal:
<Modal.Content
  scrollable={false}
  style={{ backgroundColor: theme.colors.surface1 }}
  contentContainerStyle={{ padding: 0, gap: 0 }}
>
  <FlatList
    style={{ flex: 1, minHeight: 0 }}
    data={items}
    keyExtractor={(item) => item.id}
    renderItem={({ item }) => (
      <Text style={{ padding: 16, color: theme.colors.foreground }}>{item.title}</Text>
    )}
  />
</Modal.Content>;
```

For horizontal tabs, place `<ScrollView horizontal style={{ flexGrow: 0 }}>…</ScrollView>` inside the
default `Modal.Content`. Keep the content's vertical scrolling on the host.

### Copy and paste

`copyText(text): Promise<void>` writes to the clipboard on the device running the app. Call it from a
user action and await it before reporting success. It rejects if the platform denies copying or the
clipboard is unavailable; browser permissions and secure-context requirements still apply.

```tsx
import { copyText, useToast } from "@getpaseo/plugin/client/ui";

// Inside your component:
const toast = useToast();
async function copyResult() {
  try {
    await copyText(result);
    toast.show("Copied", { variant: "success" });
  } catch {
    toast.error("Could not copy. Select the text and use Copy.");
  }
}
```

Programmatic copying and native text selection are separate interactions. Use `<Text selectable>`
for long-press selection and OS Copy. Import `TextInput` from `@getpaseo/plugin/client/ui` for modal forms. It accepts React Native
input props and refs, supports OS Paste, and registers focus with the native sheet so the keyboard
can raise the form. Outside a sheet it uses the ordinary input. A plain React Native input supports
Paste too, but does not register focus with the sheet; the keyboard can cover it. No clipboard read
API is needed for OS Paste. Avoid DOM clipboard code in native plugins and the deprecated
`Clipboard` export from `react-native`.

The runnable [modal UI example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/modal-ui)
contains a padded form, full-width rows, a virtualized list, horizontal tabs, and a copy/paste input.

### Toasts

`useToast()` returns two methods:

| Method                    | Behavior                                                    |
| ------------------------- | ----------------------------------------------------------- |
| `show(message, options?)` | Shows a toast for 2,200 ms unless `durationMs` is supplied. |
| `error(message)`          | Shows an error toast for 3,200 ms.                          |

`show` accepts these options:

| Option       | Type                                                       | Default     |
| ------------ | ---------------------------------------------------------- | ----------- |
| `variant`    | `"default" \| "info" \| "success" \| "warning" \| "error"` | `"default"` |
| `durationMs` | `number`                                                   | `2200`      |

Showing another toast replaces the currently visible toast. An empty message is ignored.

### Icons

Every contribution `icon` field takes one of three forms, typed `PluginIcon` in
`@getpaseo/plugin/client`:

| Form        | Example                     | Use it for                                          |
| ----------- | --------------------------- | --------------------------------------------------- |
| Lucide name | `icon: "Scan"`              | Any [Lucide icon](https://lucide.dev/icons/).       |
| Inline SVG  | `icon: { svg: reviewIcon }` | A brand mark or an icon Lucide does not have.       |
| Component   | `icon: ReviewBadge`         | An icon that changes with state, such as a counter. |

Attachment sources take a Lucide name or inline SVG (`PluginSerializableIcon`), because each
attached item stores its source's icon.

Paseo validates the icon when the contribution registers. An unknown Lucide name or an SVG that
breaks a rule fails the plugin with the reason:

```text
Workspace panel review has an invalid icon: script elements are not allowed
```

Paseo draws inline SVG at the surface's icon size and passes the surface's icon color as
`currentColor`. Paint with `currentColor` to follow the theme; fixed fills keep their colors.

A component receives `PluginIconProps`, `{ size, color }`, and renders within that size. Header
buttons and composer pills pass [`PluginButtonIconProps`](#custom-icons-and-popover-content).

#### SVG rules

Inline SVG, provider icons, and usage-source icons follow the same rules:

- One `<svg>` document, no larger than 64 KiB.
- No `<script>`, `<style>`, or `<foreignObject>` elements.
- No event-handler attributes such as `onclick`, and no `javascript:` URLs.
- `href` and `xlink:href` point only at fragments in the same document, such as `#mark`.

#### Ship SVG markup

Keep the markup in a client module:

```ts
// client/icons.ts
export const reviewIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
  <path d="M4 4h16v16H4z" />
</svg>`;
```

Or put an `.svg` file in `client/` and import it. The plugin compiler bundles the file's markup as a
string. Declare the module once so TypeScript accepts the import:

```ts
// client/svg.d.ts
declare module "*.svg" {
  const markup: string;
  export default markup;
}
```

```ts
// index.client.tsx
import reviewIcon from "./client/review.svg";

client.addWorkspacePanel({ id: "review", title: "Review", icon: { svg: reviewIcon } /* … */ });
```

#### Render an icon

`Icon` from `@getpaseo/plugin/client/ui` draws an icon in your own UI. Plugin bundles do
not import `lucide-react-native` or `react-native-svg`.

| Prop    | Type         | Required         | Behavior                                                     |
| ------- | ------------ | ---------------- | ------------------------------------------------------------ |
| `name`  | `string`     | `name` or `icon` | Lucide icon name.                                            |
| `icon`  | `PluginIcon` | `name` or `icon` | Any icon form above.                                         |
| `size`  | `number`     | No               | Icon width and height. Defaults to 24.                       |
| `color` | `string`     | No               | Icon color and SVG `currentColor`. Use a plugin theme token. |

An unknown name or an SVG that breaks a rule renders nothing.

`ProviderIcon` renders Paseo's icon for a built-in, catalog, or plugin-provided agent provider.
When `hostId` is omitted, it uses the current plugin installation's host; pass `hostId` explicitly
when rendering across hosts, such as in a sidebar view.

```tsx
<ProviderIcon provider="codex" size={18} color={theme.colors.foreground} />
<ProviderIcon provider="codex" hostId={host.id} size={18} color={theme.colors.foreground} />
```

| Prop       | Type     | Required | Behavior                                                     |
| ---------- | -------- | -------- | ------------------------------------------------------------ |
| `provider` | `string` | Yes      | Provider ID, such as `codex`, `claude`, or `cursor`.         |
| `hostId`   | `string` | No       | Target host ID. Defaults to the current plugin installation. |
| `size`     | `number` | No       | Icon width and height. Defaults to 24.                       |
| `color`    | `string` | No       | Icon color and SVG `currentColor`. Use a plugin theme token. |

Unknown providers render Paseo's standard provider fallback.

`ProjectIcon` renders a project's configured icon or its deterministic lettered placeholder. Import it alongside `ProviderIcon` from `@getpaseo/plugin/client/ui`.

```tsx
<ProjectIcon project={project} size={18} />
```

| Prop          | Type         | Required | Behavior                                                                        |
| ------------- | ------------ | -------- | ------------------------------------------------------------------------------- |
| `project`     | `ProjectRef` | Yes      | Target project reference (`hostId` and `id`, resolved from Paseo's host store). |
| `size`        | `number`     | No       | Icon width and height in px. Defaults to 16.                                    |
| `displayName` | `string`     | No       | Fallback name for the lettered placeholder. Defaults to the host project name.  |
| `testID`      | `string`     | No       | Optional test identifier forwarded to the icon container.                       |

## Chat footer items {#chat-footer-items}

`client.addChatFooterItem({ id, Component })` registers a per-agent component at the bottom of each interactive scrolling chat on the plugin's host and returns a cleanup function. Use it for live per-agent status, follow-up prompts, or action cards that scroll with the conversation instead of staying pinned above the composer.

`Component` receives `PluginChatFooterItemProps`:

| Field                     | Meaning                                                                         |
| ------------------------- | ------------------------------------------------------------------------------- |
| `theme`, `host`, `layout` | As in `PluginScreenProps`.                                                      |
| `agentId`                 | The conversation's agent ID.                                                    |
| `workspaceId`             | The agent's workspace. Undefined when it has none here, and on older apps.      |
| `navigation`              | As in `PluginScreenProps`. Older apps pass none.                                |
| `openScreen(input)`       | Opens one of this plugin's screens: `{ screenId, params? }`. Unknown IDs throw. |

Footer items do not receive the plugin client as a prop. To play audio, pass `client.playAudio` from the contribution closure to the component. You can also play audio from a command or action handler that has access to the client.

The host gives each item a raw bounded canvas at the chat column width with no imposed horizontal padding or card chrome. Supply your own spacing and styling, or return `null` when there is nothing to show (returning `null` keeps empty-chat prompts intact).

Plugin footer items render in registration order before Paseo's turn status row, pending permission cards, and composer bottom clearance, so Paseo's own approvals stay closest to the composer. Each item renders in its own error boundary; a throw in one item does not break other plugins or the transcript. Interactive agent tabs, sheets, and `<AgentChat />` embeds render footer items, while read-only subagent views omit them.

Read reactive state inside the component with `useAgent(agentId, selector)` or plugin RPCs and subscriptions. Apps older than this API have no `addChatFooterItem`, so check `if (!client.addChatFooterItem) return () => {};` (or return your earlier cleanups) before calling it. Do not use `typeof client.addChatFooterItem === "function"` with an `else` branch, because `addChatFooterItem` is required on `PluginClientContext` and TypeScript narrows that `else` branch to `never`:

```tsx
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

function AgentFooter({ agentId, theme, openScreen }: PluginChatFooterItemProps) {
  const status = useAgent(agentId, (agent) => agent.status);
  if (status !== "running") return null;

  return (
    <View
      style={{
        marginTop: 8,
        padding: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <Pressable onPress={() => openScreen({ screenId: "details", params: { agentId } })}>
        <Text style={{ color: theme.colors.foreground }}>Agent is running. View details</Text>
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
  const stopFooter = client.addChatFooterItem({
    id: "run-status",
    Component: AgentFooter,
  });
  return () => {
    stopFooter();
    stopScreen();
  };
}
```

## User message actions {#user-message-actions}

`client.addUserMessageAction(contribution)` adds an icon button to the row under each message a person sent, between its time and Paseo's own buttons, and returns a cleanup function. Use it for something a person does with one of their own messages: edit it, send it again, bookmark it, or copy it somewhere else.

```tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  // Apps older than this API have no addUserMessageAction.
  if (!client.addUserMessageAction) return () => {};
  return client.addUserMessageAction({
    id: "use-again",
    title: "Use this text again",
    icon: "CornerDownLeft",
    isVisible: ({ message }) => message.text.trim() !== "",
    async onPress({ agent, message, composers }) {
      const composer = composers({ agentId: agent.id })[0];
      if (!composer) throw new Error("This chat has no message box here.");
      composer.insertText(message.text);
      await composer.focus();
    },
  });
}
```

| Field       | Meaning                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `id`        | Unique among this plugin's message actions.                                                                                                                              |
| `title`     | The button's tooltip and accessible name.                                                                                                                                |
| `icon`      | A Lucide icon name or inline SVG.                                                                                                                                        |
| `isVisible` | Optional. Receives `{ agentId, message }` when the row shows. Return `false` to leave the button off that message. Keep it quick, and read no hooks in it.               |
| `onPress`   | Receives the agent command context and `message`. While the row stays in view, the button is disabled until a returned promise settles. A thrown error shows as a toast. |

`message` is a `PluginUserMessage`:

| Field             | Meaning                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------- |
| `messageId`       | The message's ID in the agent's timeline.                                                            |
| `clientMessageId` | The ID its sender gave it. Absent on imported history.                                               |
| `text`, `sentAt`  | What the row shows.                                                                                  |
| `fileNames`       | Names of the pictures and files sent with it. Empty when there are none.                             |
| `author`          | `{ accountId, label }` of the account the host recorded as the sender. Absent when it recorded none. |

Buttons work with every provider. On desktop they appear with the row, when the pointer is over the message. On phones and other touch screens the row always shows, so they do too. Nothing of your plugin runs for a message whose row is hidden, so a long chat costs nothing.

On desktop the row hides when the pointer leaves the message, and its buttons are new when it comes back. A slow action can then be pressed again while the first press still runs, so guard an action that must not run twice yourself.

Messages from another agent, messages still being sent, and messages without an ID get no buttons. Buttons appear in plugin order, then registration order.

## Timeline items

A plugin can replace an agent timeline entry with its own data and React Native renderer. Both
registrations are client contributions. Paseo applies the transformer while building the render
model, including every live streaming update.

```tsx
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Text } from "react-native";
import { z } from "zod";

const schema = z.object({ label: z.string() });

function Card({ item, theme }: PluginTimelineItemProps<z.output<typeof schema>>) {
  return <Text style={{ color: theme.colors.foreground }}>{item.data.label}</Text>;
}

export default function contribute(client: PluginClientContext) {
  client.addTimelineTransformer({
    id: "command-card",
    query: { itemType: "tool_call" },
    transform({ item, phase }) {
      return {
        items: [
          {
            type: "plugin",
            kind: "command-card",
            version: 1,
            data: { label: item.name, phase },
          },
        ],
      };
    },
  });
  client.addTimelineRenderer({
    kind: "command-card",
    version: 1,
    schema,
    Component: Card,
  });
  return () => {};
}
```

`query.itemType` is the stable, coarse selector. Paseo never passes `"plugin"` items to
transformers. Inspect the selected item inside `transform` for
provider- or tool-specific recognition. Returning `undefined` keeps the original entry. Returning
`items` replaces it; an empty array removes it. Item `data` must be JSON-compatible. The `phase`
input is `"streaming"` for the live assistant message, running tool calls, and loading reasoning;
it is `"complete"` for committed or fetched messages and finished tools or reasoning.
Assistant and reasoning callbacks receive the full accumulated text on each update, including
paragraph separators. Paseo invokes transformers before splitting native Markdown or grouping
tools in Overview. A claimed assistant message remains one source item throughout streaming;
return `undefined` until recognizable if the first text is insufficient to identify it.
Each replacement may set an optional plugin-local `id`; otherwise Paseo uses its index within that
source item's output.

A `user_message` item lists its images in `images`, and no other attachments. On the client that
sent an image, its `path` is `""` until the history is loaded again, and an unknown `fileName` or
`size` is `""` or `0`. `images` is absent on a prompt without them, so test `item.images?.length`, and check
`path` before you open one.

A tool-call item can carry provider-specific values in `item.metadata`, typed as
`Record<string, unknown>`. Check that a key exists and has the type you expect before you use it.

OMP sets `item.metadata.intent`, a short string that says why the agent made the call. It is absent
when OMP records no intent. OMP 19 and later do not record it for Paseo agents unless you turn on
OMP's `tools.intentTracing` setting or set `PI_INTENT_TRACING`. Paseo's built-in timeline does not
display it.

Renderers receive `agentId`, `workspaceId`, `item`, `timestamp`, `theme`, `host`, `layout`,
`navigation`, and `openScreen`. `workspaceId` is the agent's workspace, and is undefined when the
agent has none here. `openScreen({ screenId, params? })` opens one of this plugin's screens; unknown
IDs throw. Older apps pass no `workspaceId`, `navigation`, or `openScreen`, so hide the actions that
need them when they are absent. Paseo validates
`item.data` with the registered schema before rendering. Keep transformers synchronous and
deterministic. Paseo memoizes results by source-item reference and derives replacement identity from
the source row, so updates to one streaming item do not remount its renderer. Render `<StreamedText text={item.data.text} phase={item.data.phase} />` from
`@getpaseo/plugin/client/ui` for plain text paced like Paseo's assistant rows. It accepts React Native
`Text` props (including `style`) and supplies assistant typography and foreground color by default.
Completion displays the full text immediately; the host owns pacing while streaming. Requires Paseo 0.13 or later.

Chat find (Ctrl or Cmd+F) finds and highlights text in replacement rows when the query also
matches the original message. The host searches the original prompt text or the assistant reply
with Markdown syntax removed, then the app counts matches in the text your renderer draws.
Text added only by your renderer is not independently indexed. Matches stay within a rendered
block, and find skips buttons, icons, and anything with `aria-hidden="true"`. Find only runs on
the web and desktop apps.

### Append a timeline row from the daemon

A server handler can add a plugin-owned row to canonical history:

```ts
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

async function publishReview(agentId: string, { paseo }: PluginHandlerContext) {
  await paseo.agents.ref(agentId).timeline.append({
    type: "plugin",
    id: "review",
    kind: "review-result",
    version: 1,
    data: { verdict: "ready" },
  });
}
```

| Field     | Type             | Required | Behavior                                                       |
| --------- | ---------------- | -------- | -------------------------------------------------------------- |
| `type`    | `"plugin"`       | Yes      | Selects the plugin timeline variant.                           |
| `id`      | `string`         | Yes      | Stable plugin-local identity. Reusing it replaces the old row. |
| `kind`    | `string`         | Yes      | Selects the registered renderer.                               |
| `version` | positive integer | Yes      | Selects the renderer contract version.                         |
| `data`    | JSON-compatible  | Yes      | Renderer payload, at most 64 KiB after JSON serialization.     |

The daemon stamps `pluginId` from the calling plugin session and rejects this RPC from non-plugin
sessions. The row appears live, survives timeline refetches, and keeps only the latest value for the
same plugin and `id`. If its renderer is missing, Paseo shows the existing unavailable row.

`kind` starts with a lowercase letter and contains lowercase letters, numbers, or hyphens, the same
rule `addTimelineRenderer` applies. Daemons reject any other `kind`. Daemons reject `data` over the
limit rather than truncating it. Daemons that support this operation advertise
`server_info.features.pluginTimelineItems`.

## Code block renderers {#code-block-renderers}

`client.addCodeBlockRenderer({ id, languages, render })` draws a fenced code block with your element in place of the normal code block. Use it for content that reads better drawn than as text, such as a table, a chart or a card. It returns a cleanup function.

This plugin turns a `checklist` code block into rows the user can tick:

```tsx
// index.client.tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

function Checklist({ items, color }: { items: string[]; color: string }) {
  const [done, setDone] = useState<ReadonlySet<number>>(new Set());
  const toggle = (index: number) => {
    const next = new Set(done);
    if (!next.delete(index)) next.add(index);
    setDone(next);
  };
  return (
    <View style={{ gap: 8 }}>
      {items.map((item, index) => (
        <Pressable
          key={index}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: done.has(index) }}
          onPress={() => toggle(index)}
        >
          <Text style={{ color }}>
            {done.has(index) ? "☑" : "☐"} {item}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  if (!client.addCodeBlockRenderer) return () => {};
  return client.addCodeBlockRenderer({
    id: "checklist",
    languages: ["checklist"],
    render({ code, phase, theme }) {
      if (phase === "streaming") return null;
      const items = code.split("\n").filter((line) => line.trim() !== "");
      if (items.length === 0) return null;
      return <Checklist items={items} color={theme.colors.foreground} />;
    },
  });
}
```

| Field       | Meaning                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------- |
| `id`        | Unique among your plugin's code block renderers. A lowercase letter, then letters, digits or hyphens.               |
| `languages` | The fence languages to draw: the first word after the opening backticks or tildes. Case is ignored.                 |
| `render`    | Returns the element to show, or `null` or `undefined` to leave the block alone. Runs synchronously, so not `async`. |

`render` is a plain function, not a component. Do not call hooks in it. Return a component, such as `<Checklist />`, and call hooks there. Paseo can call `render` many times for one block, so keep it fast and free of side effects.

`render` receives `PluginCodeBlockRenderInput`:

| Field                     | Meaning                                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `code`                    | The text between the fence lines.                                                                                         |
| `language`                | The block's language in lowercase. One renderer can handle several.                                                       |
| `phase`                   | `"streaming"` while this block is still being written, otherwise `"complete"`.                                            |
| `closed`                  | Whether the Markdown has the line that closes the fence.                                                                  |
| `messagePhase`            | `"streaming"` until the message around the block has finished and its text has stopped appearing, otherwise `"complete"`. |
| `context`                 | Where the Markdown is shown. See the next table.                                                                          |
| `theme`, `host`, `layout` | As in `PluginScreenProps`.                                                                                                |

`phase` and `closed` are about one block, and `messagePhase` is about the whole message:

| The block                                          | `phase`       | `closed` | `messagePhase` |
| -------------------------------------------------- | ------------- | -------- | -------------- |
| Is still being written                             | `"streaming"` | `false`  | `"streaming"`  |
| Is closed, and the agent is still writing below it | `"complete"`  | `true`   | `"streaming"`  |
| Is closed in a finished message                    | `"complete"`  | `true`   | `"complete"`   |
| Has no closing line in a finished message          | `"complete"`  | `false`  | `"complete"`   |

Wait for `messagePhase` to be `"complete"` before you offer an action that should follow the whole reply, such as sending a form. Paseo can shorten a very long message, and `messagePhase` is then `"complete"` without the rest on screen. Check `closed` before you act on a block that may have been cut off. In Markdown that does not stream, such as a file preview, `messagePhase` is always `"complete"`.

`context` decides which IDs you get:

| `context`     | IDs                      | Where the block is                                                                                  |
| ------------- | ------------------------ | --------------------------------------------------------------------------------------------------- |
| `"agent"`     | `workspaceId`, `agentId` | An agent's chat, including plans and questions, and agent panels and composer popovers.             |
| `"workspace"` | `workspaceId`            | Other workspace content, such as file previews, pull request comments and read-only subagent chats. |
| `"global"`    | None                     | Markdown outside a workspace, such as in one of your screens.                                       |

Check `context` before you read an ID:

```tsx
render(input) {
  if (input.context !== "agent") return null;
  return <AgentCard agentId={input.agentId} source={input.code} />;
}
```

A renderer applies to the Markdown of its plugin's host: chat, plan and question cards, file previews, pull request comments and [`<Markdown>`](#markdown) in plugin UI. It does not apply to Paseo's changelog or the READMEs in the plugin gallery.

When several renderers name a language, Paseo asks them in order of plugin ID and then registration, and uses the first element returned. A renderer for `mermaid` comes before Paseo's diagram; return `null` to keep the diagram. `math` blocks are always drawn as equations, so a renderer cannot claim them.

Failures leave the user with the code:

- If `render` returns `null` or `undefined`, or throws, Paseo asks the next renderer and then shows the normal code block.
- If your component throws while rendering, Paseo shows the normal code block. It tries your element again when the block or its message's phase changes, or the plugin reloads.

Your element fills the Markdown column with no padding or card around it. Copying a selection across it on web and desktop copies the original code block. On iOS and Android, a text selection stops at your element.

Component state is not saved. Paseo can remount a block while its reply is still being written and when the reply finishes, which resets the state.

Apps older than this API have no `addCodeBlockRenderer`, so check for it as the example does. The [code block renderers example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/code-block-renderers) draws `csv` and `tsv` blocks as sortable tables.

## Theme and layout

Plugin UI runs on desktop, browser, iOS, and Android, across every Paseo theme. `theme` is a typed `PluginTheme` mapped from the active host theme. Color and spacing must come from those props. Hardcoded colors and unstyled `Text` break when the host theme changes.

Recreate styles when `theme` or `layout.compact` changes. `theme.fontSize` exposes `PluginFontSizes` tokens (`sm`, `base`, `lg`, `xl`, `"2xl"`, `"3xl"`, `"4xl"`, `content`, and `code`) scaled by Settings > Appearance (Interface, Content, and Code size). Because `theme.fontSize` is optional on older Paseo apps, provide a numeric fallback such as `theme.fontSize?.base ?? 14`.

`theme.appearance` is `"light"` or `"dark"` for the active theme, including [contributed themes](#contribute-a-theme). Use it to choose what color tokens can't express, such as a light or dark image. Older apps pass none.

| Key                             | Required for               | Use it for                          |
| ------------------------------- | -------------------------- | ----------------------------------- |
| `theme.colors.foreground`       | Every primary `Text`       | Titles and body copy                |
| `theme.colors.foregroundMuted`  | Secondary `Text`           | Labels and supporting copy          |
| `theme.colors.surface0`         | Root view                  | Panel background                    |
| `theme.colors.surface1`         | Raised surfaces            | Cards and panels                    |
| `theme.colors.surface2`         | Control surfaces           | Inputs and secondary controls       |
| `theme.colors.border`           | Surface boundaries         | Borders and dividers                |
| `theme.colors.accent`           | Primary action fills       | Buttons and selected states         |
| `theme.colors.accentForeground` | Text on an accent fill     | Button labels                       |
| `theme.colors.statusSuccess`    | Success feedback           | Success messages and indicators     |
| `theme.colors.statusWarning`    | Warning feedback           | Warning messages and indicators     |
| `theme.colors.statusDanger`     | Failure copy               | Error messages and destructive text |
| `theme.fontSize?.sm`            | Small labels               | Captions and compact metadata       |
| `theme.fontSize?.base`          | Body text                  | Default labels, rows, and buttons   |
| `theme.fontSize?.lg`            | Subheadings                | Section headers                     |
| `theme.fontSize?.xl`            | Screen titles              | Panel and screen headings           |
| `theme.fontSize?.["2xl"]`       | Display headings           | Large section titles                |
| `theme.fontSize?.["3xl"]`       | Prominent headings         | Oversized titles                    |
| `theme.fontSize?.["4xl"]`       | Hero numbers               | Large KPI or hero headings          |
| `theme.fontSize?.content`       | Reading text               | Scales with Content size setting    |
| `theme.fontSize?.code`          | Monospace blocks           | Scales with Code size setting       |
| `layout.compact`                | Padding and stacking       | `true` on mobile and narrow windows |
| `layout.platform`               | Platform-specific behavior | `ios`, `android`, or `web`          |

Do not hardcode `#000`, `#fff`, or React Native's default text color. Primary copy uses `foreground`. Labels use `foregroundMuted`. Tighten padding when `layout.compact` is true.

Workspace and agent panels receive the same `theme`, `layout`, and optional `navigation` fields.

## Contribute a theme

`addTheme` adds a light or dark theme to Settings → Appearance, listed under the built-ins by its
`name`. A theme is data, so it needs no component file:

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";

export default function contribute(client: PluginClientContext) {
  client.addTheme({
    id: "mocha",
    name: "Catppuccin Mocha",
    appearance: "dark",
    colors: {
      background: "#1e1e2e",
      foreground: "#cdd6f4",
      raised: "#313244",
      control: "#45475a",
      border: "#45475a",
      accent: "#cba6f7",
      mutedForeground: "#a6adc8",
      ring: "#6c7086",
      sidebar: "#181825",
      sidebarHover: "#313244",
      sidebarSelected: "#45475a",
      surface3: "#45475a",
      surface4: "#585b70",
      foregroundExtraMuted: "#7f849c",
    },
  });
  return () => {};
}
```

Every color is a hex string; anything else fails to load. Paseo expands the palette into the full
token set the built-in dark themes use, so a contributed theme covers panels, menus, diffs, status
colors, and the terminal without listing them.

| Color                  | Becomes                                                                        |
| ---------------------- | ------------------------------------------------------------------------------ |
| `background`           | App, workspace, and terminal background                                        |
| `foreground`           | Primary text, terminal foreground and cursor                                   |
| `raised`               | Cards and popovers                                                             |
| `control`              | Inputs, secondary fills, and the light-theme sidebar unless `sidebar` is set   |
| `border`               | Borders                                                                        |
| `accent`               | Buttons, selection, and focus. Optional; `foreground` if omitted.              |
| `mutedForeground`      | Secondary text                                                                 |
| `ring`                 | The keyboard focus outline on web, and terminal bright black                   |
| `sidebar`              | Sidebar background. Optional; `background` in dark themes, `control` in light. |
| `sidebarHover`         | Optional hovered sidebar row background.                                       |
| `sidebarSelected`      | Optional selected sidebar row background.                                      |
| `surface3`             | Optional neutral fill for message bubbles, secondary buttons, and chips.       |
| `surface4`             | Optional stronger neutral fill for tracks and other states.                    |
| `foregroundExtraMuted` | Optional tertiary text, including sidebar timestamps.                          |

Each optional override is used exactly as given. Omitted state, fill, and tertiary colors are derived
independently from the palette. When you override a color, choose it for readable contrast with the
surfaces or text it accompanies.

`sidebar` and the five overrides require Paseo 0.16.0 or later. Older apps reject a theme with an unknown color, and the
plugin's other contributions fail to load with it, so raise `requirements.paseo` when you use any of them.

`appearance` is `"light"` or `"dark"`. Paseo uses it to select the matching surface, status,
diff, syntax, terminal, and shadow derivation.

Only one contributed theme is active at a time. Selecting one persists the choice and its palette, so the app opens in that theme before the plugin has loaded and keeps it while the host reconnects. If the plugin is later disabled or removed, Paseo falls back to the default theme once that host has loaded its plugins without it, rather than leaving the app unpainted.

Themes need a host that supports them. A client released before `addTheme` cannot evaluate that client entry and reports
`client.addTheme is not a function`. Update the client.

## Settings screens

Register a component with `client.addSettingsScreen({ id, title, icon, Component })` in
`index.client.tsx`. Your plugin's page in **Plugins** then shows your first screen inline. When you register several screens, the settings page shows
one tab per screen, labeled with its `title` and `icon`, in registration order. With one screen there
are no tabs. The page header shows your manifest `name`, or your plugin ID when you leave `name`
out; it never includes a screen title. `id` is unique within the installation; `icon` is any [icon](#icons) form. Registration returns an
idempotent remover, and plugin teardown removes remaining screens.

Call `client.openSettings(id)` or a Command Center callback's `openSettings(id)` to open one
of your own screens. Each installation has its own values and route, even when several hosts
install the same plugin.

The component receives `PluginSurfaceProps`. Older apps pass no `navigation` to settings screens, so
hide the actions that need it when it is absent. Paseo owns the header, back navigation, safe areas,
scrolling, and the centered settings column. Compact windows push a full-screen detail; wide
windows keep the settings sidebar. Render content inside that frame using React Native components.
A disabled or removed plugin leaves an unavailable screen with working Back navigation.

### Named UI components

Import settings components from `@getpaseo/plugin/client/ui`. They work with your own state and RPCs;
no form wrapper or storage binding is required.

```tsx
import { useState } from "react";
import { SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";

export function DisplaySettings() {
  const [visible, setVisible] = useState(true);
  return (
    <SettingsSection title="Display">
      <SettingsCard>
        <SettingsSwitch label="Show metadata" value={visible} onValueChange={setVisible} />
      </SettingsCard>
    </SettingsSection>
  );
}
```

| Component         | Props and behavior                                                                                                                       |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `SettingsSection` | Required `title`, `children`; optional `info` tooltip, `trailing` content, `testID`. Own section spacing and headings.                   |
| `SettingsCard`    | `children`, optional `testID`. Owns the card surface and dividers between direct children. Give mapped rows stable React keys.           |
| `SettingsRow`     | Required `label`; optional `hint`, `error`, `children`, `testID`. Wrap any custom control or content.                                    |
| `SettingsSwitch`  | Row props plus required `value: boolean`, `onValueChange`; optional `disabled`.                                                          |
| `SettingsSelect`  | Row props plus required string `value`, `options: { label, value }[]`, `onValueChange`; optional `disabled`. Uses Paseo's adaptive menu. |
| `SettingsInput`   | Row props plus required `onChangeText`; optional `initialValue`, `placeholder`, `disabled`, `secureTextEntry`, `ref`.                    |
| `SettingsAction`  | Row props plus required `actionLabel`, `onPress`; optional `disabled`.                                                                   |

`SettingsInput` owns in-progress text. `initialValue` seeds it when mounted. Its ref exposes
`focus()`, `blur()`, `getText()`, and `replaceText(text)` for explicit programmatic changes.
Keep draft text outside persisted values until the user saves. Custom previews and controls
can sit beside or inside these components.

### Persisted values

Define a settings document in `shared/`:

```ts
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const preferences = defineSettings({
  id: "display",
  scope: "host",
  version: 1,
  schema: z.object({ showMetadata: z.boolean().default(true) }),
});
```

Register it in `index.server.ts` before returning cleanup. The returned handle lets server code
read the document and react to changes. A screen using its own data can remain client-only.

```ts
export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(preferences);

  settings.subscribe((next) => {
    if (next.status === "ready") {
      console.log("Settings changed", next.revision);
    }
  });

  return () => {};
}
```

| Definition field               | Contract                                                                                                                                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                           | Lowercase identifier matching `[a-z][a-z0-9_-]*`; unique within the installation.                                                                                                               |
| `scope`                        | Required `"host"` or `"device"`. Host documents are shared by authorized clients. Device documents stay on this device, keyed by installation and settings ID; use them for layout preferences. |
| `version`                      | Required positive integer describing the schema, independent of the write revision.                                                                                                             |
| `schema`                       | Zod schema for JSON values. Supply defaults so parsing `{}` produces a complete document.                                                                                                       |
| `migrate(values, fromVersion)` | Optional synchronous or asynchronous conversion from an older stored version. Its output must pass the current schema.                                                                          |

Pass the device definition directly to `useSettings` in a client component. No registration is needed. `server.registerSettings` accepts only host definitions. Passing a device definition prevents the plugin from loading.

Call `useSettings(preferences)` in any contributed component. It returns a discriminated state:

| `status`  | Available data                                                           |
| --------- | ------------------------------------------------------------------------ |
| `loading` | Read is pending; do not render default values as though they were saved. |
| `ready`   | Typed `values` and an opaque `revision`.                                 |
| `invalid` | `error` and `revision`; stored data is preserved.                        |
| `error`   | `error` from the read/connection.                                        |

The server handle exposes `read()` and `subscribe()`. `read()` returns the same `ready` or
`invalid` state as the client hook, including the opaque revision. `subscribe()` returns a cleanup
function and receives a new `ready` state after a successful save, reset, or migration. Invalid
writes and revision conflicts do not notify subscribers. Listener failures are logged without
turning a committed write into a failed save.

```ts
const current = await settings.read();
if (current.status === "ready") {
  // Use current.values and current.revision.
}
```

Every state also exposes `saving`, `saveError`, and these actions:

- `save(values, revision): Promise<boolean>` validates and saves a complete document. Returns
  `false` and sets `saveError` on validation, conflict, or transport failure; it does not throw.
- `reset(): Promise<boolean>` explicitly replaces the document with schema defaults, using the
  revision loaded by the hook. It can recover invalid stored data.
- `reload(): Promise<void>` clears the save error and reads again. Your component owns its draft;
  reloading does not discard that draft automatically.

For an immediate toggle, pass `{ ...settings.values, showMetadata }` and `settings.revision`
to `save`. For a draft editor, capture both the values and revision when opening it. Keep that
revision until a save succeeds or the user discards the draft. A stale revision rejects the
save, preserving both the draft and the newer saved values.

Writes are atomic and validated on the host. Connected clients receive updates without reloading
the plugin. Values survive daemon restart, plugin reload, disable, and updates. Removing an
installation deletes its settings. Reinstalling that ID starts from defaults.

A missing document uses schema defaults. Invalid data, failed migrations, and unsupported newer
versions produce `invalid` without silently resetting the file. Successful migrations persist
the new version once. These documents are ordinary host-side JSON, not a credential vault.
Settings RPCs use the existing `daemon.manage` permission for plugin execution.

See the complete [settings example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/settings)
for immediate controls, a draft editor with validation, custom content, and Command Center navigation.

## Workspace panels

Register workspace panels with `addWorkspacePanel` and agent panels with `addAgentPanel`.
Both receive the same panel contract as [file panels](#file-panels).

`client/review.tsx`:

```tsx
import { type PluginAgentPanelProps, useAgent, useWorkspace } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { Text, View } from "react-native";

export function ReviewPanel({ theme, layout, workspaceId, params }: PluginAgentPanelProps) {
  const workspaceName = useWorkspace(workspaceId, (workspace) => workspace.name);
  const agent = useAgent(params.agentId, ({ id, title }) => ({ id, title }));
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: layout.compact ? 16 : 24,
        backgroundColor: theme.colors.surface0,
      },
      title: { color: theme.colors.foreground },
      detail: { color: theme.colors.foregroundMuted },
    }),
    [theme, layout.compact],
  );
  return (
    <View style={styles.screen}>
      <Text style={styles.title}>{workspaceName}</Text>
      <Text style={styles.detail}>{agent?.title ?? agent?.id}</Text>
    </View>
  );
}
```

`index.client.tsx`:

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ReviewPanel } from "./client/review";

export default function contribute(client: PluginClientContext) {
  client.addAgentPanel({
    id: "review",
    title: "Review",
    icon: "Scan",
    locations: ["workspace", "explorer"],
    Component: ReviewPanel,
  });
  return () => {};
}
```

`addWorkspacePanel` and `addAgentPanel` fields:

| Field       | Required | Meaning                                                                                                                                         |
| ----------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | Yes      | Plugin-local panel ID.                                                                                                                          |
| `title`     | Yes      | Workspace-tab title.                                                                                                                            |
| `icon`      | Yes      | Lucide name, `{ svg }`, or component. See [Icons](#icons).                                                                                      |
| `locations` | No       | `workspace` and/or `explorer`. Defaults to `workspace`.                                                                                         |
| `minWidth`  | No       | Positive finite minimum width in px when shown in desktop Explorer. Ignored on mobile overlays and capped so the main workspace keeps >= 360px. |
| `params`    | No       | Zod schema validating flat `string \| number \| undefined` caller inputs (`agentId` is added by the host for `addAgentPanel`).                  |
| `identity`  | No       | `(params) => string` coalescing key. Tabs with the same key reuse one tab; omit for one tab per workspace (or per `agentId`).                   |
| `Component` | Yes      | React Native component receiving `PluginWorkspacePanelProps<Params>` or `PluginAgentPanelProps<ExtraParams>`.                                   |

Every panel receives `PluginPanelProps<Params>` with `theme`, `host`, `layout`, `navigation`,
`openScreen`, `workspaceId`, read-only `params`, `revision`, and `tab`:

- **`params`** are caller-sent, read-only inputs and retargeting hints validated by the panel's `params` schema. Workspace panels default to `{}`; agent panels always include required `agentId: string` alongside any schema fields. Panels whose `params` schema rejects `{}` are omitted from parameterless UI tab launchers.
- **`identity(params)`** controls tab coalescing. When omitted, a workspace panel keeps one tab per workspace and an agent panel keeps one tab per `agentId`. When provided, tabs with the same key coalesce and different keys open separate tabs; any param excluded from `identity(params)` acts as a retargeting hint.
- **`revision`** increments every time `workspaceLayout.open` delivers or re-sends `params` to the same tab (with `"reveal"` or `"background"`), including an identical request.
- **`tab.state`** is panel-owned, opaque persisted JSON (never passed to `workspaceLayout.open`), preserved across in-place `params` updates, `revision` bumps, and app reloads. `tab.id` is the tab's ID in the [workspace layout](#workspace-layout). It requires Paseo 0.19.0 or later.
- **`openScreen({ screenId, params })`** opens one of this plugin's screens on the panel's host; unknown screen IDs throw. `openScreen` on panels requires a Paseo app newer than 0.19.1; set [`requirements.app`](#requirements) or check `typeof openScreen === "function"` on older apps.

```tsx
const prParams = z.object({
  prNumber: z.number(),
  commentId: z.string().optional(), // excluded from identity -> retargeting hint
});

client.addWorkspacePanel({
  id: "pr",
  title: "Pull Request",
  icon: "GitPullRequest",
  params: prParams,
  identity: (p) => String(p.prNumber),
  Component({ params, revision, tab }) {
    // params is Readonly<{ prNumber: number; commentId?: string }>
    return null;
  },
});
```

`tab.setModified(boolean)` marks unsaved work and asks before closing. `tab.setTitle(title)` overrides
this tab's title while the panel is mounted; pass `null` or `""` to reset to the panel's static
`title` (use `tab.setTitle?.(title)` when supporting older apps). `tab.state` is opaque
persisted JSON, initially `undefined`; `tab.setState(value)` replaces it. Each tab owns its state.
Paseo stores it without interpreting it. Validate it with `useTabState(tab, schema, defaultState)`:

```tsx
const schema = z.object({ view: z.enum(["preview", "source"]) });
const [state, setState] = useTabState(tab, schema, { view: "preview" });
// Missing or invalid persisted state returns the default.
// In an event handler, call setState({ view: "source" }).
```

Import `useTabState` from `@getpaseo/plugin/client` and `z` from `zod`. The setter replaces the
entire JSON value. State survives tab restoration and app reloads.

`tab` is a new object when the value of `tab.state` changes, so a component that reads `tab.state` renders again after a write that changes it. Writing a value equal to the current primitive state does not. `tab.setModified`, `tab.setTitle`, and `tab.setState` never change, so you can destructure them (`const { setTitle } = tab`) and list them as effect dependencies without re-running the effect on a state write.

The unified props, `addAgentPanel`, and `useTabState` require Paseo 0.13.0 or later.

**Deprecated until removal after 2027-04-23:** the 0.12 panel `context` and flat `agentId` props,
`addWorkspacePanel({ context: "workspace" })`, and `addWorkspacePanel({ context: "agent" })`
continue to work. Omit workspace `context`, register agent panels with `addAgentPanel`, and read
`params.agentId`.

Read cached state with `useWorkspace(workspaceId, selector)` and `useAgent(params.agentId, selector)`. A selector is required. Paseo compares its result shallowly, so selecting `{ name, status }` does not re-render when unrelated fields change. Select every field the component renders in one call; do not select the whole snapshot.

Both hooks return `null` when the record is unavailable. Otherwise they run synchronously against normalized client state. Snapshot DTOs and their nested values are deeply readonly and frozen at runtime. Do not call plugin RPC to discover the current workspace or agent. Fetch optional or vendor-specific enrichment after the component renders.

Workspace snapshot fields:

| Field                | Type                                                                           |
| -------------------- | ------------------------------------------------------------------------------ |
| `id`                 | `string`                                                                       |
| `projectId`          | `string \| null`                                                               |
| `projectDisplayName` | `string \| null`                                                               |
| `projectRootPath`    | `string \| null`                                                               |
| `directory`          | `string`                                                                       |
| `projectKind`        | `"git" \| "non_git" \| "directory" \| null`                                    |
| `kind`               | `"directory" \| "local_checkout" \| "checkout" \| "worktree"`                  |
| `name`               | `string`                                                                       |
| `title`              | `string \| null`                                                               |
| `status`             | `"needs_input" \| "failed" \| "running" \| "waiting" \| "attention" \| "done"` |
| `statusEnteredAt`    | ISO timestamp or `null`                                                        |
| `archivingAt`        | ISO timestamp or `null`                                                        |
| `diffStat`           | `{ additions: number; deletions: number } \| null`                             |
| `parentWorkspace`    | `WorkspaceRef \| null`                                                         |
| `metadata`           | `Readonly<Record<string, JsonValue>>`                                          |

A workspace can belong to no project. Its `project` ref and `project*` fields are then `null`.

Agent snapshot fields:

| Field                | Type                                                           |
| -------------------- | -------------------------------------------------------------- |
| `id`                 | `string`                                                       |
| `workspaceId`        | `string`                                                       |
| `provider`           | `string`                                                       |
| `status`             | `"initializing" \| "idle" \| "running" \| "error" \| "closed"` |
| `backgroundWork`     | `{ count: number }`                                            |
| `background`         | `boolean`                                                      |
| `createdAt`          | ISO timestamp                                                  |
| `updatedAt`          | ISO timestamp                                                  |
| `lastActivityAt`     | ISO timestamp                                                  |
| `title`              | `string \| null`                                               |
| `cwd`                | `string`                                                       |
| `model`              | `string \| null`                                               |
| `currentModeId`      | `string \| null`                                               |
| `thinkingOptionId`   | `string \| null`                                               |
| `requiresAttention`  | `boolean`                                                      |
| `attentionReason`    | `"finished" \| "error" \| "permission" \| null`                |
| `parentAgentId`      | `string \| null`                                               |
| `labels`             | `Record<string, string>`                                       |
| `metadata`           | `Readonly<Record<string, JsonValue>>`                          |
| `lastUsage`          | `Readonly<AgentUsage> \| null`                                 |
| `sessionMetrics`     | `readonly Readonly<AgentMetric>[]`                             |
| `pendingPermissions` | `readonly AgentPermissionRequest[]`, readonly at every level   |

`backgroundWork.count` is the number of shells and monitors the agent left running after its turn,
and `0` when none are live. An agent can be `idle` with `attentionReason: "finished"` while that
work still runs, so combine the fields the way your plugin needs:

```tsx
const busy = useAgent(
  agentId,
  (agent) => agent.status === "running" || agent.backgroundWork.count > 0,
);
if (busy === null) return null; // The agent is unavailable.
```

To list or stop the work itself, use
[`paseo.agents.ref(id).backgroundWork`](/docs/reference/sdk#agent-handle).

`background` is `true` for a [background agent](/docs/sdk/agents-and-workspaces#run-a-helper-as-a-background-agent),
a helper hidden from tabs, lists and attention. It is fixed when the agent is created. An agent in a
background workspace reads `false` unless it was created as a background agent; read the
workspace's own `background` for that. `backgroundWork` and `background` require Paseo 0.16.0 or
later.

`lastUsage` holds the token, cost and context window figures the provider reported last. It is `null`
until the provider reports any, and each figure inside it is optional. `sessionMetrics` holds the
provider's own `{ label, value, tone? }` rows, already formatted for display. `pendingPermissions`
holds the requests waiting for an answer; answer one with
[`paseo.agents.ref(id).respondToPermission`](/docs/reference/sdk#agent-handle). Both lists are empty
when there is nothing to show. A pending request is frozen, so copy a list before you sort it or
send it back, as in `updatedPermissions: [...request.suggestions]`. Type a helper that takes one as
`PluginAgentSnapshot["pendingPermissions"][number]`; it accepts an `AgentPermissionRequest` too. These three fields require a Paseo app newer than 0.22.4; older apps
omit them, so set [`requirements.app`](#requirements) or read them with `?.`. Import `AgentUsage`,
`AgentMetric`, `AgentMetricTone`, `AgentPermissionRequest` and `AgentPermissionResponse` from
`@getpaseo/plugin`.

Paseo owns tab focus, splitting, closing, persistence, query state, the API/RPC providers, and the render error boundary. A restored tab whose plugin, panel, context, workspace, or agent is unavailable stays open with an unavailable message instead of crashing the workspace.

## Workspace layout

A plugin reads and arranges the panes and tabs of a workspace on this client through a
`PluginWorkspaceLayout` handle. Arranging is not navigating: no method changes the screen the user
is on. To show the workspace after you arrange it, call `navigation.openWorkspace({ workspaceId })`
from a component. Requires Paseo 0.19.0 or later.

| Where you are                                               | How to get the handle                                  |
| ----------------------------------------------------------- | ------------------------------------------------------ |
| A component                                                 | `useWorkspaceLayout(workspaceId)`                      |
| A workspace or agent command (Command Center or slash)      | `workspaceLayout` in the context, bound to `workspace` |
| Other client code, such as a header button or composer pill | `client.workspaceLayout(workspaceId)`                  |

Each of them returns the same handle for the same workspace.

This command opens an agent's chat on the left and a review panel on the right:

```ts
client.addCommandCenterItem({
  id: "review-layout",
  title: "Review layout",
  icon: "Columns2",
  context: "agent",
  onSelect({ workspaceLayout, agent }) {
    const chat = workspaceLayout.open({ panelId: "paseo/agent", params: { agentId: agent.id } });
    workspaceLayout.open(
      { panelId: "review", params: { agentId: agent.id } },
      {
        // `paneId` is null when a phone shows the chat over the workspace: nothing to split.
        placement: chat.paneId
          ? { type: "split", paneId: chat.paneId, side: "right", size: 0.4 }
          : undefined,
      },
    );
  },
});
```

The [workspace layout example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/workspace-layout)
has this command, a `/aside` slash command, and an outline panel that follows the focused file.

### Open and arrange tabs

| Method                                    | Effect                                                                                                   |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `open(target, options?)`                  | Opens a registered panel and returns `{ tabId, paneId }`.                                                |
| `focus(tabId)`                            | Shows and focuses an open tab.                                                                           |
| `close(tabId)`                            | Does what the tab's close button does.                                                                   |
| `move(tabId, placement)`                  | Moves an open tab and returns `{ tabId, paneId }`. A move into a hidden Explorer leaves it hidden.       |
| `closePane(paneId)`                       | Closes a main pane and its tabs, or hides the Explorer. It does nothing when only one main pane is left. |
| `explorer.show()`, `.hide()`, `.toggle()` | Shows or hides the Explorer.                                                                             |

`close` and `closePane` ask the same questions as the close buttons and have the same effects.
For example, closing a terminal tab kills the terminal. `focus`, `close`, and `closePane` do nothing
when no tab or pane has the id.

A `target` is `{ panelId, params? }`. `params` must be a flat record of `string`, finite `number`,
or `undefined` values (validated against the panel's registered Zod schema; invalid params throw
`Panel "<id>" does not accept these params`). By default, `open` reveals: if a tab of the same panel
and `identity` key is open, Paseo focuses it where it is, updates its `params` in place, preserves
`tab.state`, and increments `revision`. `placement` only decides where a tab that is not open yet
goes. To move an open tab, call `move`.

| `placement`                              | Where the tab goes                                                                                                                                                                      |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ type: "focused" }`                    | The default: the focused pane, or the panel's first location if it is not allowed there.                                                                                                |
| `{ type: "pane", paneId }`               | That pane.                                                                                                                                                                              |
| `{ type: "beside" }`                     | The side pane. Paseo creates it on first use.                                                                                                                                           |
| `{ type: "split", paneId, side, size? }` | A new pane on the `left`, `right`, `top`, or `bottom` of `paneId`. `size` is its share of the space `paneId` had, 0.1 to 0.9. Without `size`, the split is sized as one made in the UI. |
| `{ type: "explorer" }`                   | The Explorer.                                                                                                                                                                           |

| `intent`       | Effect                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------- |
| `"reveal"`     | The default. Reuses an open tab, shows it, and focuses it.                                |
| `"background"` | Reuses or adds a tab without taking focus.                                                |
| `"new"`        | Adds a tab. For agents, terminals, browsers, Changes, and Files it behaves as `"reveal"`. |

`open` throws when the panel is not registered, the panel rejects the params, the panel does not
allow the placement, the pane does not exist, or the pane cannot be split any further. `move` throws
for the same placement errors and for a tab that is not open. Your own panels are registered after
the entry function returns, so call `open` from a callback or a component.

Every method that changes the layout throws `PluginWorkspaceUnavailableError` when this client does
not know the workspace on the plugin's host. That includes the time before the host's workspaces
have loaded.

### Panel IDs

A panel ID is `<pluginId>/<panelId>`. A bare ID means your own panel. Reads always return the
qualified form. Without a `params` schema, a workspace panel accepts `{}` and an agent panel accepts
`{ agentId }`; with `params`, the panel accepts the schema's flat fields (plus `agentId` for agent
panels).

Paseo's own panels use the `paseo` namespace:

| Panel ID             | Shows                        | Params                           | Locations           |
| -------------------- | ---------------------------- | -------------------------------- | ------------------- |
| `paseo/agent`        | An agent's chat              | `{ agentId }`                    | workspace, explorer |
| `paseo/subagent`     | A provider's subagent        | `{ parentAgentId, subagentId }`  | workspace, explorer |
| `paseo/terminal`     | A terminal                   | `{ terminalId }`                 | workspace, explorer |
| `paseo/browser`      | A browser tab                | `{ browserId }`                  | workspace           |
| `paseo/file`         | A file                       | `{ path, lineStart?, lineEnd? }` | workspace, explorer |
| `paseo/diff`         | The working diff             | none                             | workspace, explorer |
| `paseo/commit-diff`  | The diff of one commit       | `{ sha }`                        | workspace, explorer |
| `paseo/pull-request` | The workspace's pull request | none                             | workspace, explorer |
| `paseo/changes`      | The Changes tree             | none                             | explorer            |
| `paseo/files`        | The file tree                | `{ reveal? }`                    | explorer            |

- `path` is relative to the workspace directory, or absolute. `lineEnd` needs `lineStart` and must
  not be smaller than it.
- `reveal` is a path inside the workspace to expand and select. It is relative and has no `..`.
  Reads do not return it.
- `paseo/new_tab`, `paseo/draft`, and `paseo/setup` appear in reads. `open` cannot open them.

### Read the layout

`get()` returns the current state:

| Field           | Meaning                                                                                                                                  |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `panes`         | Visible panes in reading order: `{ id, kind, tabIds, activeTabId }`. `kind` is `main` or `explorer`. The Explorer is listed while shown. |
| `tabs`          | Every open tab, including tabs of a hidden Explorer: `{ id, paneId, panelId, params, locations, title, modified }`.                      |
| `focusedPaneId` | The focused main pane. The Explorer never takes focus; read its `activeTabId` for what it shows.                                         |
| `focusedTabId`  | The active tab of the focused pane, or the tab shown over the workspace on a phone.                                                      |
| `explorer`      | `{ visible }`.                                                                                                                           |

For a workspace this client does not know, `get()` returns empty lists, `null` IDs, and a hidden
Explorer. `get()` returns the same object until the layout changes. `subscribe(listener)` calls
`listener({ type: "changed" })` after it changes and returns the unsubscribe function. Paseo
releases the subscriptions that are left when the plugin stops.

In a component, pass `useWorkspaceLayout` a selector. The component re-renders when the selection
changes, compared shallowly:

```tsx
const path = useWorkspaceLayout(workspaceId, (state) => {
  const focused = state.tabs.find((tab) => tab.id === state.focusedTabId);
  return focused?.panelId === "paseo/file" ? String(focused.params.path) : null;
});
```

A panel finds its own tab with `tab.id`, for example `workspaceLayout.close(tab.id)`.

### Phones and touch tablets

Phones and touch tablets show one main pane, so `pane`, `beside`, and `split` mean that pane. The
same code works on every layout without a check.

On a phone:

- A file, a subagent, or a child agent's chat opened into the main pane shows over the workspace.
  Its `paneId` is `null`.
- The Explorer covers the screen. The app has one Explorer overlay and one agent list, over
  whichever workspace is on screen.

For a workspace that is not on screen, layout commands change that workspace's layout and do not
open or close what is on screen. Tabs are still selected inside it. `close` and `closePane` still
ask the user first, as in the UI.

- After `navigation.openWorkspace` on a phone, the Explorer is closed, and the tab you opened is
  selected inside it. Call `explorer.show()` once the workspace is on screen, for example from a
  command the user runs there.
- On a phone, `get().explorer.visible` reports the app's one overlay, whichever workspace is on
  screen.

### Arrange what you create

Create everything first. Then arrange it with no `await` between the layout calls, so the user
cannot change the layout halfway.

```ts
async onSelect({ paseo, workspace, workspaceLayout }) {
  const ref = paseo.workspaces.ref(workspace.id);
  const [agent, terminal] = await Promise.all([
    ref.agents.create({ config: { provider: "codex/gpt-5.5" }, prompt: "Run the tests" }),
    ref.terminals.create({ name: "tests" }),
  ]);
  workspaceLayout.open({ panelId: "paseo/agent", params: { agentId: agent.id } });
  const tests = workspaceLayout.open({ panelId: "paseo/terminal", params: { terminalId: terminal.id } });
  workspaceLayout.move(tests.tabId, { type: "beside" });
},
```

Paseo adds a tab by itself for a new terminal and for a new agent that has no parent. That can
happen before your `open` runs, and `open` leaves an open tab where it is. Call `move` to put such a
tab in its place. A child agent, created with `parent`, gets no tab by itself.

## File panels

Register a component that renders a file as the body of its file tab. Your component receives a
handle to the file on the selected host, including remote hosts. It reads the file, shows its own
loading state, and writes the file when the user edits it. The tab shows a dot while your panel
reports unsaved changes.

```tsx
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { PdfPanel } from "./client/pdf-panel";

export default function contribute(client: PluginClientContext) {
  return client.addFilePanel({
    id: "pdf",
    title: "PDF",
    icon: "FileText",
    files: { extensions: ["pdf"] },
    Component: PdfPanel,
  });
}
```

`addFilePanel` takes a `PluginFilePanelContribution` and returns an idempotent cleanup function.
Paseo also removes the registration when the client entry is unloaded.

| Field       | Required | Meaning                                                                                                                                         |
| ----------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`        | Yes      | Plugin-local ID matching `^[a-z][a-z0-9-]*$`.                                                                                                   |
| `title`     | Yes      | Non-empty label in the picker, the Open with menu, and Settings → Chat & panes → Files.                                                         |
| `icon`      | Yes      | Lucide name, `{ svg }`, or component. See [Icons](#icons).                                                                                      |
| `files`     | Yes      | `{ extensions: readonly string[]; filenames?: readonly string[] }`.                                                                             |
| `minWidth`  | No       | Positive finite minimum width in px when shown in desktop Explorer. Ignored on mobile overlays and capped so the main workspace keeps >= 360px. |
| `Component` | Yes      | Component receiving `PluginFilePanelProps`.                                                                                                     |

Extensions have no leading dot and match without case sensitivity. Filenames match the exact
basename, including case. Selectors contain no paths, globs, or wildcards. Use `extensions: []`
for a filename-only selector. At least one extension or filename is required.

### File panel props

`PluginFilePanelProps` includes the common `theme`, `host`, `layout`, and optional `navigation`
props described under [Theme and layout](#theme-and-layout), plus:

| Prop          | Type                                     | Meaning                                                                                                                                                                                                                                               |
| ------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaceId` | `string`                                 | Workspace containing the file tab.                                                                                                                                                                                                                    |
| `params`      | `PluginFilePanelParams`                  | Read-only `path`, `lineStart?`, and `lineEnd?` from the opener.                                                                                                                                                                                       |
| `revision`    | `number`                                 | Increments each time params are re-sent to this tab, even for the same line.                                                                                                                                                                          |
| `file`        | `PluginFile`                             | File capability resolved from `params.path`, stable while the tab shows this file.                                                                                                                                                                    |
| `tab`         | `PluginTab`                              | `setModified`, `setTitle`, opaque persisted `state`, and `setState`. See [Workspace panels](#workspace-panels).                                                                                                                                       |
| `openScreen`  | `(input: PluginOpenScreenInput) => void` | Opens one of this plugin's screens on the panel's host: `{ screenId, params? }`. Unknown screen IDs throw. Requires a Paseo app newer than 0.19.1; set [`requirements.app`](#requirements) or check `typeof openScreen === "function"` on older apps. |

Paseo mounts your panel once it knows the file exists and its size, without reading it. The
`file` object is stable, and its stat fields hold the latest version Paseo knows. Read them while
rendering; changing them does not re-render your panel. A `watch` listener, or a re-render from
`useFileText`, `useFileBytes`, or `useFileUrl`, is how your panel learns they changed:

| Member                           | Meaning                                                                                     |
| -------------------------------- | ------------------------------------------------------------------------------------------- |
| `path`, `name`, `extension`      | Absolute path on the host, basename, and lowercase extension without the dot (or `""`).     |
| `size`, `modifiedAt`, `mimeType` | Size in bytes, modification timestamp, and host-reported MIME type.                         |
| `readText()`                     | Reads the file as UTF-8. A byte order mark is dropped and written back by `writeText`.      |
| `readBytes()`                    | Reads the file's bytes.                                                                     |
| `url()`                          | A local `blob:` (web) or `file:` (native) URL of the current bytes, for `DocumentFrame`.    |
| `writeText(text, options?)`      | Writes UTF-8 text if the file has not changed on disk since this handle last read or wrote. |
| `writeBytes(bytes, options?)`    | The same for bytes.                                                                         |
| `watch(listener)`                | Calls `listener(event)` with a `PluginFileEvent`; returns the unsubscribe function.         |

A `PluginFileEvent` is `{ type: "changed" }` or `{ type: "deleted" }`. Switch on `type`; later
versions may add fields. Your panel stays mounted when the file is deleted. `watch` reports
`{ type: "deleted" }` once a read confirms the file is gone, so a program that removes the file and
writes it back reports only `{ type: "changed" }`. A deleted file that comes back reports
`{ type: "changed" }`.

A write rejects with `PluginFileConflictError` when the file changed on disk after the handle's
last read or write. Pass `{ force: true }` to write anyway. A write rejects with
`PluginFileDeletedError` when the file is gone, with or without `force`. The handle's own writes do not notify
its watchers. Paseo owns the URL from `url()`: it stays valid until a URL for a newer version
resolves or the tab closes. Do not build daemon URLs from `file.path`; local URLs also work when
the daemon is remote.

### Read the file

Most panels read through a hook. Each hook reads when mounted, re-reads when the file changes on
disk, and keeps the current value during a re-read:

| Hook                 | Ready state                              |
| -------------------- | ---------------------------------------- |
| `useFileText(file)`  | `{ status: "ready", text: string }`      |
| `useFileBytes(file)` | `{ status: "ready", bytes: Uint8Array }` |
| `useFileUrl(file)`   | `{ status: "ready", url: string }`       |

Each also returns `{ status: "loading" }` before the first read and `{ status: "error", error }`
when a read fails. For a deleted file, `error` is a `PluginFileDeletedError`. Show `Loading` from `@getpaseo/plugin/client/ui` until
your content is on screen; it fills the panel, so render it over content that is still laying out.

```tsx
import { type PluginFilePanelProps, useFileUrl } from "@getpaseo/plugin/client";
import { DocumentFrame, Loading } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";

export function PdfPanel({ file, theme }: PluginFilePanelProps) {
  const url = useFileUrl(file);
  if (url.status === "loading") return <Loading />;
  if (url.status === "error") {
    return <Text style={{ color: theme.colors.statusDanger }}>{url.error.message}</Text>;
  }
  return <DocumentFrame url={url.url} testID="pdf-panel" />;
}
```

### Edit the file

A hook's re-read adopts the version on disk, so the next write overwrites whatever changed there.
A panel that holds unsaved edits reads with `readText()` once, then handles `watch` itself:

1. Read with `file.readText()` and show the text.
2. On each edit, call `tab.setModified(true)` and write with `file.writeText(text)`, debounced.
3. When the write resolves and no newer edit is pending, call `tab.setModified(false)`.
4. On `{ type: "changed" }` with nothing unsaved, read again. With unsaved edits, show a conflict
   and let the user reload or overwrite with `{ force: true }`.
5. On `PluginFileConflictError`, show the same conflict.
6. On `{ type: "deleted" }` or `PluginFileDeletedError`, tell the user the file is gone.

Write pending edits before the component unmounts: opening the tab with another panel or closing
the tab unmounts it. Paseo asks before closing a tab whose panel reports unsaved changes. The
[Markdown panel](https://github.com/getpaseo/paseo/tree/main/plugin-examples/markdown-panel)
example implements these steps.

### Selection and Open with

A plugin panel is a candidate for every file its selector matches, text or binary. The built-in
panels require the host's file kind: Markdown, HTML, and **Source** open text files; Image opens
images. The Markdown and HTML panels each have a Preview and a Source view of the file, switched
in their toolbar. **Source**, Paseo's editor, is the built-in panel for text files that no other
built-in panel claims; it is never offered beside another built-in panel. Candidates are ordered:
the built-in panel that claims the file, then plugin panels in host catalog order, then Source
when no other built-in claims the file.

A remembered association selects its panel when that panel is available on the current host.
Otherwise Paseo opens the first candidate. When a plugin panel is among several candidates and no
association applies, Paseo asks once per tab open, over the panel it already opened. A file with
one candidate never asks. With a Markdown plugin installed, the picker offers **Markdown — Paseo**
and **Rich Markdown — markdown-panel**. A plugin that claims a text extension no built-in panel
claims competes with Source, so its first open asks; a plugin that alone claims a binary file
opens without asking.

**Don't ask me again** remembers the choice on this device for the extension. When a candidate
matches an exact filename, the choice applies to that basename instead. An unavailable association
is ignored on that host and retained for hosts where its panel is installed.

Users choose a panel three ways: the picker on first open, **Open with…** in the tab menu, and
**Settings → Chat & panes → Files** (shown when a plugin registers a file panel). Open with switches the current tab and wins over the remembered association
for this tab until it is retargeted; its **Always use** remembers the shown panel. Opening a file
at a line, from a link or a search result, switches the tab to its built-in panel, which shows the
line in its Source view. Files with no candidate show **Binary preview unavailable**; binary files
have no Source panel.

### DocumentFrame

Import `DocumentFrame` from `@getpaseo/plugin/client/ui` to display a local file URL from
`file.url()` or `useFileUrl`:

| Prop     | Required | Meaning                                                                          |
| -------- | -------- | -------------------------------------------------------------------------------- |
| `url`    | Yes      | Local file URL; `blob:` on web or `file:` on native. Other schemes are rejected. |
| `testID` | No       | Test identifier for the frame.                                                   |

Web inspects the local URL’s media type before mounting the iframe. PDF uses the browser’s PDF
viewer without a sandbox; every other type, including HTML and unknown types, keeps a full sandbox
with no scripts or same-origin access. Native uses a WebView with JavaScript, storage, and further
navigation disabled. Where the platform cannot show the document inline, such as a PDF on Android,
`DocumentFrame` shows a message naming the file type instead, so render it on every platform.

Inline PDF rendering needs a daemon from Paseo 0.13.0 or later; older daemons report PDFs as
`application/octet-stream`.

### Version requirement and examples

File panels, `DocumentFrame`, and `Loading` require Paseo 0.13.0 or later. Declare
`"requirements": { "paseo": ">=0.13.0" }` in `paseo-plugin.json`. Both daemon and app check the
[version requirement](#requirements); older apps skip the client bundle before evaluation.
Writing with `writeBytes` needs a daemon from Paseo 0.13.0 or later.

Complete directory examples:

- [PDF panel](https://github.com/getpaseo/paseo/tree/main/plugin-examples/pdf-panel): `useFileUrl` with `Loading` and `DocumentFrame`.
- [Markdown panel](https://github.com/getpaseo/paseo/tree/main/plugin-examples/markdown-panel): a bundled CodeMirror editor that reads once, saves with `writeText`, and resolves conflicts, with read-only native text.

## HtmlFrame {#htmlframe}

Import `HtmlFrame` from `@getpaseo/plugin/client/ui` to run agent-written or third-party HTML in an
isolated frame on every platform. It is for any surface, not only file panels.

```tsx
import { HtmlFrame, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";

const ref = useRef<HtmlFrameHandle>(null);
<HtmlFrame
  ref={ref}
  html={html}
  csp={{ resourceDomains: ["https://cdn.jsdelivr.net/npm/"] }}
  onMessage={(message) => console.log(message)}
/>;
```

| Prop                  | Meaning                                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `html`                | A document or a fragment. Paseo puts a doctype, the policy, a viewport and a bootstrap script before it.                                 |
| `csp.resourceDomains` | Origins for scripts, styles, images, fonts and media: `https://host[:port][/path/]`, optional leading `*.`.                              |
| `csp.connectDomains`  | Origins for fetch, XHR, WebSocket and EventSource: `https://…` or `wss://…`. Default none.                                               |
| `autoHeight`          | `{ min, max }` in px (default `{ min: 80, max: 1400 }`), or `false` to use `height`. Use `fill` or a fixed `height` for `100vh` layouts. |
| `height`, `fill`      | A fixed height (when `autoHeight` is omitted or `false`, or starting height with `autoHeight`), or fill the parent (`flex: 1`).          |
| `scrollEnabled`       | Scroll inside the frame. Default off when auto-sizing (on if the content outgrows `max`), on otherwise.                                  |
| `active`              | `false` unmounts the frame on web and native and keeps a placeholder of the last height.                                                 |
| `onContentHeight`     | Receives `{ height }` in px, before clamping.                                                                                            |
| `onMessage`           | Every JSON value the page posts with `window.parent.postMessage(value, "*")`.                                                            |
| `onError`             | Receives a discriminated `HtmlFrameErrorEvent` (`type`: `"csp"`, `"script"`, `"message"`, `"navigation"`, or `"load"`) with `message`.   |
| `onLoad`, `testID`    | Load callback and test identifier.                                                                                                       |

`ref.postMessage(value)` delivers a JSON value to the page as a `message` event whose `source` is
`window.parent`. Both directions allow 4 MB per message. A message posted before the page loads is
held until it has, but the page may register its listener later, so have the page announce itself
first.

The page cannot use storage, cookies, popups, forms, downloads or navigation, and has no network
beyond the `csp` origins. It sees `document.documentElement.dataset.paseoPlatform` set to `"ios"`,
`"android"` or `"web"`. Only `https` and `wss` origins are accepted; wildcard-only, scheme-only,
`http`, IP-address and quoted entries are dropped and reported through `onError` (`type: "csp"`). A
page that navigates itself cannot be stopped before the request on web: on web the frame is replaced
with an empty page, queued messages are dropped, and `onError` reports `type: "navigation"`; on
native the navigation is refused. Anything the page can read inside the frame, it can send to an
origin in `connectDomains`, so list only origins the user approved.

**Version requirement:** Apps older than 0.20.0 do not export `HtmlFrame`
(it is `undefined`). Check `if (HtmlFrame)` to fall back on older apps, or set
`requirements.app` (or `requirements.paseo`) to `>=0.20.0` in `paseo-plugin.json`.

## Command Center items

Open the Command Center with **⌘K** on macOS or **Ctrl+K** on Windows and Linux, then search for the item title.

Register an action and open a panel from the callback:

```tsx
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const refreshReview = defineRpc({
  name: "review.refresh",
  permissions: ["workspace.write"],
  input: z.object({ agentId: z.string(), scope: z.string().optional() }),
  output: z.object({ refreshed: z.boolean() }),
});

client.addCommandCenterItem({
  id: "open-review",
  title: "Open review",
  icon: "Scan",
  keywords: ["inspect"],
  context: "agent",
  async onSelect({ paseo, rpc, workspace, agent, workspaceLayout }) {
    await paseo.workspaces.ref(workspace.id).setTitle(`Review ${agent.id}`);
    await rpc(refreshReview, { agentId: agent.id });
    workspaceLayout.open({ panelId: "review", params: { agentId: agent.id } });
  },
});
```

`addCommandCenterItem` fields:

| Field      | Required         | Meaning                                                                                                                           |
| ---------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `id`       | Yes              | Plugin-local item ID.                                                                                                             |
| `action`   | No               | The ID of one of the plugin's [actions](#actions). The row takes its title, icon, and context from the action and shows its keys. |
| `title`    | Without `action` | Search result title.                                                                                                              |
| `icon`     | Without `action` | Lucide name, `{ svg }`, or component. See [Icons](#icons).                                                                        |
| `keywords` | No               | Additional Command Center search terms.                                                                                           |
| `context`  | Without `action` | `global`, `workspace`, or `agent`.                                                                                                |
| `onSelect` | Without `action` | Client-side callback for the matching context.                                                                                    |

Global items appear on the installation's selected host. Workspace items appear only when that host has an active cached workspace. Agent items appear only when the focused workspace tab is an agent or an agent-context plugin panel whose cached record belongs to that workspace. Missing context removes the item rather than calling the plugin to discover it.

Every callback receives:

| Field                  | Context             | Meaning                                                                                 |
| ---------------------- | ------------------- | --------------------------------------------------------------------------------------- |
| `context`              | All                 | Matching discriminator.                                                                 |
| `paseo`                | All                 | Selected host's existing `PaseoApi`.                                                    |
| `rpc(contract, input)` | All                 | Typed call to this installation's daemon-side plugin handler.                           |
| `openScreen(input)`    | All                 | Opens one of this plugin's registered screens: `{ screenId, params? }`.                 |
| `workspace`            | Workspace and agent | Synchronous workspace snapshot.                                                         |
| `agent`                | Agent               | Synchronous matching agent snapshot.                                                    |
| `workspaceLayout`      | Workspace and agent | The [panes and tabs](#workspace-layout) of `workspace`. Requires Paseo 0.19.0 or later. |

Unknown screen and panel IDs fail visibly. Use `paseo` for normal workspace, agent, provider, and daemon-config operations. Use `rpc` for plugin-specific filesystem, credential, vendor, or daemon-local work.

**Deprecated until removal after 2027-05-01:** `openPanel(id, options?)`, on the command contexts and
on `client`, continues to work. Open the panel through the [workspace layout](#workspace-layout) instead.

## Actions and keyboard shortcuts {#actions}

An action is something the user can do with keys or from the Command Center. Add it with
`addAction`, give it keys with `addKeybinding`, and handle it in a mounted component with
`useActionHandler`. Settings → Shortcuts lists the plugin's actions under the plugin's name, and
the user can change their keys there. Requires a Paseo app newer than 0.19.2. Set
[`requirements.app`](#requirements) to `>0.19.2`.

```tsx
import {
  type PluginClientContext,
  useActionHandler,
  useActionScope,
} from "@getpaseo/plugin/client";
import { Shortcut } from "@getpaseo/plugin/client/ui";

export default function contribute(client: PluginClientContext) {
  client.addAction({
    id: "open",
    title: "Open Inbox",
    icon: "Inbox",
    context: "global",
    run: ({ openScreen }) => openScreen({ screenId: "inbox" }),
  });
  client.addAction({ id: "decision.next", title: "Next decision", context: "global" });
  client.addAction({ id: "decision.submit", title: "Submit decision", context: "global" });

  client.addKeybinding({ action: "open", combo: "Mod+Shift+I" });
  client.addKeybinding({ action: "decision.next", combo: "J", when: { scope: "list" } });
  client.addKeybinding({
    action: "decision.submit",
    combo: "Mod+Enter",
    when: { scope: "decision" },
  });

  client.addCommandCenterItem({ id: "open-inbox", action: "open", keywords: ["decisions"] });
  return () => {};
}

function DecisionPanel() {
  const [submitted, setSubmitted] = useState(false);
  useActionScope("decision");
  useActionHandler("decision.submit", () => setSubmitted(true), { enabled: !submitted });
  return (
    <Pressable onPress={() => setSubmitted(true)}>
      <Text>Submit decision</Text>
      <Shortcut action="decision.submit" />
    </Pressable>
  );
}

function DecisionList({ decisions, active }: { decisions: string[]; active: boolean }) {
  const [index, setIndex] = useState(0);
  const list = useActionScope("list", { active });
  useActionHandler("decision.next", () => setIndex((current) => (current + 1) % decisions.length), {
    scope: list,
  });
  return <Text>{decisions[index]}</Text>;
}
```

The [shortcuts example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/shortcuts)
has a screen with two lists and a search field, a popover with its own list, and a panel that
opens in two panes.

### Add an action

`addAction` fields:

| Field     | Required | Meaning                                                                                                                                           |
| --------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`      | Yes      | Plugin-local ID: lowercase words joined by dots, such as `open` or `decision.next`. Keep it across versions.                                      |
| `title`   | Yes      | The action's name in Settings → Shortcuts and on its Command Center rows. Accepts [runtime translations](#runtime-translations).                  |
| `icon`    | No       | Lucide name, `{ svg }`, or component, shown on its Command Center rows. See [Icons](#icons).                                                      |
| `context` | Yes      | `global`, `workspace`, or `agent`. It decides which command context `run` receives, as for [Command Center items](#command-center-items).         |
| `run`     | No       | Runs when the user triggers the action and no mounted handler takes it. Without `run`, the action does something only while a handler is mounted. |

A global action runs on one installation of the plugin. Paseo uses the installation on the active
host. If that host does not have the plugin, Paseo uses the host where the user last used the
plugin, then the first online host. A workspace or agent action runs only on the active host, and
only when that host has an active workspace or a focused agent.

A plugin installed on two hosts shows each action once in Settings → Shortcuts. When one host
goes offline, the action runs on the other.

### Bind keys

`addKeybinding` fields:

| Field        | Required | Meaning                                                                                                                                                                                       |
| ------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `action`     | Yes      | The ID of an action this plugin added.                                                                                                                                                        |
| `combo`      | Yes      | The keys, such as `Mod+Shift+I`, `J`, or `G I` for G then I. `Mod` is Cmd on macOS and Ctrl on Windows and Linux.                                                                             |
| `id`         | No       | The ID that Settings saves the user's keys under. The first binding of an action defaults to the action's ID. A second binding of the same action must pass its own. Keep it across versions. |
| `when.scope` | No       | The keys work only while a mounted component has this scope active. See [Handle an action](#handle-an-action).                                                                                |

The modifiers are `Mod`, `Cmd`, `Ctrl`, `Alt`, and `Shift`, joined to the key with `+`. A combo
without `Mod`, `Cmd`, `Ctrl`, or `Alt` does nothing while the user types in a text field or a
terminal, or while the Command Center is open. The key types its letter instead.

### Handle an action

Import `useActionScope` and `useActionHandler` from `@getpaseo/plugin/client`.

`useActionScope(name, { active })` activates a scope while the component is mounted and `active`
is `true`. `active` defaults to `true`. It returns a handle for `useActionHandler`.

`useActionHandler(action, handler, { enabled, scope })` lets the component take the action:

- `handler` receives `{ action }`. It takes the action when it returns nothing or a promise.
- Return `{ handled: false }`, synchronously, to leave the action to the next handler, and then
  to `run`.
- `enabled: false` leaves the action to the next handler.
- `scope` ties the handler to a scope from `useActionScope`, so it runs only while that scope is
  active. Without it, the handler belongs to the screen, panel, or popover that the component is
  in. Pass `null` to keep the handler off.

Scopes and handlers in a screen, panel, or popover are active only while it is:

- a screen while it is the open route;
- a panel while its pane is focused;
- a popover while it is open.

Sidebar items and views, settings screens, composer pills, and timeline items are not screens,
panels, or popovers, and Paseo activates no scope for them. Handle actions in a screen, panel, or
popover, or give the action a `run`.

When several active handlers can take an action, the handler of the most recently activated scope
runs. A popover opened over a screen therefore takes the keys while it is open, and the screen gets
them back when it closes. Two lists on one screen each activate the same scope name, and only the
list whose `active` is `true` takes the keys. Pass each list's scope to its handler as `scope`, as
`DecisionList` does above.

A dialog, a menu, or the Command Center hides the scopes and handlers beneath it while it is open,
and the action's `run` still runs. Scopes that a component activates inside a [Modal](#modal) stay
active.

An action ID that the plugin did not add throws at render.

### Show the keys

`<Shortcut action="decision.submit" />` from `@getpaseo/plugin/client/ui` draws the action's keys
as Paseo draws its own shortcut badges. It shows the user's keys after they change them in
Settings. It renders nothing when the action has no keys, or when the device has no hardware
keyboard.

### Run an action from the Command Center

`addCommandCenterItem({ id, action, keywords })` adds a Command Center row that runs one of the
plugin's actions. The row takes its title, icon, and context from the action and shows its keys.
An item with `action` has no `title`, `icon`, `context`, or `onSelect`.

## Slash commands

Register a command that runs in the Paseo client when the user submits `/name args` from the
message composer. The text is never sent to the agent:

```ts
client.addSlashCommand({
  name: "review",
  description: "Run the review bot",
  argumentHint: "[scope]",
  context: "agent",
  async onSubmit({ args, agent, rpc, workspaceLayout }) {
    await rpc(refreshReview, { agentId: agent.id, scope: args });
    workspaceLayout.open({ panelId: "review", params: { agentId: agent.id } });
  },
});
```

| Field          | Required | Meaning                                        |
| -------------- | -------- | ---------------------------------------------- |
| `name`         | Yes      | Command name without the leading slash.        |
| `description`  | Yes      | Composer autocomplete description.             |
| `argumentHint` | Yes      | Short usage hint shown after the command name. |
| `context`      | Yes      | `"workspace"` or `"agent"`.                    |
| `onSubmit`     | Yes      | Client callback for the matching context.      |

`onSubmit` receives the matching Command Center callback context plus `args`. For `/review src`,
`args` is `"src"`; Paseo trims only the remainder's leading and trailing whitespace and leaves
parsing to the plugin. Paseo owns the autocomplete row, input clearing, and the error toast. It
does not wait for `onSubmit` or show a pending state; use a composer pill or panel for that.

Precedence is built-in client commands, plugin commands, then provider commands. A lower-precedence
collision is omitted. Built-in aliases also reserve their names. The first plugin in stable catalog
order wins a collision between plugins. Commands do not run while the composer has attachments.

## Markdown matchers

Register a matcher to make text in Markdown pressable, such as `INC-4821` in an agent's reply.
It applies to the Markdown of the host the plugin is installed on: agent messages, plans and
questions, Markdown file previews, the pull request panel, and your own
[`<Markdown>`](#markdown). See the [Markdown matcher example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/markdown-matcher).

```ts
client.addMarkdownMatcher({
  id: "incident",
  pattern: /\bINC-\d{3,8}\b/,
  style: { color: "statusWarning", backgroundColor: "surface2" },
  onPress({ match, context, openScreen }) {
    openScreen({ screenId: "incident", params: { incident: match.text, from: context } });
  },
});
```

| Field     | Required | Meaning                                                                         |
| --------- | -------- | ------------------------------------------------------------------------------- |
| `id`      | Yes      | Unique within the plugin. Lowercase letters, digits, `-`; starts with a letter. |
| `pattern` | Yes      | A `RegExp` within the [limits below](#matcher-patterns).                        |
| `style`   | No       | `color`, `backgroundColor` and `underline`. Omit it to look like a link.        |
| `onPress` | Yes      | Called with the press context. May return a promise.                            |

`addMarkdownMatcher` returns a remover.

### Where matches appear

- A matcher reads prose only. It skips inline code, code blocks, links, images and math, and a
  match cannot cross formatting such as `ENG-**12**`.
- Paseo's own links win, such as URLs, file paths and `#123` references.
- When two matchers match the same text, the plugin that sorts first by plugin ID wins, then the
  matcher registered first. Register the narrower pattern first.
- The matched text alone decides which matcher owns a match, so lookarounds do not tell two
  matchers apart. With `(?<=@)INC-\d+` registered before `INC-\d+`, the first also handles and
  styles a plain `INC-1`.
- A match at the end of a reply that is still streaming ignores presses until more text arrives.
- Long-press and right-click open no link menu on a match.

### Match style

Without `style`, a match looks like a link. Any `style` removes the link color and underline:
the match takes the surrounding text color, plus only what you set.

`color` and `backgroundColor` take [theme color names](#theme-and-layout), such as `accent` or
`statusWarning`, so they follow the user's theme. `underline` is a boolean.

### Press context

`onPress` receives `match.text` and the same context as a
[Command Center item](#command-center-items), chosen by where the text is shown:

| `context`     | Where the text is                                   | Adds                                    |
| ------------- | --------------------------------------------------- | --------------------------------------- |
| `"agent"`     | An agent's chat                                     | `workspace`, `agent`, `workspaceLayout` |
| `"workspace"` | A workspace view, such as a file preview            | `workspace`, `workspaceLayout`          |
| `"global"`    | A plugin screen or sidebar view outside a workspace | Nothing                                 |

[`<Markdown workspace>`](#markdown) takes its place from the workspace it names, wherever it is
drawn: the context is `"workspace"` for that workspace, or `"agent"` when the surrounding agent
belongs to it. A `WorkspaceRef` on another host uses that host's matchers.

`openScreen` and `openSettings` first close the popover, modal, sheet or compact sidebar that the
match is in.

Check `context` before you read `workspace` or `agent`. To open a URL, call
[`openExternalUrl`](#external-links-and-workspace-browsers) directly in `onPress`. If `onPress`
throws or rejects, Paseo shows the error message in a toast.

### Matcher patterns

The same pattern runs on web, desktop, iOS and Android, so it can use only what they all read
alike and can match quickly. Registration throws for anything else, and the message says what to
change.

|            | Supported                                                                                                              | Not supported                                                                |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Flags      | `i` for ASCII letters, `g` (ignored)                                                                                   | `m`, `s`, `u`, `v`, `y`, `d`                                                 |
| Characters | Literals, `\d`, `\w`, classes such as `[A-Z0-9_-]`                                                                     | `.`, `\s`, `\D`, `\W`, `\S`, `[^…]`, `\p{…}`                                 |
| Boundaries | `\b`, `\B`, and a lookahead or lookbehind of one character or class, such as `(?<![\w-])`                              | `^`, `$`, longer lookarounds                                                 |
| Repeats    | `?`, `*`, `+` and `{n,m}` on a character or class, counts up to 64. `?`, `{n}` and `{n,m}` on a group, counts up to 16 | Lazy repeats, `*`, `+` or `{n,}` on a group, a repeated group inside another |
| Groups     | `(…)` and `(?:…)`, with up to 32 alternatives in the pattern                                                           | Backreferences, empty alternatives, a pattern that can match empty text      |

To keep matching fast:

- Start with `\b`, a lookbehind or a fixed character: `\bENG-\d+`, not `\d+-ENG`.
- Do not let an unlimited repeat run into text it can also match: `\b\w+\d+` is rejected.
- After a leading `\b` or `\B`, start with something that is always a word character or never
  one: `\b[A-Z]`, not `\b[A-Z.]`.

Apps released before Markdown matchers have no `addMarkdownMatcher`. Set
[`requirements.app`](#requirements) to a release that has it, or check
`client.addMarkdownMatcher` before you call it.

## Header buttons

Try the [button example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/buttons) for
actions, menus, custom icons and content, and visibility updates in both the header and composer.
It switches one header button between modes; additional actions use a named Tools menu.

`client.addHeaderButton({ id, workspaceId, button })` adds a button before the built-in actions on
the workspace header's right side. It returns a registration with `update(patch)` and `remove()`.

```tsx
const review = client.addHeaderButton({
  id: "review",
  workspaceId,
  button: {
    title: "Open review",
    icon: "Scan",
    label: "Review",
    behavior: {
      kind: "action",
      onPress() {
        client.workspaceLayout(workspaceId).open({ panelId: "review" });
      },
    },
  },
});

review.update({ label: "Review · 3" });
review.update({ visible: false });
review.update({ visible: true });
review.remove();
```

Omit `label` for an icon-only header button. Menus and popovers show a chevron on wide layouts.
Paseo moves excess contributions into a shared overflow menu. On phones and narrow windows the
header has no room for plugin buttons, so each one is a row of the workspace menu (`···`), with its
icon and title; its menus and popovers open as pages of that sheet. Placement and overflow are host
decisions.

## Composer items

`client.addComposerItem({ id, Component })` puts a component in the composer: the agent composer,
the draft composer for a new agent, and the composer on the New workspace screen. `useComposer()`
reads and changes what the composer configures, and `Toggle`, `Select` and `Action` from
`@getpaseo/plugin/client/ui` draw the controls.

```tsx
import { useComposer, type PluginClientContext } from "@getpaseo/plugin/client";
import { Action, Select, Toggle } from "@getpaseo/plugin/client/ui";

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
      onPress={() => composer.insertText("- [ ] Tests\n- [ ] Docs\n")}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addComposerItem({ id: "review-flag", Component: ReviewFlag });
  client.addComposerItem({ id: "checklist", Component: Checklist });
  return () => {};
}
```

`useComposer()` returns the composer the item sits in:

| Field or command                                    | Meaning                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context`                                           | `"agent"` for a running agent, `"draft"` for a new agent in a workspace, `"new-workspace"` for the New workspace screen.                                                                                                                                                                                  |
| `prompt`, `setPrompt(text)`, `insertText(text)`     | The prompt. `insertText` replaces the selection or inserts at the cursor.                                                                                                                                                                                                                                 |
| `focus(options?)`                                   | Puts the cursor in this composer, ready to type, and resolves when it is there. `selection: { start, end }` places the cursor or selects text, as offsets into `prompt` clamped to its length; omit it to keep the cursor where it is. See [focus a composer](#focus-a-composer).                         |
| `attachments`, `addAttachment`, `removeAttachment`  | Items from [your own attachment sources](#add-a-composer-attachment-source). Attachments from other plugins and Paseo's own are not listed.                                                                                                                                                               |
| `agent.provider`, `model`, `mode`, `thinking`       | What the agent runs with, or what the draft will create.                                                                                                                                                                                                                                                  |
| `agent.options`                                     | The provider options in effect, defaults included. In a draft: the options the agent will be created with, including your changes.                                                                                                                                                                        |
| `agent.metadata`                                    | The agent's [metadata](#metadata). In New workspace, the first agent's.                                                                                                                                                                                                                                   |
| `setProvider`, `setModel`, `setMode`, `setThinking` | Return promises. `setProvider` resets the model like the provider picker. It rejects on `context: "agent"`, which keeps its provider, and for a provider the host does not offer. `setModel` and `setThinking` pass the value on as given; on a running agent the provider's refusal rejects the promise. |
| `setOptions(patch)`, `setMetadata(patch)`           | Top-level keys replace; `null` removes the key. Metadata set in a draft is sent when the agent is created and cleared once the prompt is sent.                                                                                                                                                            |

The same call does the same thing in every composer; a plugin does not choose a composer's
implementation. `setMetadata` on a running agent needs a host that supports metadata. On an older
host the promise rejects with "Update the host to use metadata."

`Toggle` takes `value` and `onValueChange({ value })`. `Select` takes `value`, `options` (`{ value, label,
description? }`) and `onValueChange({ value })`. `Action` takes `onPress(event)`. All three take `title`,
`icon` (a [Lucide name, SVG or component](#icons)) and `disabled`. A callback may return a promise:
the control stays disabled until it settles, and Paseo shows a rejection to the user as an error
toast, the way it does for its own controls. Paseo owns where each control sits: inline in the
toolbar when the composer has room, and a row in the composer's overflow sheet when it does not,
which is always the case on a phone. A `Select` opens its list in place of the sheet row. A
`Component` that renders something other than these controls draws it where its item is placed; in
the overflow sheet that is the sheet.

Each command acts on the composer's state when it runs, not on the render that created your
callback, so `await composer.setProvider("codex")` followed by `await composer.setModel("gpt")`
changes both. A command's promise resolves once the change has taken effect, and `composer.agent`
shows it on the next render.

While the New workspace screen creates the workspace and its agent, the composer is locked. Your
controls render disabled, `setPrompt` and `insertText` throw, and the agent commands reject with
"The composer is locked while the agent is being created." `composer.agent.options` and
`composer.agent.metadata` are frozen copies; change them through `setOptions` and `setMetadata`.

Paseo measures what an item renders in the toolbar to decide what fits, so an item that renders
nothing takes no room and adds no overflow button. On wide composers the item stays mounted while
it is in the overflow, and the overflow sheet mounts a second instance while it is open, so keep
effects safe to run twice. On a phone an item mounts only while the overflow sheet is open.

The [composer controls example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/composer-controls)
registers a `Select`, two `Toggle`s (one writes a provider option) and an `Action`, plus an
Explorer panel and a Command Center item that reach a composer by reference.

### Focus a composer

`insertText` and `setPrompt` do not move the cursor. Call `focus()` after them so the user can keep
typing:

```tsx
composer.insertText("- [ ] Tests\n");
await composer.focus();
```

`await composer.focus({ selection: { start: 0, end: composer.prompt.length } })` selects the prompt.

You do not need to know where the user is. On a running agent's composer, Paseo navigates to the
agent's tab or workspace when it is not on screen, closes a phone's agent list or Explorer panel
that covers it, and moves focus to the agent's pane, then focuses the input. When the input is
already on screen and focused in its pane, `focus()` only puts the cursor there. Every composer also
closes the sheets, menus, pickers and image previews it opened over itself first, such as the
controls sheet that holds your items on a phone. A phone opens its keyboard.

`focus()` rejects when the composer cannot take focus: the agent was archived, its composer did not
come on screen within 15 seconds, or the input refused focus, as it does on a phone while dictation
is running. When calls overlap, the latest one decides where the cursor goes and the earlier ones
settle with it. A rejected promise returned from a button's `onPress` or a Command Center item's
`onSelect` shows the user an error toast.

Drafts and the New workspace composer are only reachable from an item inside them, so `focus()` does
not navigate to them. It works while the composer is on screen, and rejects with "The composer is
not on screen." when the user has already moved on. A locked composer accepts focus.

### Reach a composer by reference

A running agent has a composer whether or not its tab is open. `useComposers(selector)` in any plugin
component, `composers(selector)` on every command context, and `client.composers(selector)` on the
client context return the same `PluginComposer` that `useComposer()` gives an item, for an agent you
name or for the focused one. Use `client.composers` in a callback that receives no context, such as a
[pill's `onPress`](#composer-pills):

```tsx
import { useComposers, type PluginClientContext } from "@getpaseo/plugin/client";

function InsertChecklist() {
  const [focused] = useComposers({ focused: true });
  return (
    <Pressable disabled={!focused} onPress={() => focused?.insertText("- [ ] Tests\n")}>
      <Text>Insert checklist</Text>
    </Pressable>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "tools",
    title: "Tools",
    icon: "ListChecks",
    locations: ["explorer"],
    Component: InsertChecklist,
  });
  client.addCommandCenterItem({
    id: "mark-for-review",
    title: "Mark for review",
    icon: "Flag",
    context: "agent",
    async onSelect({ agent, composers }) {
      for (const composer of composers({ agentId: agent.id })) {
        await composer.setMetadata({ "review.needsReview": true });
      }
    },
  });
  return () => {};
}
```

| Selector            | Result                                                                                                                                                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ agentId }`       | The composer of that agent on this host. Empty for an agent that is unknown or archived.                                                                                                                                                                                                     |
| `{ focused: true }` | The composer of the agent the Command Center hands to agent items: the focused agent tab of the workspace on screen. Empty when the screen is not a workspace, such as a plugin screen or New workspace, or when the focused tab is not an agent. It follows focus as the user changes tabs. |

The result is always an array, empty or with one composer, so the same code reads either selector.
`useComposers` re-renders when a composer changes. A composer from `composers()` is the state at the
call; call `composers()` again for the next state.

The commands are those of [`useComposer()`](#composer-items), with these differences for a composer
you reach from outside:

- `insertText` inserts at the cursor while the agent's composer is on screen. While it is not, for
  example when the user is in another workspace, it appends to the agent's saved prompt, and the text
  is in the input when the user returns. `setPrompt` replaces the saved prompt the same way.
- A running agent's composer is never locked.
- `setProvider` rejects, as it does inside the agent's own composer.
- `setModel` and `setThinking` send the value to the provider unchecked. A value the provider refuses
  rejects with the provider's message. `model` and `thinking` read what the model picker
  shows at that moment: until the provider's catalog loads that is the id the agent reports or was
  created with, which may be an alias, and once it loads the catalog's own id.
- `focus()` reveals the composer first, as [described above](#focus-a-composer).
- Drafts and the New workspace screen are not addressable by reference. Only an item inside one
  reaches its composer, through `useComposer()`.

## New workspace items

`client.addNewWorkspaceItem({ id, Component })` puts a field on the New workspace screen, beside
the project, host and branch pickers. `useNewWorkspace()` reads and changes what the screen will
create, and `Combobox`, `Select`, `Toggle` and `Action` from `@getpaseo/plugin/client/ui` draw the
fields. On desktop an item is a badge in the setup row; on a phone it is a full-width field.

```tsx
import { useNewWorkspace, useRpc, type PluginClientContext } from "@getpaseo/plugin/client";
import { Combobox } from "@getpaseo/plugin/client/ui";
import { searchIssuesRpc } from "../shared/issues";

function IssueField() {
  const newWorkspace = useNewWorkspace();
  const searchIssues = useRpc(searchIssuesRpc);
  const issueId = newWorkspace.metadata["issues.id"];
  return (
    <Combobox
      title="Issue"
      icon="CircleDot"
      value={typeof issueId === "string" ? { id: issueId, label: issueId } : null}
      search={async ({ query }) => (await searchIssues({ query })).issues}
      onSelect={async ({ item }) => {
        await newWorkspace.setBranch(item.branch);
        await newWorkspace.setMetadata({ "issues.id": item.id });
      }}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addNewWorkspaceItem({ id: "issue", Component: IssueField });
  return () => {};
}
```

`useNewWorkspace()` returns the setup the item sits in:

| Field or command            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host`, `project`           | The user's choices, `{ id, label }` and `{ id, name } \| null`. Read-only: an item cannot switch host or project.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `isolation`, `setIsolation` | `"local"` or `"worktree"`. **Existing worktree** reads `"local"`, since the workspace is a local one at the worktree's directory, and `setIsolation` leaves it. A project that cannot make worktrees reads `"local"`, and `setIsolation("worktree")` rejects.                                                                                                                                                                                                                                                                         |
| `baseRef`, `setBaseRef`     | What a new worktree starts from: `{ type: "branch", name }`, `{ type: "change-request", number }`, or `null` until the default is known. A branch's `name` is the exact ref creation uses, such as `refs/remotes/origin/main`, so `setBaseRef(newWorkspace.baseRef)` changes nothing. `setBaseRef` takes any ref the Base picker offers, or a bare branch name, which Paseo resolves as it does anywhere else. The new worktree branches off it, and the Branches list switches to Branch off. It rejects while no project is chosen. |
| `branch`, `setBranch`       | The name of the branch a new worktree is created on. `null` lets Paseo pick one. It is kept while isolation is local or the base is a change request, and it names the new branch of any worktree that cuts one, from the default base or a chosen branch. It does not apply to a worktree that checks out an existing branch or change request.                                                                                                                                                                                      |
| `metadata`, `setMetadata`   | The created workspace's [metadata](#metadata), not the first agent's. Top-level keys replace; `null` removes a key. Rejects on a host that does not support metadata with "Update the host to use metadata."                                                                                                                                                                                                                                                                                                                          |

Commands follow the [composer item](#composer-items) rules: each one acts on the screen's state
when it runs, so `await newWorkspace.setBranch(name)` followed by `newWorkspace.setMetadata(patch)`
changes both, and its promise resolves once the change has taken effect. A command works from your component's first effect, including a mount effect. Payloads are JSON values.
Your items are mounted for one project on one host. When the user changes either, Paseo remounts them and clears `branch` and `metadata`, so state and `Combobox` results for the previous project do not carry over; an item that sets up in a mount effect sets up again for the new project. A command called after its project or host has been left, such as the end of a lookup the user abandoned by switching, rejects with "The New workspace screen moved to another project or host; this item belongs to the previous one." and changes nothing; the items mounted for the new project are not affected.
`host`, `project`, `baseRef` and `metadata` are frozen. While the screen creates the workspace it is locked: your fields render
disabled and every command rejects with "The New workspace screen is locked while the workspace is
being created." A callback that returns a promise keeps the control disabled until it settles, and a
rejection reaches the user as an error toast.

`Combobox` is a field with a searchable list whose results come from your code:

| Prop       | Meaning                                                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `value`    | `{ id, label, description? } \| null`, what the field shows. It need not be among the search results, so it can show a choice made earlier.                                           |
| `search`   | `({ query }) => Promise<Item[]>`. Called with `""` when the list opens and again, debounced, as the user types. Each `Item` is `{ id, label, description? }` plus any fields you add. |
| `onSelect` | `({ item }) => void \| Promise<void>`. `item` is the object `search` returned.                                                                                                        |

Paseo shows "Searching…" while a search runs, "Search failed" with the error message when it
rejects, and an empty state for no results. It keeps the previous results while a newer search runs
and ignores a search that a newer one replaced, so `search` needs no cancellation of its own.
`Combobox` takes the same `title`, `icon` and `disabled` as the other controls, and draws as a row
with a list in the composer's overflow sheet too.

The [New workspace issues example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/new-workspace-issues)
searches a fixed issue list from a daemon handler and sets the branch and metadata from the choice.

## Composer pills

The track above the composer shows pills alongside Tasks and Subagents and keeps its space whether or not it has pills, so adding and removing pills does not move the transcript.

### Declarative composer pills {#declarative-composer-pills}

`client.addComposerPillItem({ id, title, Component })` mounts `Component` for each visible agent tab on the plugin's host and returns a cleanup function. Use it when a pill derives from reactive plugin state or per-agent queries without registering per agent ahead of time.

`Component` receives `PluginComposerPillItemProps`:

| Field                     | Meaning                                                                                           |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `theme`, `host`, `layout` | As in `PluginScreenProps`.                                                                        |
| `workspaceId`, `agentId`  | The tab's workspace and agent IDs.                                                                |
| `navigation`              | As in `PluginScreenProps`. Opening a target closes the pill's popover. Older apps pass none.      |
| `openScreen(input)`       | Opens one of this plugin's screens: `{ screenId, params? }`. Unknown screen IDs throw.            |
| `openPopover(Content)`    | Opens `Content` anchored above the pressed pill on wide layouts and as a bottom sheet on compact. |

`Content` receives `PluginComposerPillPopoverProps`: `PluginPopoverProps` (`theme`, `host`, `layout`, `navigation`, `close()`, and `openScreen(input)`) plus the pill's `workspaceId` and `agentId`. A component typed `ComponentType<PluginPopoverProps>` still works; type it `PluginComposerPillPopoverProps` to read the IDs. Older apps pass neither ID, so both are `undefined` there. Before you publish a plugin that reads them, raise the app minimum to `>=0.20.0`: `requirements.app` if the manifest has it, otherwise `requirements.paseo` (see [requirements](#requirements)). Opening a screen, agent, workspace, or browser closes the popover. Like all plugin popovers, `Content` receives a raw bounded canvas with no host scroll wrapper or outer padding: supply your own padding and use `ScrollView` from `@getpaseo/plugin/client/ui` for scrollable bodies so the same layout works in desktop popovers and mobile bottom sheets.

Render `ComposerPill` from `@getpaseo/plugin/client/ui`, or return `null` when there is nothing to show (returning `null` leaves no gap in the track). An item that throws renders nothing; the rest of the track keeps working.

| Prop       | Meaning                                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `icon`     | Required. Any [icon](#icons) form, drawn at the pill's glyph size.                                                                                            |
| `label`    | Required. Display text shown inside the pill.                                                                                                                 |
| `title`    | Optional. Tooltip and accessible label; defaults to `label`.                                                                                                  |
| `disabled` | Optional. Prevents presses when `true`.                                                                                                                       |
| `onPress`  | Required. `() => void \| Promise<void>`. While a returned promise is pending, the pill shows a spinner and blocks repeat presses; rejections show in a toast. |

```tsx
import type {
  PluginClientContext,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";

function ReviewSummary({ theme, workspaceId, agentId }: PluginComposerPillPopoverProps) {
  return (
    <View style={{ padding: 12 }}>
      <Text style={{ color: theme.colors.foreground }}>
        2 checks passing for {agentId} in {workspaceId}
      </Text>
    </View>
  );
}

function ReviewPill({ workspaceId, agentId, openPopover }: PluginComposerPillItemProps) {
  if (!workspaceId || !agentId) return null;
  return (
    <ComposerPill
      icon="Scan"
      label="Review"
      title="Open review summary"
      onPress={() => openPopover(ReviewSummary)}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  return client.addComposerPillItem({
    id: "review",
    title: "Review summary",
    Component: ReviewPill,
  });
}
```

### Imperative composer pills {#imperative-composer-pills}

`client.addComposerPill({ id, workspaceId, agentId, button })` uses the [button descriptor](#button-descriptor)
and returns `{ update, remove }`. It targets one agent's composer track alongside Tasks and
Subagents. Composer pills always show the icon and `label` (or `title` when `label` is omitted).
Menus and popovers add an upward chevron on every layout, because their surface opens above the
pill; actions show none, so a pill that runs on tap reads differently from one that opens something.

```tsx
const pill = client.addComposerPill({
  id: "review",
  workspaceId,
  agentId,
  button: {
    title: "Open review",
    icon: "Scan",
    label: "Review",
    behavior: {
      kind: "action",
      onPress() {
        client.workspaceLayout(workspaceId).open({ panelId: "review", params: { agentId } });
      },
    },
  },
});
```

A pill's `onPress` receives no arguments. Reach its agent's composer with
[`client.composers`](#reach-a-composer-by-reference):

```tsx
const pill = client.addComposerPill({
  id: "hello",
  workspaceId,
  agentId,
  button: {
    title: "Add HELLO to the composer",
    icon: "Hand",
    label: "Hello",
    behavior: {
      kind: "action",
      async onPress() {
        for (const composer of client.composers({ agentId })) {
          composer.insertText("HELLO");
          await composer.focus();
        }
      },
    },
  },
});
```

For pills that follow the agent directory, use an explicit [owned list subscription](/docs/sdk/providers-and-events#follow-one-agents-status).
The [local plugin example](https://github.com/getpaseo/paseo/blob/main/plugin-examples/local-plugin/client/main.tsx)
replaces registrations on each snapshot and aborts the observation during entry cleanup, including pending bootstrap.

## Button descriptor

These contracts are exported from `@getpaseo/plugin/client`.

| Field      | Required | Meaning                                                                 |
| ---------- | -------- | ----------------------------------------------------------------------- |
| `title`    | Yes      | Non-empty accessible label, tooltip, and sheet title.                   |
| `icon`     | Yes      | Lucide name, `{ svg }`, or `ComponentType<PluginButtonIconProps>`.      |
| `label`    | No       | Non-empty display text. Omit to use the placement's default.            |
| `visible`  | No       | Defaults to `true`. False removes the trigger and its layout space.     |
| `disabled` | No       | Defaults to `false`. Keeps the button visible and prevents interaction. |
| `behavior` | Yes      | One of the three shapes below.                                          |

```tsx
type PluginButtonBehavior =
  | { kind: "action"; onPress(): void | Promise<void> }
  | { kind: "menu"; items: readonly PluginButtonMenuEntry[] }
  | { kind: "popover"; Content: React.ComponentType<PluginButtonContentProps> };
```

An action runs on the client. Paseo marks the button busy until its promise settles, blocks repeated
presses, and shows failures in a toast. A failed action can be retried. Use the client's `paseo` for
ordinary operations and `rpc` for plugin-specific backend work.

Menus and popovers open anchored surfaces on wide layouts and bottom sheets on compact layouts.
The whole trigger opens the surface; there is no split-button behavior.

### Menu entries

A menu contains items and separators. Entry IDs can be any non-empty trimmed string (such as `"D42"` or a UUID) and must be unique within that menu.

```tsx
const behavior: PluginButtonBehavior = {
  kind: "menu",
  items: [
    {
      kind: "item",
      id: "refresh",
      title: "Refresh review",
      icon: "RefreshCw",
      behavior: { kind: "action", onPress: refreshReview },
    },
    { kind: "separator", id: "details-divider" },
    {
      kind: "item",
      id: "details",
      title: "Review details",
      behavior: { kind: "popover", Content: ReviewDetails },
    },
  ],
};
```

An item requires `kind: "item"`, `id`, `title`, and `behavior`. Its optional `icon`, `visible`, and
`disabled` follow the button rules. A separator contains only `kind: "separator"` and `id`.
Paseo removes leading, trailing, and consecutive separators after filtering hidden items.

Items can use all three behaviors. Nested menus open flyouts on wide layouts and pages with back
navigation within the same compact sheet. Custom content pages open on selection, never hover.
Choosing an action closes the menu; opening another page keeps it open.

### Custom icons and popover content

`PluginButtonIconProps` contains `theme`, `host`, `layout`, `size`, `color`, and the target context.
Render a React Native icon or indicator within the supplied size. Paseo bounds the icon slot and
owns all pointer interaction. The icon component can use plugin hooks.

`PluginButtonContentProps` contains `theme`, `host`, `layout`, `navigation`, the target context,
and `close()`. Opening a target through `navigation` closes the popover. Older apps pass no
`navigation`, so hide the actions that need it when it is absent.
Paseo owns anchoring, bounds (`minWidth: 280`, `maxWidth: 420`, `maxHeight: 440` on desktop; 80% max
sheet height with bottom safe-area clearance on compact layouts), and sheet presentation, and hands
your component a raw bounded canvas with no host scroll wrapper or outer padding. Supply your own
padding, and wrap scrollable bodies in `<ScrollView>` or `<FlatList>` from `@getpaseo/plugin/client/ui`
(`Header` + `<ScrollView style={{ flex: 1 }}>` + `Footer` inside `<View style={{ flex: 1, minHeight: 0 }}>`)
so one layout works identically in desktop popovers and mobile bottom sheets. Content can use
`usePaseo`, `useRpc`, `useWorkspace`, `useAgent`, and the installation's React Query cache.

The target context is one of:

```ts
{ context: "workspace", workspaceId: string } // Header button
{ context: "agent", workspaceId: string, agentId: string } // Composer pill
```

### Updates and lifecycle

Each registration belongs to one plugin installation, placement, workspace, and (for pills) agent.
`id` is plugin-local within that target and uses lowercase letters, digits, and hyphens, starting
with a letter. The same ID may be used in different targets or placements. Duplicate registration in
the same target throws.

`update(patch: Partial<PluginButton>)` changes the descriptor in place, preserving identity and
order. When changing `behavior`, supply the complete new behavior object. Invalid updates throw
without changing the existing button. Subscribe to your own model or the client API and call
`update` to publish reactive changes; mutating the original descriptor does not update the UI.

Hiding or disabling a button closes its surface. Updating its behavior also closes the surface,
except when an already-open popover is updated with `kind: "popover"` and the same `Content`
component reference. Hiding preserves the registration, so showing it again restores its position.
It does not cancel an action already in progress.

`remove()` is idempotent. Updates after removal do nothing. Paseo removes outstanding buttons when
the plugin installation is disposed (see [Hosts and lifecycle](#hosts-and-lifecycle)). Return cleanup from the client entry for
your subscriptions, timers, and other resources.

## Use the Paseo SDK

Use `usePaseo()` for ordinary Paseo operations from a surface. It borrows the selected host's existing connection; do not create another client.

`usePaseo()` is your plugin's one Paseo client, the same `client.paseo` your setup receives, in
every surface. Release what you subscribe to in your cleanup; when the plugin is disabled, reloaded,
or removed, or its host goes away, Paseo disposes the client and ends every subscription still open.

```tsx
import { usePaseo } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Text } from "react-native";

function ProjectChanges() {
  const paseo = usePaseo();
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    const observation = paseo.observeEvents(["project.update"]);
    observation.subscribe({ snapshot() {}, update: () => setChanges((count) => count + 1) });
    return () => void observation.release();
  }, [paseo]);
  return <Text>{changes} project changes</Text>;
}
```

```tsx
import { type PluginSurfaceProps, usePaseo } from "@getpaseo/plugin/client";
import { Pressable, Text } from "react-native";

function PullRequestAction({ theme }: PluginSurfaceProps) {
  const paseo = usePaseo();

  async function createReviewWorkspace() {
    const workspace = await paseo.workspaces.create({
      title: "Review PR 42",
      source: {
        kind: "worktree",
        cwd: "/absolute/path/to/repository",
        action: "checkout",
        checkoutSource: { kind: "change_request", forge: "github", number: 42 },
      },
    });
    await workspace.agents.create({
      config: { provider: "codex/gpt-5.5" },
      prompt: "Review PR #42.",
    });
  }

  return (
    <Pressable accessibilityRole="button" onPress={() => void createReviewWorkspace()}>
      <Text style={{ color: theme.colors.foreground }}>Create review workspace</Text>
    </Pressable>
  );
}
```

The returned API covers projects, workspaces, agents, terminals, providers, and daemon config. See the [SDK API reference](/docs/reference/sdk) for its methods. Connection lifecycle methods are intentionally absent because Paseo owns the connection.

To run a helper the user shouldn't see, such as a classifier or summarizer, create it as a [background agent](/docs/sdk/agents-and-workspaces#run-a-helper-as-a-background-agent) in an existing workspace.

To wake or message an agent without interrupting an active turn, call `paseo.agents.ref(agentId).send(message, { activeTurnBehavior: "queue" })`. Without `activeTurnBehavior`, non-agent callers such as plugins default to `"interrupt"`. Older hosts without non-agent queue support reject `{ activeTurnBehavior: "queue" }` with an update-host error even when the agent is idle.

### Discover hosts and target another host

Use `useHosts()` to display configured hosts and `getPaseoClient(serverId)` in an action callback
to run SDK operations on one of them:

```tsx
import { getPaseoClient, useHosts, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useMemo, useState, type ReactElement } from "react";
import { Pressable, Text, View } from "react-native";

export function HostAgents({ theme }: Pick<PluginSurfaceProps, "theme">): ReactElement {
  const hosts = useHosts();
  const textStyle = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  const [result, setResult] = useState("");

  async function listAgents(serverId: string): Promise<void> {
    try {
      const { entries } = await getPaseoClient(serverId).agents.list();
      setResult(`${entries.length} agents`);
    } catch (error) {
      setResult(error instanceof Error ? error.message : String(error));
    }
  }

  const rows = hosts.map((host) => ({
    host,
    onPress() {
      void listAgents(host.serverId);
    },
  }));

  return (
    <View>
      {rows.map(({ host, onPress }) => (
        <Pressable key={host.serverId} accessibilityRole="button" onPress={onPress}>
          <Text style={textStyle}>
            {host.label}: {host.status}
          </Text>
        </Pressable>
      ))}
      <Text style={textStyle}>{result}</Text>
    </View>
  );
}
```

`useHosts(): readonly PluginHostSummary[]` includes offline hosts and updates when hosts,
labels, or statuses change.

| Summary field | Type or values                                               | Meaning                                                      |
| ------------- | ------------------------------------------------------------ | ------------------------------------------------------------ |
| `serverId`    | `string`                                                     | ID to pass to `getPaseoClient`.                              |
| `label`       | `string`                                                     | Host's display name.                                         |
| `status`      | `"idle"`, `"connecting"`, `"online"`, `"offline"`, `"error"` | Current app connection status. SDK calls require `"online"`. |

`getPaseoClient(serverId: string): PaseoApi` borrows the host's authenticated app connection.
Call it in client entry code or callbacks; it opens no socket and does not require the plugin
on the target daemon. Acquire the API when performing an action to use the current connection.

| Event or condition                                                                       | Result and caller action                                                                                                                                        |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unknown host ID                                                                          | Throws `Unknown Paseo host: <id>`; never falls through to another host.                                                                                         |
| Host is not online                                                                       | Throws `Paseo host is disconnected: <id>`, including calls through a retained API. Retry when online.                                                           |
| Same connection reconnects                                                               | Retained APIs remain usable after reconnection; observations resume automatically.                                                                              |
| Connection settings change or the app switches connections, including automatic failover | The old API is released. Call `getPaseoClient(serverId)` again and recreate subscriptions.                                                                      |
| Host is removed                                                                          | Its API is released; the removed ID is unknown.                                                                                                                 |
| `client.dispose()`                                                                       | Releases that API and its observations. A later getter call returns a fresh API over the app connection. Disposing the old API again leaves the new API usable. |
| Originating plugin unloads                                                               | All its borrowed APIs and observations are released, including those targeting other hosts. Retained handles cannot outlive the installation.                   |
| Surface host selection changes                                                           | `usePaseo()` follows the selected host. An explicitly acquired API keeps its original target.                                                                   |

You can also release individual subscriptions through the normal SDK API.

Plugins are trusted app code; cross-host access is intentional. Summaries contain no connection
URLs or credentials, and borrowed APIs provide no connection lifecycle controls. See the
[host agents example](https://github.com/getpaseo/paseo/tree/main/plugin-examples/hosts).

## Add plugin-specific backend behavior

Use plugin RPC only for work that is not a normal Paseo operation: reading a vendor API, accessing daemon-local resources, or keeping credentials off the client.

Define one contract with Zod, handle it in the subprocess, and call it from the surface:

`shared/greeting.ts`:

```ts
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const greeting = defineRpc({
  name: "greeting.create",
  permissions: ["workspace.read"],
  input: z.object({ name: z.string() }),
  output: z.object({ message: z.string() }),
});
```

`client/greeting.tsx`:

```tsx
import { useRpc } from "@getpaseo/plugin/client";
import { greeting } from "../shared/greeting";

export function GreetingButton() {
  const createGreeting = useRpc(greeting);
  // Call createGreeting({ name: "Ada" }) from an event or query.
  return null;
}
```

`server/greeting.ts`:

```ts
import type { RpcInput } from "@getpaseo/plugin";
import { greeting } from "../shared/greeting";

export function createGreeting({ name }: RpcInput<typeof greeting>) {
  return { message: `Hello, ${name}` };
}
```

`index.client.tsx`:

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { GreetingButton } from "./client/greeting";

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "main", title: "Greeting", Component: GreetingButton });
  return () => {};
}
```

`index.server.ts`:

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createGreeting } from "./server/greeting";
import { greeting } from "./shared/greeting";

export default function contribute(server: PluginServerContext) {
  server.handle(greeting, createGreeting);
  return () => {};
}
```

Inputs are parsed once in the plugin process; outputs are parsed once on the client. Send schema inputs from the client and return output-schema inputs from the handler; schema transforms run at the receiving side. RPC names start with a lowercase letter and contain lowercase letters, numbers, dots, hyphens, or underscores. `useRpc()` returns a typed async function. Use TanStack Query for request state, caching, and mutations.

`defineRpc` and `defineSubscription` accept an optional `permissions` field (`DaemonPermission | readonly DaemonPermission[]`). Any listed permission grants access. Omitting `permissions` defaults to `["daemon.manage"]` (Owner-only): Collaborators still see the plugin UI (which requires only `daemon.read`), then get denied on every RPC or subscription unless you declare a permission they hold (such as `["workspace.read"]` or `["workspace.write"]`).

Inside an RPC or subscription handler, `context` carries `{ paseo, account, origin }`:

- `context.paseo` runs with the caller's live permissions (intersected with the session ceiling) and stamps the caller's account. Permission changes and revocations apply immediately, including mid-subscription. It stays valid only until the RPC returns or the subscription is released; later calls on it or any handle obtained from it fail with `Caller-scoped context.paseo cannot be used after its handler returned`.
- `context.account` is the calling `PluginAccount` (`{ id, service, label, permissions, metadata }`).
- `context.origin` is the `PluginCallOrigin` (`{ sessionId?, agentId?, scheduleId?, transport? }`).

Use `context.paseo` for caller-triggered work. Reserve `server.paseo` on `PluginServerContext` for background timers, webhooks, or explicitly privileged work: it runs as the plugin's own `plugin:<id>` service account (`service: true`) with Owner permissions and never stamps human chat attribution.

Backend code can use Node APIs and dependencies installed in the plugin directory. Follow the [SDK event contract](/docs/sdk/providers-and-events) for cleanup and timeline replacements.

## Stream events from the daemon {#subscriptions}

A subscription runs a daemon handler for as long as one client listens and sends that client typed
events. Use it for watchers, tails, and live media; use plugin RPC for a single answer.

Define the contract in `shared/`:

```ts
// shared/diff.ts
import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const diffWatch = defineSubscription({
  name: "diff.watch",
  permissions: ["workspace.read"],
  input: z.object({ cwd: z.string(), from: z.string() }),
  event: z.object({ type: z.literal("changes"), files: z.array(z.string()) }),
});
```

Handle it in `index.server.ts`. The handler receives `push` and an abort `signal` next to `paseo`, and can return a cleanup function:

```ts
server.handle(diffWatch, ({ cwd, from }, { push }) => {
  const watcher = watchChanges(cwd, from, (files) => void push({ type: "changes", files }));
  return () => watcher.close();
});
```

Subscribe from a surface with `useSubscription(contract, input, onEvent)`:

```tsx
const [files, setFiles] = useState<string[]>([]);
const subscription = useSubscription(diffWatch, { cwd, from: "HEAD" }, (event) => {
  setFiles(event.files);
});
if (subscription.status === "error") return <Text>{subscription.error.message}</Text>;
```

Outside React, `client.subscribe` takes the same arguments plus options and returns a remover:

```ts
const stop = client.subscribe(diffWatch, { cwd, from: "HEAD" }, onChanges, { signal });
await stop.ready; // the daemon accepted the subscription
stop(); // or await stop.release()
```

RPCs and subscriptions share one name space; registering the same name for both fails the plugin
load.

### Handler lifetime

| The handler...                                        | Result                                                                                                                                                            |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Throws synchronously, or the input is invalid         | The subscribe call fails with the error. No events are sent.                                                                                                      |
| Returns nothing                                       | The subscription stays open until the client releases it.                                                                                                         |
| Returns a cleanup function                            | The subscription stays open until `signal` aborts, then runs the cleanup once.                                                                                    |
| Returns a promise that resolves to a cleanup function | The subscription stays open until `signal` aborts, then runs the cleanup once. If `signal` already aborted while setup was running, the cleanup runs immediately. |
| Returns a promise that resolves to `undefined`        | The subscription closes.                                                                                                                                          |
| Returns a promise that rejects                        | The subscription closes with the error.                                                                                                                           |

An `async` handler returning `undefined` closes the subscription on resolve, so a handler that performs async setup and should stay open must return its cleanup function instead of `undefined`. Cleanup runs at most once, and errors thrown or rejected by cleanup are logged without crashing the plugin process.

`signal` aborts when the client releases the subscription, unmounts the hook, changes its input,
disconnects, or the plugin stops. Pushes after the abort are dropped. `push` validates the event
against the contract and resolves once the event has left the plugin process; await it in a loop
to pace a producer.

Each subscriber runs its own handler. Paseo does not share one handler between clients and does
not replay missed events: after a reconnect or a plugin reload, mounted surfaces subscribe again and
the handler starts from the beginning. Share an
expensive watcher inside your plugin when several subscribers need it.

`useSubscription` returns a union on `status`:

| Status       | Meaning                                                                                        |
| ------------ | ---------------------------------------------------------------------------------------------- |
| `connecting` | Sent; the daemon has not accepted it yet.                                                      |
| `live`       | The handler is running. Events arrive through `onEvent`.                                       |
| `closed`     | The handler finished.                                                                          |
| `error`      | The subscribe failed, the handler failed, an event failed the contract, or the plugin stopped. |

The hook subscribes again when `input` changes by shallow equality. `onEvent` is always the latest
render's callback, so an inline function does not resubscribe. `client.subscribe` takes
`{ signal, onClosed }`; `onClosed` receives `{ error? }`.

### Bytes

A top-level `Uint8Array` crosses the wire as binary, without JSON or base64. Everything else is
JSON. The rule applies to subscription events, RPC outputs, and RPC inputs. A Node `Buffer` is a
`Uint8Array`.

```ts
export const thumbnail = defineRpc({
  name: "thumbnail.render",
  permissions: ["workspace.read"],
  input: z.object({ path: z.string(), width: z.number() }),
  output: z.instanceof(Uint8Array),
});

// index.server.ts
server.handle(thumbnail, ({ path, width }) => renderPng(path, width));

// client
const renderThumbnail = useRpc(thumbnail);
const png = await renderThumbnail({ path, width }); // Uint8Array
```

Declare bytes with `z.instanceof(Uint8Array)`. An event can be bytes or JSON per push: declare a
union and branch with `event instanceof Uint8Array`. A `Uint8Array` nested in an object fails
validation on the sending side with an error that names the rule; send the bytes as their own
event or RPC value and the metadata as a separate JSON event.

One event or RPC value carries at most 100 MiB less 65 KiB of framing. Push large payloads in
chunks of a few hundred KiB; each `push` waits for the previous one to leave the plugin process.
Uploads from a phone have a lower limit: Android closes the connection when one send exceeds
16 MiB, so split a larger upload into several RPCs.

### Several streams on one subscription

Put a header byte in front of each payload to multiplex streams. Keep the layout in `shared/`, so
the handler and the surface call named functions:

```ts
// shared/media-frames.ts
export const MediaOpcode = { Video: 0x01, Audio: 0x02 } as const;

export function encodeMediaFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(1 + payload.byteLength);
  bytes[0] = opcode;
  bytes.set(payload, 1);
  return bytes;
}

export function decodeMediaFrame(bytes: Uint8Array) {
  return { opcode: bytes[0], payload: bytes.subarray(1) }; // a view, not a copy
}

export const mediaStream = defineSubscription({
  name: "media.stream",
  permissions: ["workspace.read"],
  input: z.object({ source: z.string() }),
  event: z.instanceof(Uint8Array),
});
```

```ts
useSubscription(mediaStream, { source }, (bytes) => {
  const frame = decodeMediaFrame(bytes);
  if (frame.opcode === MediaOpcode.Audio) audio.enqueue(frame.payload);
  else video.draw(frame.payload);
});
```

Events from one subscription arrive in push order, JSON and binary alike.
`plugin-examples/media-stream` streams video and audio this way and uploads a frame back through
an RPC with a `Uint8Array` input; `plugin-examples/diff-watch` watches a working tree.

### Older hosts

Subscriptions and binary RPC values need a host that advertises them. Against an older host,
`useSubscription` reports `error` asking to update the host, `client.subscribe` rejects `ready`
with the same message, and an RPC with a `Uint8Array` input or output fails. Raise your plugin's
`requirements.paseo` to the release that ships subscriptions.

## Debug backend output

Backend contributions can write to stdout and stderr with normal Node logging:

```ts
console.log("Refreshing issues");
console.error("Issue refresh failed", error);
```

Paseo adds `[paseo]` entries when the plugin starts loading, becomes ready, starts stopping, and has
stopped. It records compilation and load failures as stderr entries, including failures that happen
before the plugin subprocess starts. Paseo also captures output emitted during initialization, RPC
handlers, cleanup, and process failure. Protocol traffic uses a separate channel, so `console.log()`
cannot corrupt plugin RPCs.

Open the plugin in **Plugins** and select **Logs** from its **⋯** menu (or from the target host
row's **⋯** menu under **Hosts** when multiple hosts are configured), or inspect the same recent tail from the daemon
CLI:

```bash
paseo plugin logs my-plugin
paseo plugin logs my-plugin --json
paseo --host <url> plugin logs my-plugin
```

The command returns a snapshot rather than following live output. Refresh the settings view or run
the command again for newer entries. Each entry includes its timestamp, stdout or stderr stream,
sequence, and message.

Paseo retains up to 500 entries and 256 KiB per plugin in memory. Individual lines are capped at
16 KiB. Reload, disable, compilation failure, initialization failure, and process failure retain the
tail. Removing the plugin clears it, and a daemon restart starts a new tail. Structured copies are
also written to the daemon log at `$PASEO_HOME/daemon.log`.

Only daemon-side output is captured. Logs from client surfaces remain in the app runtime. Do not log
credentials, access tokens, or other secrets: connected users can read the retained tail, and the
daemon log persists it.

## Add a composer attachment source

An attachment source searches external resources and returns a stable text snapshot for an agent prompt. Keep credentials and vendor calls in the backend handler.

`shared/issues.ts`:

```ts
import { defineAttachmentSource, defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const searchIssues = defineRpc({
  name: "issues.search",
  permissions: ["workspace.read"],
  input: z.object({ query: z.string() }),
  output: z.object({
    items: z.array(
      z.object({
        id: z.string(),
        identifier: z.string(),
        title: z.string(),
        subtitle: z.string().optional(),
        url: z.string().url(),
        text: z.string(),
        resourceType: z.string(),
      }),
    ),
  }),
});

export const issues = defineAttachmentSource({
  id: "issues",
  title: "Acme issue",
  icon: "CircleDot",
  pickerTitle: "Attach Acme issue",
  searchPlaceholder: "Search by identifier or title",
  search: searchIssues,
});
```

`server/issues.ts`:

```ts
import type { RpcInput } from "@getpaseo/plugin";
import { searchIssues } from "../shared/issues";

export function search({ query }: RpcInput<typeof searchIssues>) {
  return searchAcmeIssues(query);
}
```

`index.client.tsx`:

```ts
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { issues } from "./shared/issues";

export default function contribute(client: PluginClientContext) {
  client.addAttachmentSource(issues);
  return () => {};
}
```

`index.server.ts`:

```ts
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { search } from "./server/issues";
import { searchIssues } from "./shared/issues";

export default function contribute(server: PluginServerContext) {
  server.handle(searchIssues, search);
  return () => {};
}
```

Paseo owns the composer menu, search picker, selected pill, draft state, and submission. The `text` value is the complete snapshot sent to the agent. `icon` is a Lucide name or `{ svg }`; see [Icons](#icons).

## Hosts and lifecycle

Plugins are installed per daemon. When the same contribution exists on several connected hosts, Paseo shows one sidebar item and adds a host picker. The selected host supplies the bundle, Paseo API, RPC transport, and query cache. Calls never fall through to another host when the selected host is offline.

Attachment sources remain scoped to each composer's host.

A dropped connection keeps client plugin registrations, mounted surfaces, local state, and query caches. Reconnecting through the existing `DaemonClient` object keeps unchanged installations and refreshes their settings. Consume SDK observation snapshots to refresh other daemon state; setup does not run again for an unchanged installation. Daemon calls still depend on connectivity.

Switching connections (for example, from direct to relay) currently replaces the `DaemonClient` object and reinstalls client plugins. Reload, changed bundles or requirements, disable, plugin removal, and host removal also dispose affected installations and clear their query state. A replacement that fails evaluation leaves its contributions unavailable.

Workspace panels and Command Center items stay scoped to the active host and exact cached context. An already-restored panel tab
remains as unavailable until its matching contribution returns or the user closes it. Panel render
failures stay inside the plugin error boundary.

Reload queues behind the daemon's other plugin work, such as a running installation or preparation
command, and the daemon answers when the plugin is running again or has failed. Nothing reads the
plugin's status as the reload's outcome: while the reload is queued, `plugin ls`, Settings, and the
logs show the plugin's previous state, and while the daemon stops and starts it, a status read
reports `failed` because the plugin is absent from the runtime catalog until its start completes.

## Plugin sources

Paste one of these source identifiers into **Install from source** in the **Plugins** screen's
**⋯** menu, or pass it to
`paseo plugin install`. `paseo plugin add <source>` and `paseo plugin install <source>` are aliases.
The CLI resolves relative directory paths from your current working directory and expands `~`
to your local home directory, preserving any `:plugin/path` suffix. With `--host`, use an absolute
path that exists on the daemon host; plugin files are read there and are never uploaded by the CLI.
Paths entered in Settings resolve relative to the daemon's working directory, and `~` expands to
the daemon's home directory.

| Source                     | Accepted form                                                              | Example                                       |
| -------------------------- | -------------------------------------------------------------------------- | --------------------------------------------- |
| Plugin registry            | `owner/slug` or `host/owner/slug`                                          | `acme/review`                                 |
| Host directory             | Absolute or relative path on the daemon host                               | `/srv/paseo/plugins/review`                   |
| GitHub repository          | `git:owner/repository` or `github:owner/repository`                        | `github:acme/paseo-review`                    |
| Git repository             | `git:<URL or SCP source>`; the prefix is optional for URLs and SCP sources | `git:https://git.example.com/acme/review.git` |
| npm package                | `npm:<name>[@<version, tag, or range>]`; `npm:` is optional                | `npm:@acme/paseo-review@^1.2.0`               |
| Plugin below a source root | Append `:relative/plugin/path` to a directory, Git, or npm source          | `github:acme/monorepo:plugins/review`         |

Git URLs use `https://`, `http://`, `ssh://`, `git://`, or `file://`. SCP sources use
`user@host:path`. `file://` selects Git acquisition, not directory installation.

npm names are lowercase unscoped `name` or scoped `@scope/name`. Each component starts with a
letter or digit and then contains letters, digits, `.`, `_`, or `-`. After the package name, an
optional `@` introduces an exact version, distribution tag, or npm semver range. Omitting it means
`latest`. Quote shell arguments containing spaces or comparison operators. npm aliases, tarball
URLs, and npm's `file:` specifications are not plugin source identifiers; use a directory or Git
source for those locations. Use the `npm:` prefix for an unscoped package with both a selector
and subdirectory (`npm:review@1.2.0:nested`); without it, `user@host:path` is an SCP Git source.
The package registry validates the selected version, tag, or range.

Paseo resolves an identifier in this order:

1. A bare `owner/slug` is a registry id; local directory sources are `.` or `..`, or start with `./`, `../`, `.\`, `..\`, `/`, `~`, a Windows drive (`C:\` or `C:/`), or a UNC (`\\server\share`) prefix.
2. Otherwise, recognize `npm:`, `github:`, or `git:` before interpreting a subdirectory suffix.
   `git://` is a Git URL scheme. An explicit prefix selects acquisition of that kind.
3. Recognize a final `:relative/plugin/path` only when its suffix contains no empty, `.` or `..`
   segments. A lone `.` selects the source root. Both `/` and `\` separate suffix segments; use `/`
   across hosts. URL ports and the separator in an SCP source stay part of the source. A suffix
   that does not satisfy these rules stays part of the identifier.
4. Resolve bare `owner/slug` through the default plugin registry and `host/owner/slug` through
   that registry host. Resolve Git URLs and SCP sources as Git. `github:` requires
   `owner/repository` shorthand; `git:` accepts it as well as URLs and SCP sources.
5. Resolve a remaining npm package name with its optional selector through the host's registry.
   Reject anything else.

The default registry is `https://plugins.paseo.sh`. Browse [published plugins](https://paseo.sh/plugins)
and install with `paseo plugin add owner/slug`. Registry records own the revision and plugin path.
Use `git:owner/repository` for explicit GitHub shorthand or a full Git URL.
Set `PASEO_PLUGIN_REGISTRY` to use a self-hosted default URL, including a path prefix.
Private registry credentials use `pluginRegistries: { "host": { "authorization": "Bearer token" } }`
in daemon config. Restart the daemon after changing these startup settings. Credentials go only
to that registry, never to artifact hosts or redirects. Installed plugins retain their recorded
source and registry URL when defaults change.

Directory lookup happens on the daemon host. The app uses the `paseo-plugin.json` ID; the CLI
accepts `--id <runtime-id>` to override it. An existing installation ID is rejected without changing
its enabled state or files.

```bash
paseo plugin install /srv/paseo/plugins/review
paseo plugin install github:acme/paseo-review
paseo plugin install git:https://git.example.com:8443/acme/monorepo.git:plugins/review --ref main
paseo plugin install git@git.example.com:acme/review.git
paseo plugin install file:///srv/repos/monorepo:plugins/review
paseo plugin install npm:paseo-review@1.2.0
paseo plugin install npm:@acme/paseo-review@next
paseo plugin install 'npm:@acme/paseo-review@>=1.2.0 <2.0.0' --id review-staging
paseo plugin install npm:@acme/plugins@^1.2.0:plugins/review
```

`--ref` applies only to Git and accepts a branch, tag, or commit for this installation. Without it,
Paseo installs the remote's default HEAD. Installation selectors do not constrain later updates. The legacy
`--path relative/plugin/path` option is equivalent to a subdirectory suffix, including for npm.

### npm installation and publishing

Install Node.js with npm on the **daemon host** and make `npm` available on the daemon's `PATH`.
The daemon uses that host's npm user/global configuration and environment for registry selection
and authentication, including scope-specific registries. The client does not download packages or
run npm. Loading, enabling, and reloading an installed plugin do not need npm.

The daemon installs each candidate and its production dependencies in an isolated directory. It
keeps the complete dependency tree and `package-lock.json` when activating it. The installed
package and lockfile provide its current version and artifact integrity. A version, tag, or range
chooses content for this installation only.

The installed lockfile records what this installation resolved. Authors submitting npm plugins
with runtime dependencies must also ship the [publication lock](/docs/plugins/publishing#2-lock-installed-dependencies).
For package contents, preparation and submission, see [Publish a plugin](/docs/plugins/publishing).

A failed download, dependency installation, manifest check, preparation command, compilation, or
activation discards the candidate. Other installed plugins keep running. Removing an npm plugin
deletes its managed files; removing a directory plugin keeps your source directory.

## CLI reference

```bash
paseo plugin init /absolute/path/to/plugin
paseo plugin init /absolute/path/to/plugin --server-only
paseo plugin install /absolute/path/to/plugin
paseo plugin install /absolute/path/to/plugin --id another-runtime-id
paseo plugin add owner/slug
paseo plugin add git:owner/repository
paseo plugin add https://git.example.com/owner/repository.git --ref main
paseo plugin add git:owner/monorepo:plugins/review
paseo plugin ls [id]
paseo plugin update <id>
paseo plugin update --all --check
paseo plugin update --all --yes
paseo plugin update my-plugin --version 1.2.0
paseo plugin update my-plugin --ref v2
paseo plugin reload my-plugin
paseo plugin logs my-plugin
paseo plugin disable my-plugin
paseo plugin enable my-plugin
paseo plugin require my-plugin
paseo plugin unrequire my-plugin
paseo plugin unrequire my-plugin --offline
paseo plugin remove my-plugin
```

`ls` and Settings show source identity and the current installed revision without contacting the
remote. Identity includes the selected subdirectory and excludes installation selectors.

`update <id>` checks for an update, shows the current and proposed revision with available review
links, and asks for approval. Declining leaves the installed content unchanged.

- npm checks the package's `latest` version. It offers only a newer version; an installed version
  newer than latest stays installed. Host npm registry/auth configuration governs resolution.
- Git checks the remote's current default HEAD, regardless of the branch, tag, or commit selected
  during installation.
- Directory plugins are skipped; edit the directory and use `reload`.

`--check` only previews, including with an explicit target or `--yes`. `--yes` skips the question.
`--all` checks each configured plugin and reports independent results; one failure does not stop
others. Neither flag permits ordinary npm downgrades.

`--version <version|tag|range>` or `--ref <branch|tag|commit>` selects one matching plugin's update
content and applies it without another question. An explicit npm version can be older. The next
ordinary update checks latest again. Explicit targets cannot be combined with `--all`.
JSON and noninteractive ordinary updates require `--yes`.

Approval acquires exactly the reviewed commit or npm artifact. If it is unavailable or the installed
plugin changed while reviewing, the update fails and asks you to check again. Failed preparation or
activation retains the previous installation. Manual app update review is not available yet.

Put `--host <url>` before a management command when the target is not the CLI's default daemon. `remove`
never deletes a directory source; it deletes managed files for Git and npm sources. The install-time
`--id` is the runtime ID and allows the same directory or repository to be installed more than once.

> **Trust every plugin you add.** `paseo plugin add` and `paseo plugin install` mean “I trust this codebase.” Server code and preparation commands run unsandboxed with the daemon user's access on the daemon host; client contributions run inside Paseo. Dependencies and future updates are part of that decision. With the global `--host` option, commands run on the remote daemon host.

Most plugins should omit `build`. Use it only when the staged checkout must install a dependency
that Paseo does not provide, generate source or assets, or perform another required preparation
step:

```json
{
  "id": "review",
  "requirements": { "paseo": ">=0.8.0" },
  "build": [["npm", "ci", "--omit=dev"]]
}
```

`build` is a list of non-empty argv arrays. Paseo runs each executable directly, without a shell,
from the staged plugin directory after resolving the exact commit and manifest. It never infers a
package manager or commands from lockfiles. Install and update both run `build` before validation,
compilation, activation, or replacement. A failing command reports its output, discards the
candidate, and leaves the installed/running version intact. The daemon log records each command and
output; with the global `--host` option, execution is on that daemon host.

Run `npm run typecheck` before install or reload. Manage plugin source entries with the CLI or
Settings; see [Plugin sources](#plugin-sources) for install syntax.

The daemon-wide **Enable plugins** action lives in the **⋯** menu on the **Plugins** screen (labelled **Enable plugins on `<host>`** when multiple hosts are configured). A configured plugin remains `disabled` until that switch and the plugin's own enabled state are both on.

The switch is the root `pluginsEnabled` field in `config.json`. After changing it, run `paseo reload --json`. Enabling starts every configured plugin whose own `enabled` value is not `false`; disabling tears down all plugins. No daemon restart is required. Manual edits to plugin source entries are not reloaded; use the plugin lifecycle commands for those.

## Required plugins

Mark an installed, running plugin as required when the daemon must not run without it, such as a
launch-wrap sandbox plugin. Open the plugin in **Plugins**, open its **⋯** menu (or the target
host row's **⋯** menu under **Hosts** when multiple hosts are configured), and select
**Mark required**, run `paseo plugin require <id>`, or add `"required": true` to its entry under
`plugins` in `config.json`.

To install and require a plugin in one step, run `paseo plugin install <source> --require`. A host
that cannot require plugins rejects the command before installing anything. If the plugin installs
but cannot be marked required, for example because `pluginsEnabled` is not `true`, the command exits
with code `1` and leaves the plugin installed. Fix the reported cause, then run
`paseo plugin require <id>`.

- **Startup**: The daemon refuses to start if `pluginsEnabled` is not `true` or if any enabled
  required plugin fails to compile, load, or initialize. Schedules wait for plugins to start before
  dispatching.
- **Runtime**: If a running required plugin exits unexpectedly, the daemon closes open agents and
  terminals and stops with a non-zero exit code without restarting.
- **Reload and updates**: Reloading a required plugin compiles and validates the source on disk
  before stopping the running process. If the new process still fails to start after the old one
  stops, the daemon stops to fail closed.
- **Intentional changes**: Disabling or removing a required plugin clears its `required` flag and
  stops the plugin cleanly without stopping the daemon. Turning off `pluginsEnabled` is rejected
  while any enabled plugin is required.
- **Offline recovery**: If a required plugin prevents the daemon from starting, fix the plugin or
  run `paseo plugin unrequire <id> --offline` (or remove `"required": true` from `config.json`)
  before starting the daemon again.

## Load failures

Use `paseo plugin ls` to read the current status and error.

| Symptom                                                               | Check                                                                                                                                              |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `This plugin was made for an older version of Paseo`                  | The directory has only an `index.ts` entry. Replace it with `index.client.tsx` and/or `index.server.ts`.                                           |
| `Plugin entry points are missing`                                     | Neither `index.client.tsx` nor `index.server.ts` exists with that exact name.                                                                      |
| `server-only module cannot be imported into the plugin client bundle` | Client code imports `server/`. Move the work behind an RPC and import its contract from `shared/`.                                                 |
| `client-only module cannot be imported into the plugin server bundle` | Server code imports `client/`. Register that contribution from `index.client.tsx` instead.                                                         |
| `Node module cannot be imported into the plugin client bundle`        | Client code imports `node:*`. Move the operation to `server/` and call it through an RPC.                                                          |
| Sidebar item is missing                                               | The plugin is `running`, the item is not hidden in Settings > Sidebar, its component does not throw, and the client is on the installation's host. |
| Client module is unavailable                                          | Import only the host-provided client modules listed above.                                                                                         |
| RPC rejects                                                           | Check both Zod schemas and the daemon-side handler error.                                                                                          |
| Edited code does not appear                                           | Run `npm run typecheck`, then `paseo plugin reload <id>`.                                                                                          |
| Reload fails                                                          | Read `paseo plugin ls` and `paseo plugin logs <id>`, fix the source error, then reload; Paseo does not restore the previous bundle.                |
| Plugin exits unexpectedly                                             | Read `paseo plugin logs <id>` for retained initialization, cleanup, stderr, and final crash output.                                                |
